import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { HubConfig } from '../../shared/schemas.js';
import { killProcessTree, resolveExecutable, runProcess, stripAnsiAndOsc } from '../runners/process-runner.js';
import { resolveCodexSandboxCeiling } from '../security/policy.js';
import type { AgentProvider, ModelInfo, ProviderHealth, ProviderTurnContext, ProviderTurnResult } from './types.js';

const VALID_EFFORTS = new Set(['auto', 'low', 'medium', 'high', 'xhigh']);

const BUILTIN_CODEX_MODELS: ModelInfo[] = [
  { id: 'gpt-6-luna', label: 'gpt-6-luna · 6 Luna', source: 'builtin' },
  { id: 'gpt-5.6-luna', label: 'gpt-5.6-luna · 5.6 Luna', source: 'builtin' },
];

let desktopBinCache: { ts: number; value: string | null } | null = null;
const DESKTOP_CACHE_TTL_MS = 60_000;

function scanForCodexExe(rootDir: string, maxDepth = 3): string | null {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const direct = [
    path.join(rootDir, 'codex.exe'),
    path.join(rootDir, 'bin', 'codex.exe'),
    path.join(rootDir, 'resources', 'codex.exe'),
    path.join(rootDir, 'app', 'resources', 'codex.exe'),
    path.join(rootDir, 'app', 'resources', 'bin', 'codex.exe'),
  ];
  for (const p of direct) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }

  const walk = (dir: string, depth: number): string | null => {
    if (depth > maxDepth) return null;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
    } catch {
      return null;
    }
    for (const ent of entries) {
      if (ent.isFile() && ent.name.toLowerCase() === 'codex.exe') {
        return path.join(dir, ent.name);
      }
    }
    for (const ent of entries) {
      if (ent.isDirectory() && ent.name !== 'node_modules' && !ent.name.startsWith('.')) {
        const hit = walk(path.join(dir, ent.name), depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(rootDir, 0);
}

function findDesktopCodexBinary(): string | null {
  if (process.platform !== 'win32') return null;
  if (desktopBinCache && Date.now() - desktopBinCache.ts < DESKTOP_CACHE_TTL_MS) {
    if (!desktopBinCache.value || fs.existsSync(desktopBinCache.value)) {
      return desktopBinCache.value;
    }
  }
  const roots: string[] = [];
  try {
    const configPath = path.join(os.homedir(), '.codex', 'config.toml');
    if (fs.existsSync(configPath)) {
      const toml = fs.readFileSync(configPath, 'utf8');
      const matches = toml.match(/[A-Za-z]:[\\/]+Program Files[\\/]+WindowsApps[\\/]+OpenAI\.Codex_[^"'\r\n\s]+/gi) || [];
      for (const raw of matches) {
        const norm = raw.replace(/\\\\/g, '\\').replace(/\//g, '\\');
        const idx = norm.toLowerCase().indexOf('\\app\\resources');
        if (idx !== -1) {
          roots.push(norm.slice(0, idx + '\\app\\resources'.length));
          roots.push(norm.slice(0, idx));
        }
      }
    }
  } catch {}
  roots.push(path.join(os.homedir(), '.cache', 'codex-runtimes'));
  if (process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Codex'));
    roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI Codex'));
  }

  for (const r of new Set(roots)) {
    const found = scanForCodexExe(r, 3);
    if (found) {
      desktopBinCache = { ts: Date.now(), value: found };
      return found;
    }
  }
  desktopBinCache = { ts: Date.now(), value: null };
  return null;
}

function resolveCodexBinary(command: string): { command: string; isDesktopBinary: boolean } {
  const raw = String(command || 'codex').trim() || 'codex';
  if (raw.toLowerCase() === 'codex' || raw.toLowerCase() === 'codex.exe') {
    const desktop = findDesktopCodexBinary();
    if (desktop) return { command: desktop, isDesktopBinary: true };
  }
  const isDesktop =
    /WindowsApps[\\/]OpenAI\.Codex/i.test(raw) ||
    /codex-runtimes/i.test(raw) ||
    /Programs[\\/](?:OpenAI )?Codex/i.test(raw);
  return { command: raw, isDesktopBinary: isDesktop };
}

export function parseCodexExecJsonl(stdout: string): {
  threadId: string | null;
  lastText: string;
  failedError: string | null;
} {
  let threadId: string | null = null;
  const agentTexts: string[] = [];
  let failedError: string | null = null;

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    try {
      const ev = JSON.parse(trimmed) as {
        thread_id?: string;
        session_id?: string;
        conversation_id?: string;
        thread?: { id?: string };
        payload?: { thread_id?: string };
        type?: string;
        error?: { message?: string };
        message?: string;
        item?: { type?: string; text?: string; content?: Array<{ text?: unknown }> };
        last_agent_message?: string;
      };
      if (!threadId) {
        threadId =
          ev.thread_id ||
          ev.session_id ||
          ev.conversation_id ||
          ev.thread?.id ||
          ev.payload?.thread_id ||
          null;
      }
      if (ev.type === 'turn.failed' || ev.type === 'error') {
        failedError = String(ev.error?.message || ev.message || failedError || 'Codex turn failed');
      }
      if (ev.type === 'item.completed' && ev.item) {
        // Strictly filter for agent_message (never capture reasoning/tool outputs as final reply)
        const itemType = String(ev.item.type || '');
        if (!itemType || itemType === 'agent_message' || itemType === 'message') {
          if (typeof ev.item.text === 'string' && ev.item.text.trim()) {
            agentTexts.push(ev.item.text.trim());
          } else if (Array.isArray(ev.item.content)) {
            const joined = ev.item.content
              .map((c) => (typeof c?.text === 'string' ? c.text : ''))
              .filter(Boolean)
              .join('\n')
              .trim();
            if (joined) agentTexts.push(joined);
          }
        }
      } else if (typeof ev.last_agent_message === 'string' && ev.last_agent_message.trim()) {
        agentTexts.push(ev.last_agent_message.trim());
      }
    } catch {}
  }

  return {
    threadId,
    lastText: agentTexts.length > 0 ? agentTexts[agentTexts.length - 1]! : '',
    failedError,
  };
}

function readLocalCodexModels(): { configModel: string | null; hasAuth: boolean; models: ModelInfo[] } {
  const codexDir = path.join(os.homedir(), '.codex');
  const configPath = path.join(codexDir, 'config.toml');
  const authPath = path.join(codexDir, 'auth.json');
  const cachePath = path.join(codexDir, 'models_cache.json');
  const hasAuth = fs.existsSync(authPath) || Boolean(process.env.OPENAI_API_KEY);
  let configModel: string | null = null;
  const models: ModelInfo[] = [];

  if (fs.existsSync(configPath)) {
    try {
      const toml = fs.readFileSync(configPath, 'utf8');
      // Only read top-level keys before first [section]
      const topSection = toml.split(/^\s*\[/m)[0] || '';
      const m = topSection.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
      if (m?.[1]) configModel = m[1].trim();
    } catch {}
  }

  if (fs.existsSync(cachePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const list = Array.isArray(raw?.models) ? raw.models : Array.isArray(raw) ? raw : [];
      const hasVis = list.some((it: unknown) => Boolean(it && typeof it === 'object' && typeof (it as { visibility?: unknown }).visibility === 'string'));
      for (const item of list) {
        if (item && typeof item === 'object') {
          if (hasVis && item.visibility !== 'list') continue;
          if (item.visibility === 'hide' || item.visibility === 'none' || item.hidden || item.deprecated) continue;
        }
        const id = typeof item === 'string' ? item : item?.slug || item?.id || item?.model;
        if (!id) continue;
        const cleanId = String(id).trim();
        const disp = typeof item === 'object' ? String(item?.display_name || '').trim() : '';
        models.push({
          id: cleanId,
          label: disp && disp.toLowerCase() !== cleanId.toLowerCase() ? `${cleanId} · ${disp}` : cleanId,
          source: 'local',
        });
      }
    } catch {}
  }

  return { configModel, hasAuth, models };
}

function extractMcpText(result: unknown): string {
  if (!result) return '';
  if (typeof result === 'string') return result;
  const r = result as { content?: Array<{ text?: unknown }>; structuredContent?: { content?: unknown }; text?: unknown };
  if (Array.isArray(r.content)) {
    const parts = r.content
      .map((c) => (typeof c?.text === 'string' ? c.text.trim() : ''))
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n').trim();
  }
  if (typeof r.structuredContent?.content === 'string') return r.structuredContent.content.trim();
  if (typeof r.text === 'string') return r.text.trim();
  return '';
}

async function runCodexExecOnce(
  ctx: ProviderTurnContext,
  resolvedBin: { command: string; isDesktopBinary: boolean },
  sandbox: string,
  model: string,
  effort: string,
  conversationId: string | null,
  promptText: string
): Promise<ProviderTurnResult> {
  const useResume = Boolean(conversationId && resolvedBin.isDesktopBinary);
  const tmpOut = path.join(os.tmpdir(), `agentbridge_codex_${crypto.randomBytes(6).toString('hex')}.txt`);
  const args = [
    'exec',
    '--skip-git-repo-check',
    '--color',
    'never',
    '--json',
    '--sandbox',
    sandbox,
    '-C',
    ctx.cwd,
    '-o',
    tmpOut,
  ];
  if (model) args.push('--model', model);
  if (effort && effort !== 'auto') {
    if (resolvedBin.isDesktopBinary) {
      args.push('--effort', effort);
    } else {
      args.push('-c', `model_reasoning_effort=${effort}`);
    }
  }
  if (useResume && conversationId) {
    args.push('resume', conversationId, '-');
  } else {
    args.push('-');
  }

  let lineBuf = '';
  try {
    const proc = await runProcess({
      command: resolvedBin.command,
      args,
      cwd: ctx.cwd,
      stdin: promptText,
      timeoutMs: ctx.timeoutMs ?? ctx.config.codex.timeoutMs,
      signal: ctx.signal,
      env: {
        CODEX_INTERNAL_ORIGINATOR_OVERRIDE: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE || 'Codex Desktop',
      },
      onChunk: ({ stream, text }) => {
        if (stream !== 'stdout' || !ctx.onStream) return;
        lineBuf += text;
        let nl: number;
        while ((nl = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (!line.startsWith('{')) continue;
          try {
            const ev = JSON.parse(line) as { type?: string; item?: { type?: string; text?: string } };
            if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) {
              ctx.onStream({ type: 'delta', text: String(ev.item.text), stream: 'delta' });
            } else if (ev.type === 'item.started' && ev.item?.type) {
              ctx.onStream({ type: 'tool', text: `Codex: ${String(ev.item.type)}`, stream: 'status' });
            }
          } catch {}
        }
      },
    });

    let fileText = '';
    try {
      if (fs.existsSync(tmpOut)) fileText = fs.readFileSync(tmpOut, 'utf8').trim();
    } catch {}

    const parsed = parseCodexExecJsonl(proc.stdout);
    const rawText = fileText || parsed.lastText || (!proc.stdout.trim().startsWith('{') ? proc.stdout : '');
    const cleanOut = stripAnsiAndOsc(rawText).trim();
    const detectedConv = parsed.threadId || (useResume ? conversationId : null);

    // Strictly require exitCode === 0 (never treat non-zero crash output as success!)
    const ok = proc.ok && !parsed.failedError && Boolean(cleanOut);
    const error = ok
      ? null
      : parsed.failedError || proc.error || (cleanOut ? `codex 退出码 ${proc.exitCode}` : 'Codex 返回内容为空');

    return {
      ok,
      providerId: 'codex',
      transport: 'codex-cli',
      text: ok ? cleanOut : '',
      stderr: proc.stderr,
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      cwd: ctx.cwd,
      model,
      effort,
      conversationId: detectedConv,
      aborted: proc.aborted,
      timedOut: proc.timedOut,
      error,
    };
  } finally {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {}
  }
}

function runCodexMcpOnce(
  ctx: ProviderTurnContext,
  resolvedBin: { command: string; isDesktopBinary: boolean },
  sandbox: string,
  approvalPolicy: 'never',
  model: string,
  effort: string,
  conversationId: string | null,
  promptText: string
): Promise<ProviderTurnResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let target;
    try {
      target = resolveExecutable(resolvedBin.command);
    } catch (err) {
      return resolve({
        ok: false,
        providerId: 'codex',
        transport: 'codex-mcp',
        text: '',
        stderr: '',
        exitCode: -1,
        durationMs: 0,
        cwd: ctx.cwd,
        model,
        effort,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const child = spawn(target.executable, [...target.prefixArgs, 'mcp-server'], {
      cwd: ctx.cwd,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        CODEX_INTERNAL_ORIGINATOR_OVERRIDE: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE || 'Codex Desktop',
      },
    });
    child.stdin.on('error', () => {});

    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let stderr = '';
    let settled = false;
    let initialized = false;
    let callSent = false;

    const effectiveTimeout = Math.max(10_000, ctx.timeoutMs ?? ctx.config.codex.timeoutMs);

    const finish = (res: ProviderTurnResult, graceful = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      if (graceful) {
        try {
          child.stdin.end();
        } catch {}
        const t = setTimeout(() => killProcessTree(child), 500);
        if (typeof t.unref === 'function') t.unref();
      } else {
        killProcessTree(child);
      }
      resolve(res);
    };

    const onAbort = () =>
      finish({
        ok: false,
        providerId: 'codex',
        transport: 'codex-mcp',
        text: '',
        stderr: stripAnsiAndOsc(stderr).trim(),
        exitCode: 130,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        effort,
        aborted: true,
        error: 'Codex MCP 任务已被中止',
      });

    ctx.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      finish({
        ok: false,
        providerId: 'codex',
        transport: 'codex-mcp',
        text: '',
        stderr: stripAnsiAndOsc(stderr).trim(),
        exitCode: 124,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        effort,
        timedOut: true,
        error: `Codex MCP 执行超时 (${Math.round(effectiveTimeout / 1000)}s)`,
      });
    }, effectiveTimeout);

    const sendRpc = (obj: unknown) => {
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
      } catch {}
    };

    const handleMsg = (msg: {
      id?: number;
      method?: string;
      params?: { msg?: { type?: string; message?: string; delta?: string }; [key: string]: unknown };
      error?: { message?: string };
      result?: { isError?: boolean; structuredContent?: { threadId?: string; conversationId?: string }; [key: string]: unknown };
    }) => {
      if (msg.id === 1) {
        if (msg.error) {
          return finish({
            ok: false,
            providerId: 'codex',
            transport: 'codex-mcp',
            text: '',
            stderr: stripAnsiAndOsc(stderr).trim(),
            exitCode: 1,
            durationMs: Date.now() - started,
            cwd: ctx.cwd,
            model,
            effort,
            error: `Codex MCP initialize 失败: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
        }
        initialized = true;
        sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
        if (!callSent) {
          callSent = true;
          const toolName = conversationId ? 'codex-reply' : 'codex';
          const args: Record<string, unknown> = conversationId
            ? { conversationId, prompt: promptText }
            : { prompt: promptText, cwd: ctx.cwd, sandbox, 'approval-policy': approvalPolicy };
          if (!conversationId && model) args.model = model;
          if (!conversationId && effort && effort !== 'auto') args.config = { model_reasoning_effort: effort };
          sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } });
        }
        return;
      }
      if (msg.method === 'notifications/progress' && ctx.onStream) {
        ctx.onStream({ type: 'status', text: String(msg.params?.message || 'Codex MCP working...'), stream: 'status' });
        return;
      }
      if (msg.id === 2) {
        if (msg.error) {
          return finish({
            ok: false,
            providerId: 'codex',
            transport: 'codex-mcp',
            text: '',
            stderr: stripAnsiAndOsc(stderr).trim(),
            exitCode: 1,
            durationMs: Date.now() - started,
            cwd: ctx.cwd,
            model,
            effort,
            error: String(msg.error.message || JSON.stringify(msg.error)),
          });
        }
        const res = msg.result || {};
        const text = stripAnsiAndOsc(extractMcpText(res)).trim();
        const nextConv =
          res.structuredContent?.threadId ||
          res.structuredContent?.conversationId ||
          res.threadId ||
          res.conversationId ||
          conversationId ||
          null;
        if (res.isError || !text) {
          return finish(
            {
              ok: false,
              providerId: 'codex',
              transport: 'codex-mcp',
              text: '',
              stderr: stripAnsiAndOsc(stderr).trim(),
              exitCode: 1,
              durationMs: Date.now() - started,
              cwd: ctx.cwd,
              model,
              effort,
              conversationId: typeof nextConv === 'string' ? nextConv : null,
              error: text || 'Codex MCP 返回空内容或错误',
            },
            true
          );
        }
        return finish(
          {
            ok: true,
            providerId: 'codex',
            transport: 'codex-mcp',
            text,
            stderr: stripAnsiAndOsc(stderr).trim(),
            exitCode: 0,
            durationMs: Date.now() - started,
            cwd: ctx.cwd,
            model,
            effort,
            conversationId: typeof nextConv === 'string' ? nextConv : null,
            error: null,
          },
          true
        );
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += outDecoder.write(chunk);
      let nl: number;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          handleMsg(JSON.parse(line));
        } catch {}
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 512 * 1024) stderr += errDecoder.write(chunk);
    });
    child.on('error', (err) => {
      finish({
        ok: false,
        providerId: 'codex',
        transport: 'codex-mcp',
        text: '',
        stderr: err.message,
        exitCode: -1,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        effort,
        error: `无法启动 Codex MCP: ${err.message}`,
      });
    });
    child.on('close', (code) => {
      if (!settled) {
        const cleanErr = stripAnsiAndOsc(stderr + errDecoder.end()).trim();
        finish({
          ok: false,
          providerId: 'codex',
          transport: 'codex-mcp',
          text: '',
          stderr: cleanErr,
          exitCode: code ?? -1,
          durationMs: Date.now() - started,
          cwd: ctx.cwd,
          model,
          effort,
          error: cleanErr || (initialized ? `Codex MCP 提前退出 (code ${code})` : `Codex MCP 握手失败 (code ${code})`),
        });
      }
    });

    sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'agent-bridge-v3', version: '3.0.0' },
      },
    });
  });
}

export class CodexProvider implements AgentProvider {
  readonly id = 'codex';
  readonly displayName = 'Codex CLI / MCP';
  readonly capabilities = {
    statefulResume: true,
    streaming: true,
    sandboxModes: true,
    efforts: true,
    localFiles: true,
    imageGen: false,
  };

  async checkHealth(config: HubConfig, signal?: AbortSignal): Promise<ProviderHealth> {
    const resolvedBin = resolveCodexBinary(config.codex.command);
    const local = readLocalCodexModels();
    const res = await runProcess({
      command: resolvedBin.command,
      args: ['--version'],
      timeoutMs: 8000,
      signal,
    });
    // Strictly require exitCode === 0 so Windows "not recognized" stderr never triggers installed: true
    const version = res.ok ? res.stdout.split(/\r?\n/)[0]?.trim() || null : null;
    return {
      providerId: this.id,
      installed: res.ok && Boolean(version),
      online: res.ok && Boolean(version) && local.hasAuth,
      authenticated: local.hasAuth,
      version,
      transport: resolvedBin.isDesktopBinary ? 'cli' : config.codex.transport,
      error: res.ok ? (local.hasAuth ? null : '未检测到 ~/.codex/auth.json 或 OPENAI_API_KEY') : res.error,
      meta: { isDesktopBinary: resolvedBin.isDesktopBinary, command: resolvedBin.command },
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    const local = readLocalCodexModels();
    const map = new Map<string, ModelInfo>();
    if (local.models.length > 0) {
      for (const m of local.models) {
        const key = m.id.toLowerCase();
        if (!map.has(key)) map.set(key, m);
      }
      if (local.configModel && map.has(local.configModel.toLowerCase())) {
        const ex = map.get(local.configModel.toLowerCase())!;
        ex.label = `${ex.label} (默认)`;
      }
      return Array.from(map.values());
    }
    if (local.configModel) {
      map.set(local.configModel.toLowerCase(), {
        id: local.configModel,
        label: `${local.configModel} · config.toml 默认`,
        source: 'config',
      });
    }
    for (const m of BUILTIN_CODEX_MODELS) {
      if (!map.has(m.id.toLowerCase())) map.set(m.id.toLowerCase(), { ...m });
    }
    return Array.from(map.values());
  }

  async runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult> {
    const resolvedBin = resolveCodexBinary(ctx.config.codex.command);
    const policy = resolveCodexSandboxCeiling(ctx.config, ctx.sandboxOverride);
    const model = (ctx.model !== undefined ? ctx.model : ctx.config.codex.model).trim();
    const rawEffort = (ctx.effort !== undefined ? ctx.effort : ctx.config.codex.effort).trim().toLowerCase();
    const effort = VALID_EFFORTS.has(rawEffort) ? rawEffort : 'auto';
    // Honor explicit ctx.transport before falling back to config.codex.transport
    const preferredTransport = ctx.transport ?? ctx.config.codex.transport;

    if (preferredTransport === 'cli' || resolvedBin.isDesktopBinary) {
      const first = await runCodexExecOnce(
        ctx,
        resolvedBin,
        policy.sandbox,
        model,
        effort,
        ctx.conversationId ?? null,
        ctx.prompt
      );
      // Only retry fresh thread if resume specifically failed (never double-wait on timeout or user abort!)
      if (!first.ok && !first.aborted && !first.timedOut && ctx.conversationId) {
        const retry = await runCodexExecOnce(
          ctx,
          resolvedBin,
          policy.sandbox,
          model,
          effort,
          null,
          ctx.fallbackFullPrompt || ctx.prompt
        );
        return { ...retry, meta: { resumeFallback: true, resumeError: first.error } };
      }
      return first;
    }

    const mcpRes = await runCodexMcpOnce(
      ctx,
      resolvedBin,
      policy.sandbox,
      policy.approvalPolicy,
      model,
      effort,
      ctx.conversationId ?? null,
      ctx.prompt
    );
    if (
      !mcpRes.ok &&
      !mcpRes.aborted &&
      !mcpRes.timedOut &&
      /mcp-server|unknown subcommand|握手失败|unrecognized|not a terminal/i.test(`${mcpRes.error || ''}\n${mcpRes.stderr}`)
    ) {
      // Fallback to CLI with FULL context prompt (avoiding delta context loss!)
      const cliRes = await runCodexExecOnce(
        ctx,
        resolvedBin,
        policy.sandbox,
        model,
        effort,
        null,
        ctx.fallbackFullPrompt || ctx.prompt
      );
      return { ...cliRes, meta: { fallbackFromMcp: true, mcpError: mcpRes.error } };
    }
    return mcpRes;
  }
}

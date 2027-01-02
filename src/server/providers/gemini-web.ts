import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HubConfig } from '../../shared/schemas.js';
import type { BlobStore } from '../storage/blob-store.js';
import { nowIso } from '../utils/ids.js';
import type { AgentProvider, ModelInfo, ProviderHealth, ProviderTurnContext, ProviderTurnResult } from './types.js';

const BUILTIN_GEMINI_MODELS: ModelInfo[] = [
  { id: 'Helium', label: 'Helium · 均衡主力', source: 'builtin' },
  { id: 'Neon', label: 'Neon · 旗舰推理', source: 'builtin' },
  { id: 'Carbon', label: 'Carbon · 极速轻量', source: 'builtin' },
  { id: 'auto', label: 'auto · 自动选择', source: 'builtin' },
];

export interface GeminiAutoStartState {
  status: 'idle' | 'already_running' | 'starting' | 'started' | 'failed' | 'disabled';
  pid: number | null;
  lastAttemptAt: string | null;
  error: string | null;
}

function combineSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onExternal = () => controller.abort(external?.reason ?? new Error('aborted'));
  if (external) {
    if (external.aborted) onExternal();
    else external.addEventListener('abort', onExternal, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternal);
    },
  };
}

export class GeminiWebProvider implements AgentProvider {
  readonly id = 'gemini-web';
  readonly displayName = 'Gemini Web MCP';
  readonly capabilities = {
    statefulResume: true,
    streaming: false,
    sandboxModes: false,
    efforts: false,
    localFiles: true,
    imageGen: true,
  };

  public readonly url: string;
  public readonly token: string;
  public readonly enabled: boolean;
  public readonly autoStartEnabled: boolean;
  public readonly mcpDir: string;
  public readonly autoStartState: GeminiAutoStartState = {
    status: 'idle',
    pid: null,
    lastAttemptAt: null,
    error: null,
  };

  private autoStartPromise: Promise<{ ok: boolean; error?: string; pid?: number | null }> | null = null;
  private readonly roomLocks = new Map<string, Promise<string>>();

  constructor(private readonly blobs: BlobStore, opts?: { url?: string; enabled?: boolean; autoStart?: boolean; mcpDir?: string }) {
    this.url = (opts?.url ?? process.env.GEMINI_WEB_MCP_URL ?? 'http://127.0.0.1:8765').replace(/\/+$/, '');
    this.token = process.env.GEMINI_WEB_MCP_TOKEN || '';
    this.enabled =
      opts?.enabled ?? !['false', '0', 'no'].includes(String(process.env.GEMINI_WEB_MCP_ENABLED ?? 'true').toLowerCase());
    this.autoStartEnabled =
      opts?.autoStart ?? !['false', '0', 'no'].includes(String(process.env.GEMINI_WEB_MCP_AUTOSTART ?? 'true').toLowerCase());
    this.mcpDir = opts?.mcpDir ?? process.env.GEMINI_WEB_MCP_DIR ?? path.resolve(process.cwd(), '..', 'gemini-web-mcp');
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  async fetchRemoteStatus(signal?: AbortSignal): Promise<{ online: boolean; data?: Record<string, unknown>; error?: string }> {
    const { signal: combined, cleanup } = combineSignals(3500, signal);
    try {
      const resp = await fetch(`${this.url}/api/status`, { headers: this.headers(), signal: combined });
      if (!resp.ok) return { online: false, error: `HTTP ${resp.status}` };
      return { online: true, data: await resp.json().catch(() => ({})) };
    } catch (err) {
      return { online: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      cleanup();
    }
  }

  async checkHealth(_config: HubConfig, signal?: AbortSignal): Promise<ProviderHealth> {
    if (!this.enabled) {
      return {
        providerId: this.id,
        installed: false,
        online: false,
        version: null,
        error: 'Gemini Web MCP 已禁用',
      };
    }
    const st = await this.fetchRemoteStatus(signal);
    return {
      providerId: this.id,
      installed: fs.existsSync(path.join(this.mcpDir, 'dist', 'cli.js')) || st.online,
      online: st.online,
      authenticated: Boolean(st.data?.authenticated ?? st.online),
      version: st.data?.version ? String(st.data.version) : null,
      transport: 'http',
      error: st.online ? null : st.error || '离线',
      meta: {
        url: this.url,
        switchAccountUrl: `${this.url}/api/auth/switch-account`,
        autoStartEnabled: this.autoStartEnabled,
        autoStartState: this.autoStartState,
        remote: st.data ?? null,
      },
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    return BUILTIN_GEMINI_MODELS.map((m) => ({ ...m }));
  }

  async ensureRunning(maxWaitMs = 18_000): Promise<{ ok: boolean; error?: string; pid?: number | null }> {
    if (!this.enabled || !this.autoStartEnabled) {
      this.autoStartState.status = 'disabled';
      return { ok: false, error: 'disabled' };
    }
    if (this.autoStartPromise) return this.autoStartPromise;

    this.autoStartPromise = (async () => {
      this.autoStartState.lastAttemptAt = nowIso();
      const initial = await this.fetchRemoteStatus();
      if (initial.online) {
        this.autoStartState.status = 'already_running';
        this.autoStartState.error = null;
        return { ok: true };
      }

      // Avoid duplicate spawns if a previously started process is still alive
      if (this.autoStartState.pid) {
        try {
          process.kill(this.autoStartState.pid, 0);
          // Process still alive; wait a bit instead of spawning a second one
          const deadline = Date.now() + Math.min(maxWaitMs, 10_000);
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 1000));
            const st = await this.fetchRemoteStatus();
            if (st.online) {
              this.autoStartState.status = 'started';
              this.autoStartState.error = null;
              return { ok: true, pid: this.autoStartState.pid };
            }
          }
        } catch {
          this.autoStartState.pid = null;
        }
      }

      const cliPath = path.join(this.mcpDir, 'dist', 'cli.js');
      if (!fs.existsSync(cliPath)) {
        const errMsg = `未找到 gemini-web-mcp 构建产物: ${cliPath}`;
        this.autoStartState.status = 'failed';
        this.autoStartState.error = errMsg;
        return { ok: false, error: errMsg };
      }

      this.autoStartState.status = 'starting';
      this.autoStartState.error = null;

      try {
        const child = spawn(process.execPath, [cliPath, 'serve'], {
          cwd: this.mcpDir,
          detached: true,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env },
        });
        child.stdout?.on('data', (c: Buffer) => {
          this.blobs.appendRotatingLog('gemini-web-mcp-autostart.log', c.toString('utf8').trim());
        });
        child.stderr?.on('data', (c: Buffer) => {
          this.blobs.appendRotatingLog('gemini-web-mcp-autostart.log', c.toString('utf8').trim());
        });
        child.on('error', (err) => {
          this.blobs.appendRotatingLog('gemini-web-mcp-autostart.log', `spawn error: ${err.message}`);
        });
        this.autoStartState.pid = child.pid ?? null;
        child.unref();

        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1000));
          const st = await this.fetchRemoteStatus();
          if (st.online) {
            this.autoStartState.status = 'started';
            this.autoStartState.error = null;
            return { ok: true, pid: this.autoStartState.pid };
          }
        }
        const msg = `gemini-web-mcp (PID=${this.autoStartState.pid}) 启动超过 ${Math.round(maxWaitMs / 1000)}s 仍未响应`;
        this.autoStartState.status = 'failed';
        this.autoStartState.error = msg;
        return { ok: false, error: msg, pid: this.autoStartState.pid };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.autoStartState.status = 'failed';
        this.autoStartState.error = msg;
        return { ok: false, error: msg };
      }
    })().finally(() => {
      this.autoStartPromise = null;
    });

    return this.autoStartPromise;
  }

  async controlRoom(roomId: string, model?: string, mode?: 'task' | 'chat'): Promise<unknown> {
    const { signal, cleanup } = combineSignals(10_000);
    try {
      const resp = await fetch(`${this.url}/api/rooms/${encodeURIComponent(roomId)}/control`, {
        method: 'POST',
        headers: this.headers(),
        signal,
        body: JSON.stringify({ action: 'set_model', model, mode }),
      });
      if (!resp.ok) return null;
      return await resp.json().catch(() => null);
    } catch {
      return null;
    } finally {
      cleanup();
    }
  }

  private async fetchRoomMeta(roomId: string, externalSignal?: AbortSignal): Promise<{ conversationUrl?: string } | null> {
    const { signal, cleanup } = combineSignals(4000, externalSignal);
    try {
      const resp = await fetch(`${this.url}/api/rooms`, { headers: this.headers(), signal });
      if (!resp.ok) return null;
      const data = (await resp.json().catch(() => null)) as { rooms?: Array<{ id: string; conversationUrl?: string }> } | null;
      return data?.rooms?.find((r) => r.id === roomId) ?? null;
    } catch {
      return null;
    } finally {
      cleanup();
    }
  }

  private async createRoom(ctx: ProviderTurnContext): Promise<{ id: string; conversationUrl?: string }> {
    const { signal, cleanup } = combineSignals(15_000, ctx.signal);
    try {
      const meta = ctx.sessionMeta;
      const topic = meta
        ? `${meta.title}${meta.goal ? `：${meta.goal}` : ''}`.trim()
        : 'AgentBridge Collaboration';
      const resp = await fetch(`${this.url}/api/rooms`, {
        method: 'POST',
        headers: this.headers(),
        signal,
        body: JSON.stringify({
          topic,
          name: meta?.senderId || 'you',
          max_rounds: 200,
          model: ctx.model || ctx.config.geminiModel || 'Helium',
          mode: meta?.geminiMode || ctx.config.geminiMode || 'task',
          rules: meta?.rules || '',
          resume_url: meta?.geminiConversationUrl || undefined,
        }),
      });
      if (!resp.ok) throw new Error(`POST /api/rooms failed: HTTP ${resp.status}`);
      return (await resp.json()) as { id: string; conversationUrl?: string };
    } finally {
      cleanup();
    }
  }

  private async getOrCreateRoom(ctx: ProviderTurnContext, forceRecreate: boolean): Promise<string> {
    const scopeKey = ctx.sessionMeta?.sessionId || 'global';
    if (!forceRecreate && ctx.conversationId) {
      return ctx.conversationId;
    }
    const existingLock = this.roomLocks.get(scopeKey);
    if (existingLock) return existingLock;
    const p = this.createRoom(ctx)
      .then((r) => r.id)
      .finally(() => {
        this.roomLocks.delete(scopeKey);
      });
    this.roomLocks.set(scopeKey, p);
    return p;
  }

  private async postRoomMessage(
    roomId: string,
    text: string,
    ctx: ProviderTurnContext
  ): Promise<{
    notFound: boolean;
    data?: {
      reply?: {
        text?: string;
        images?: Array<{ path?: string; url?: string; name?: string }>;
        seq?: number;
      };
      text?: string;
      error?: string;
    };
  }> {
    const { signal, cleanup } = combineSignals(ctx.timeoutMs ?? 180_000, ctx.signal);
    try {
      const resp = await fetch(`${this.url}/api/rooms/${encodeURIComponent(roomId)}/messages`, {
        method: 'POST',
        headers: this.headers(),
        signal,
        body: JSON.stringify({
          name: ctx.sessionMeta?.senderId || 'you',
          text,
          files: ctx.sessionMeta?.files?.length ? ctx.sessionMeta.files : undefined,
          wait_reply: true,
        }),
      });
      if (resp.status === 404) return { notFound: true };
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 200)}`);
      }
      return { notFound: false, data: await resp.json() };
    } finally {
      cleanup();
    }
  }

  async runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult> {
    const started = Date.now();
    const model = ctx.model || ctx.config.geminiModel || 'Helium';
    if (!this.enabled) {
      return {
        ok: false,
        providerId: this.id,
        transport: 'gemini-web-mcp',
        text: '',
        stderr: '',
        exitCode: 1,
        durationMs: 0,
        cwd: ctx.cwd,
        model,
        error: 'Gemini Web MCP 已禁用',
      };
    }

    ctx.onStream?.({ type: 'status', text: 'Connecting to Gemini Web MCP...', stream: 'status' });
    try {
      let roomId: string;
      let recreated = false;
      try {
        roomId = await this.getOrCreateRoom(ctx, false);
      } catch (connErr) {
        if (ctx.signal?.aborted) throw connErr;
        const boot = await this.ensureRunning();
        if (!boot.ok) throw connErr;
        roomId = await this.getOrCreateRoom(ctx, false);
      }

      ctx.onStream?.({ type: 'thinking', text: `Gemini (${model}) 正在生成回复...`, stream: 'status' });
      let postRes = await this.postRoomMessage(roomId, ctx.prompt, ctx);
      if (postRes.notFound) {
        // Room expired on remote side; recreate and send FULL context so no history is lost!
        recreated = true;
        roomId = await this.getOrCreateRoom(ctx, true);
        postRes = await this.postRoomMessage(roomId, ctx.fallbackFullPrompt || ctx.prompt, ctx);
      }

      const reply = postRes.data?.reply;
      const text = typeof reply?.text === 'string' ? reply.text.trim() : '';
      if (!reply || !text) {
        throw new Error('Gemini Web MCP 返回空回复');
      }

      const meta = await this.fetchRoomMeta(roomId, ctx.signal);
      return {
        ok: true,
        providerId: this.id,
        transport: 'gemini-web-mcp',
        text,
        stderr: '',
        exitCode: 0,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        conversationId: roomId,
        conversationUrl: meta?.conversationUrl ?? ctx.sessionMeta?.geminiConversationUrl ?? null,
        images: Array.isArray(reply.images) ? reply.images : [],
        error: null,
        meta: { geminiRoomId: roomId, geminiSeq: reply.seq, recreated },
      };
    } catch (err) {
      const aborted = Boolean(ctx.signal?.aborted);
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        providerId: this.id,
        transport: 'gemini-web-mcp',
        text: '',
        stderr: message,
        exitCode: aborted ? 130 : 1,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        aborted,
        timedOut: /timeout/i.test(message),
        error: aborted ? 'Gemini 任务已被用户中止' : message,
      };
    }
  }
}

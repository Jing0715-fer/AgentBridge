import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ActiveTurn } from '../../shared/schemas.js';
import { isSafeExecutableName } from '../security/policy.js';
import { nowIso } from '../utils/ids.js';

export function stripAnsiAndOsc(str: string): string {
  return String(str || '')
    // Strip OSC sequences: ESC ] ... (BEL | ST)
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
    // Strip CSI and 2-byte ANSI escape sequences
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

export interface ResolvedSpawnTarget {
  executable: string;
  prefixArgs: string[];
  originalPath: string;
  viaCmdWrapper: boolean;
}

/**
 * Inspects a Windows npm `.cmd` shim and extracts its underlying Node.js script so we can
 * spawn `node <script> ...args` directly with `shell: false`, avoiding cmd.exe command injection
 * and path-with-spaces bugs.
 */
function tryUnwrapWindowsNodeCmdShim(cmdFilePath: string): { executable: string; prefixArgs: string[] } | null {
  try {
    const content = fs.readFileSync(cmdFilePath, 'utf8');
    // Match npm's standard shim pattern: "%_prog%"  "%dp0%\node_modules\..." %*
    const m = content.match(/"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.(?:c|m)?js)"/i);
    if (!m?.[1]) return null;
    const jsEntry = path.resolve(path.dirname(cmdFilePath), m[1]);
    if (fs.existsSync(jsEntry) && fs.statSync(jsEntry).isFile()) {
      return { executable: process.execPath, prefixArgs: [jsEntry] };
    }
  } catch {}
  return null;
}

function findInPath(command: string): string | null {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];

  const hasExt = Boolean(path.extname(command));
  const candidates = hasExt ? [command] : exts.map((e) => `${command}${e.toLowerCase()}`);

  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {}
    }
  }
  return null;
}

export function resolveExecutable(command: string): ResolvedSpawnTarget {
  const raw = String(command || '').trim();
  if (!isSafeExecutableName(raw)) {
    throw new Error(`非法可执行文件名（包含禁用字符）: ${raw}`);
  }

  let resolved = raw;
  if (path.isAbsolute(raw)) {
    resolved = raw;
  } else {
    const found = findInPath(raw);
    if (found) resolved = found;
  }

  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved) && fs.existsSync(resolved)) {
    const unwrapped = tryUnwrapWindowsNodeCmdShim(resolved);
    if (unwrapped) {
      return {
        executable: unwrapped.executable,
        prefixArgs: unwrapped.prefixArgs,
        originalPath: resolved,
        viaCmdWrapper: false,
      };
    }
    // Non-Node batch script: invoke cmd.exe explicitly with /d /s /c and strict quoting
    return {
      executable: process.env.ComSpec || 'cmd.exe',
      prefixArgs: ['/d', '/c', resolved],
      originalPath: resolved,
      viaCmdWrapper: true,
    };
  }

  return {
    executable: resolved,
    prefixArgs: [],
    originalPath: resolved,
    viaCmdWrapper: false,
  };
}

export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child || !child.pid) return;
  const pid = child.pid;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {}
      });
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      const escalate = setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      }, 2500);
      if (typeof escalate.unref === 'function') escalate.unref();
    }
  } catch {}
}

export interface RunProcessOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Strip sensitive host env vars (*_KEY, *_SECRET, *_TOKEN, *_PASSWORD, AGENT_BRIDGE_*) */
  scrubEnv?: boolean;
  stdin?: string | null;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  onChunk?: (ev: { stream: 'stdout' | 'stderr'; text: string }) => void;
  /** Optional direct executable bypass (e.g., powershell.exe for verification commands) */
  rawExecutable?: boolean;
}

const SENSITIVE_ENV_KEY_RE =
  /(?:_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|_CREDENTIAL|PRIVATE_KEY|AUTH_HEADER|COOKIE|AGENT_BRIDGE_)/i;

export function buildScrubbedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEY_RE.test(k)) continue;
    clean[k] = v;
  }
  return {
    ...clean,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    ...(extraEnv || {}),
  };
}

export interface RunProcessResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  error: string | null;
}

export function runProcess(opts: RunProcessOptions): Promise<RunProcessResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const maxBytes = opts.maxOutputBytes ?? 2 * 1024 * 1024;
    const effectiveTimeout = Math.max(2_000, opts.timeoutMs ?? 120_000);

    if (opts.signal?.aborted) {
      return resolve({
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: false,
        aborted: true,
        durationMs: 0,
        error: '任务已中止',
      });
    }

    let target: ResolvedSpawnTarget;
    try {
      target = opts.rawExecutable
        ? { executable: opts.command, prefixArgs: [], originalPath: opts.command, viaCmdWrapper: false }
        : resolveExecutable(opts.command);
    } catch (err) {
      return resolve({
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Extra defensive check when wrapping a non-Node .cmd/.bat file
    if (target.viaCmdWrapper) {
      for (const a of opts.args) {
        if (/[&|<>^%\r\n]/.test(a)) {
          return resolve({
            ok: false,
            exitCode: -1,
            stdout: '',
            stderr: '',
            truncated: false,
            timedOut: false,
            aborted: false,
            durationMs: Date.now() - started,
            error: `批处理命令参数包含不安全的 Shell 元字符，已拒绝执行`,
          });
        }
      }
    }

    const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
    const child = spawn(target.executable, [...target.prefixArgs, ...opts.args], {
      cwd,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: [opts.stdin !== undefined && opts.stdin !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: opts.scrubEnv
        ? buildScrubbedEnv(process.env, opts.env)
        : {
            ...process.env,
            NO_COLOR: '1',
            FORCE_COLOR: '0',
            ...(opts.env || {}),
          },
    });

    // Guard child.stdin immediately against EPIPE crashes if child exits early
    child.stdin?.on('error', () => {});

    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const finish = (res: RunProcessResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const terminateAndSettleSoon = (reason: 'timeout' | 'abort') => {
      if (reason === 'timeout') timedOut = true;
      else aborted = true;
      killProcessTree(child);
      if (!forceSettleTimer) {
        forceSettleTimer = setTimeout(() => {
          finish({
            ok: false,
            exitCode: reason === 'timeout' ? 124 : 130,
            stdout: stripAnsiAndOsc(stdout + outDecoder.end()).trim(),
            stderr: stripAnsiAndOsc(stderr + errDecoder.end()).trim(),
            truncated,
            timedOut,
            aborted,
            durationMs: Date.now() - started,
            error:
              reason === 'timeout'
                ? `命令执行超时 (${Math.round(effectiveTimeout / 1000)}s)`
                : '任务已被用户中止',
          });
        }, 3000);
        if (typeof forceSettleTimer.unref === 'function') forceSettleTimer.unref();
      }
    };

    const onAbort = () => terminateAndSettleSoon('abort');
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => terminateAndSettleSoon('timeout'), effectiveTimeout);

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = outDecoder.write(chunk);
      if (text && opts.onChunk) {
        try {
          opts.onChunk({ stream: 'stdout', text });
        } catch {}
      }
      if (outBytes < maxBytes) {
        outBytes += chunk.byteLength;
        stdout += text;
      } else {
        truncated = true;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = errDecoder.write(chunk);
      if (text && opts.onChunk) {
        try {
          opts.onChunk({ stream: 'stderr', text });
        } catch {}
      }
      if (errBytes < maxBytes) {
        errBytes += chunk.byteLength;
        stderr += text;
      } else {
        truncated = true;
      }
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: -1,
        stdout: stripAnsiAndOsc(stdout + outDecoder.end()).trim(),
        stderr: stripAnsiAndOsc(stderr + errDecoder.end() + `\n${err.message}`).trim(),
        truncated,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        error: `无法启动进程 (${opts.command}): ${err.message}`,
      });
    });

    child.on('close', (code) => {
      const finalOut = stripAnsiAndOsc(stdout + outDecoder.end()).trim();
      const finalErr = stripAnsiAndOsc(stderr + errDecoder.end()).trim();
      const exitCode = timedOut ? 124 : aborted ? 130 : typeof code === 'number' ? code : -1;
      const ok = !timedOut && !aborted && exitCode === 0;
      const error = timedOut
        ? `命令执行超时 (${Math.round(effectiveTimeout / 1000)}s)`
        : aborted
          ? '任务已被用户中止'
          : exitCode === 0
            ? null
            : finalErr || `进程退出码 ${exitCode}`;

      finish({
        ok,
        exitCode,
        stdout: finalOut,
        stderr: finalErr,
        truncated,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        error,
      });
    });

    if (opts.stdin !== undefined && opts.stdin !== null && child.stdin) {
      try {
        child.stdin.write(opts.stdin, 'utf8');
        child.stdin.end();
      } catch {
        // Handled by 'error'/'close'
      }
    }
  });
}

// ==================== ACTIVE PROCESS / TURN REGISTRY ====================

interface RegisteredTurn {
  info: ActiveTurn;
  controller: AbortController;
}

export class ActiveTurnRegistry {
  private readonly active = new Map<string, RegisteredTurn>();

  register(input: {
    turnId: string;
    sessionId: string | null;
    agentId: string;
    providerId: string;
    roundNumber: number | null;
    statusText?: string;
  }): AbortController {
    const controller = new AbortController();
    this.active.set(input.turnId, {
      info: {
        turnId: input.turnId,
        sessionId: input.sessionId,
        agentId: input.agentId,
        providerId: input.providerId,
        roundNumber: input.roundNumber,
        startedAt: nowIso(),
        streamPreview: '',
        statusText: input.statusText || 'Running...',
      },
      controller,
    });
    return controller;
  }

  appendPreview(turnId: string, chunk: string, statusText?: string): ActiveTurn | null {
    const rec = this.active.get(turnId);
    if (!rec) return null;
    if (chunk) {
      rec.info.streamPreview = (rec.info.streamPreview + chunk).slice(-1200);
    }
    if (statusText) {
      rec.info.statusText = statusText;
    }
    return { ...rec.info };
  }

  unregister(turnId: string): void {
    this.active.delete(turnId);
  }

  list(): ActiveTurn[] {
    return Array.from(this.active.values()).map((v) => ({ ...v.info }));
  }

  abortTurn(turnId: string): boolean {
    const rec = this.active.get(turnId);
    if (!rec) return false;
    rec.controller.abort();
    return true;
  }

  abortSession(sessionId: string): number {
    let count = 0;
    for (const rec of this.active.values()) {
      if (rec.info.sessionId === sessionId) {
        rec.controller.abort();
        count += 1;
      }
    }
    return count;
  }

  abortAll(): number {
    let count = 0;
    for (const rec of this.active.values()) {
      rec.controller.abort();
      count += 1;
    }
    this.active.clear();
    return count;
  }
}

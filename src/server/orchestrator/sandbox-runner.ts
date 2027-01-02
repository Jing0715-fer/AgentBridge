import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { scanAndRedactText } from '../security/dlp-redactor.js';

const execFileAsync = promisify(execFile);

export type SandboxBackend = 'host' | 'docker' | 'podman';

export interface SandboxPolicy {
  backend: SandboxBackend;
  image: string;
  network: 'none' | 'bridge';
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  timeoutMs: number;
  requireSandbox: boolean;
}

export const DEFAULT_SANDBOX_POLICY: SandboxPolicy = {
  backend: 'host',
  image: 'node:22-slim',
  network: 'none',
  memoryMb: 1024,
  cpus: 2,
  pidsLimit: 128,
  timeoutMs: 120_000,
  requireSandbox: false,
};

export interface SandboxExecInput {
  command: string;
  worktreeDir: string;
  policy?: Partial<SandboxPolicy>;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}

export interface SandboxExecResult {
  ok: boolean;
  exitCode: number;
  backendUsed: SandboxBackend;
  containerName: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  argsPreview: string[];
  error?: string;
}

export interface SandboxRuntimeStatus {
  dockerAvailable: boolean;
  podmanAvailable: boolean;
  preferredContainerBackend: 'docker' | 'podman' | null;
  version: string | null;
}

const SAFE_ENV_KEYS = new Set([
  'NODE_ENV',
  'CI',
  'TERM',
  'LANG',
  'LC_ALL',
  'TZ',
  'FORCE_COLOR',
  'NO_COLOR',
]);

export function normalizeSandboxPolicy(input?: Partial<SandboxPolicy>): SandboxPolicy {
  const backend: SandboxBackend =
    input?.backend === 'docker' || input?.backend === 'podman' || input?.backend === 'host'
      ? input.backend
      : DEFAULT_SANDBOX_POLICY.backend;
  const network = input?.network === 'bridge' ? 'bridge' : 'none';
  const memoryMb = Math.min(8192, Math.max(128, Math.round(Number(input?.memoryMb ?? DEFAULT_SANDBOX_POLICY.memoryMb))));
  const cpus = Math.min(8, Math.max(0.5, Number(input?.cpus ?? DEFAULT_SANDBOX_POLICY.cpus)));
  const pidsLimit = Math.min(512, Math.max(32, Math.round(Number(input?.pidsLimit ?? DEFAULT_SANDBOX_POLICY.pidsLimit))));
  const timeoutMs = Math.min(600_000, Math.max(5_000, Math.round(Number(input?.timeoutMs ?? DEFAULT_SANDBOX_POLICY.timeoutMs))));
  const rawImage = String(input?.image || DEFAULT_SANDBOX_POLICY.image).trim();
  const image = /^[a-zA-Z0-9._/:@-]{2,128}$/.test(rawImage) ? rawImage : DEFAULT_SANDBOX_POLICY.image;
  return {
    backend,
    image,
    network,
    memoryMb,
    cpus,
    pidsLimit,
    timeoutMs,
    requireSandbox: Boolean(input?.requireSandbox),
  };
}

export function filterSandboxEnv(env?: Record<string, string | undefined>): Record<string, string> {
  const safe: Record<string, string> = {};
  if (!env) return safe;
  for (const [key, val] of Object.entries(env)) {
    if (!SAFE_ENV_KEYS.has(key) || typeof val !== 'string') continue;
    const dlp = scanAndRedactText(val, { mode: 'redact', redactPii: true, skipLoopbackLlm: false });
    if (!dlp.blocked) {
      safe[key] = dlp.text;
    }
  }
  return safe;
}

/**
 * Builds hardened ephemeral container CLI arguments with read-only rootfs,
 * dropped Linux capabilities, strict worktree-only bind mount, and resource caps.
 */
export function buildContainerRunArgs(input: {
  backend: 'docker' | 'podman';
  containerName: string;
  worktreeDir: string;
  command: string;
  policy: SandboxPolicy;
  safeEnv: Record<string, string>;
}): string[] {
  const absWorktree = path.resolve(input.worktreeDir);
  const args: string[] = [
    'run',
    '--rm',
    '--init',
    '--name',
    input.containerName,
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--network',
    input.policy.network,
    '--memory',
    `${input.policy.memoryMb}m`,
    '--cpus',
    String(input.policy.cpus),
    '--pids-limit',
    String(input.policy.pidsLimit),
    '-v',
    `${absWorktree}:/workspace:rw`,
    '-w',
    '/workspace',
  ];
  for (const [k, v] of Object.entries(input.safeEnv)) {
    args.push('-e', `${k}=${v}`);
  }
  args.push(input.policy.image, 'sh', '-lc', input.command);
  return args;
}

export async function probeSandboxRuntime(): Promise<SandboxRuntimeStatus> {
  const checkBin = async (bin: 'docker' | 'podman'): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync(bin, ['info', '--format', '{{.ServerVersion}}'], {
        timeout: 4_000,
        windowsHide: true,
      });
      const ver = stdout.trim();
      return ver || 'available';
    } catch {
      return null;
    }
  };
  const [dockerVer, podmanVer] = await Promise.all([checkBin('docker'), checkBin('podman')]);
  return {
    dockerAvailable: Boolean(dockerVer),
    podmanAvailable: Boolean(podmanVer),
    preferredContainerBackend: dockerVer ? 'docker' : podmanVer ? 'podman' : null,
    version: dockerVer || podmanVer,
  };
}

export async function runInSandbox(input: SandboxExecInput): Promise<SandboxExecResult> {
  const started = Date.now();
  const policy = normalizeSandboxPolicy(input.policy);
  const safeEnv = filterSandboxEnv(input.env);

  let effectiveBackend: SandboxBackend = policy.backend;
  if (policy.backend === 'docker' || policy.backend === 'podman') {
    const runtime = await probeSandboxRuntime();
    const available = policy.backend === 'docker' ? runtime.dockerAvailable : runtime.podmanAvailable;
    if (!available) {
      if (policy.requireSandbox) {
        return {
          ok: false,
          exitCode: 126,
          backendUsed: policy.backend,
          containerName: null,
          stdout: '',
          stderr: '',
          durationMs: Date.now() - started,
          argsPreview: [],
          error: `Fail-Closed: 所选容器沙箱 ${policy.backend} 不可用且 requireSandbox=true`,
        };
      }
      effectiveBackend = 'host';
    }
  }

  if (effectiveBackend === 'docker' || effectiveBackend === 'podman') {
    const containerName = `ab-sbx-${crypto.randomBytes(5).toString('hex')}`;
    const args = buildContainerRunArgs({
      backend: effectiveBackend,
      containerName,
      worktreeDir: input.worktreeDir,
      command: input.command,
      policy,
      safeEnv,
    });
    return execSpawned(effectiveBackend, args, {
      cwd: input.worktreeDir,
      timeoutMs: policy.timeoutMs,
      signal: input.signal,
      backendUsed: effectiveBackend,
      containerName,
      started,
      onKill: () => {
        execFileAsync(effectiveBackend, ['rm', '-f', containerName], { timeout: 5_000, windowsHide: true }).catch(() => {});
      },
    });
  }

  return execSpawned(input.command, [], {
    cwd: input.worktreeDir,
    timeoutMs: policy.timeoutMs,
    signal: input.signal,
    backendUsed: 'host',
    containerName: null,
    started,
    env: { ...process.env, ...safeEnv },
    shell: true,
  });
}

function execSpawned(
  bin: string,
  args: string[],
  opts: {
    cwd: string;
    timeoutMs: number;
    signal?: AbortSignal;
    backendUsed: SandboxBackend;
    containerName: string | null;
    started: number;
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
    onKill?: () => void;
  }
): Promise<SandboxExecResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: opts.shell ?? false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const cap = 64_000;

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString('utf8');
    });

    const killAll = () => {
      try {
        child.kill('SIGTERM');
      } catch {}
      opts.onKill?.();
    };

    const timer = setTimeout(() => {
      killAll();
      if (!settled) {
        settled = true;
        resolve({
          ok: false,
          exitCode: 124,
          backendUsed: opts.backendUsed,
          containerName: opts.containerName,
          stdout,
          stderr,
          durationMs: Date.now() - opts.started,
          argsPreview: [bin, ...args],
          error: `Sandbox execution timed out after ${opts.timeoutMs}ms`,
        });
      }
    }, opts.timeoutMs);

    const onAbort = () => killAll();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        resolve({
          ok: false,
          exitCode: 127,
          backendUsed: opts.backendUsed,
          containerName: opts.containerName,
          stdout,
          stderr,
          durationMs: Date.now() - opts.started,
          argsPreview: [bin, ...args],
          error: err.message,
        });
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        const exitCode = code ?? 1;
        resolve({
          ok: exitCode === 0,
          exitCode,
          backendUsed: opts.backendUsed,
          containerName: opts.containerName,
          stdout,
          stderr,
          durationMs: Date.now() - opts.started,
          argsPreview: [bin, ...args],
        });
      }
    });
  });
}

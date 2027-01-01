import { spawn, type ChildProcess } from 'node:child_process';
import { defaultPortLeaseAllocator, type PortLease } from './port-lease.js';

export interface ManagedPreviewHandle {
  lease: PortLease;
  url: string;
  command: string;
  dispose: () => Promise<void>;
}

async function killProcessTree(proc: ChildProcess): Promise<void> {
  const pid = proc.pid;
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        const timer = setTimeout(resolve, 1500);
        killer.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        killer.once('error', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        proc.kill('SIGTERM');
      }
    }
  } catch {
    // best-effort cleanup
  }
}

async function waitForHttpReady(url: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + Math.max(1500, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('预览服务等待已取消');
    try {
      const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(1500) });
      if (res.status >= 200 && res.status < 500) return;
    } catch {
      // retry until deadline
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`预览服务未能在 ${timeoutMs}ms 内就绪: ${url}`);
}

/**
 * Starts a short-lived managed preview server for a session/worktree on a leased
 * localhost port, waits until the target URL responds, and guarantees process tree
 * teardown + port lease release via `dispose()`.
 */
export async function startManagedPreviewServer(opts: {
  sessionId: string;
  cwd: string;
  previewCmd: string;
  urlTemplate: string;
  readyTimeoutMs?: number;
  label?: string;
  signal?: AbortSignal;
}): Promise<ManagedPreviewHandle> {
  const lease = await defaultPortLeaseAllocator.acquire(opts.sessionId, opts.label || 'visual-preview');
  const portStr = String(lease.port);
  const resolvedCmd = opts.previewCmd.replace(/\{port\}/g, portStr);
  const resolvedUrl = opts.urlTemplate.replace(/\{port\}/g, portStr);

  const isWin = process.platform === 'win32';
  const child = spawn(resolvedCmd, {
    cwd: opts.cwd,
    shell: true,
    env: {
      ...process.env,
      PORT: portStr,
      AGENT_BRIDGE_PREVIEW_PORT: portStr,
    },
    stdio: 'ignore',
    detached: !isWin,
    windowsHide: true,
  });

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await killProcessTree(child);
    defaultPortLeaseAllocator.releasePort(lease.port, opts.sessionId);
  };

  try {
    await waitForHttpReady(resolvedUrl, opts.readyTimeoutMs ?? 12_000, opts.signal);
    return { lease, url: resolvedUrl, command: resolvedCmd, dispose };
  } catch (err) {
    await dispose();
    throw err;
  }
}

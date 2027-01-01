import net from 'node:net';

export interface PortLease {
  port: number;
  sessionId: string;
  label: string;
  leasedAt: string;
  expiresAt: string;
}

const DEFAULT_START_PORT = 4100;
const DEFAULT_END_PORT = 4999;
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

/**
 * Checks whether a local TCP port on 127.0.0.1 is currently free to bind.
 */
export function isLocalPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true));
    });
  });
}

/**
 * Session-scoped local port lease allocator so concurrent Worktree dev servers
 * and Visual Verify probes never collide on the same localhost port.
 */
export class PortLeaseAllocator {
  private readonly leases = new Map<number, PortLease>();

  constructor(
    private readonly startPort = DEFAULT_START_PORT,
    private readonly endPort = DEFAULT_END_PORT,
    private readonly ttlMs = DEFAULT_TTL_MS
  ) {}

  private pruneExpired(): void {
    const now = Date.now();
    for (const [port, lease] of this.leases.entries()) {
      if (Date.parse(lease.expiresAt) <= now) {
        this.leases.delete(port);
      }
    }
  }

  async acquire(sessionId: string, label = 'dev-server', preferredPort?: number): Promise<PortLease> {
    this.pruneExpired();

    // Reuse existing lease for same (sessionId, label) if still valid
    for (const lease of this.leases.values()) {
      if (lease.sessionId === sessionId && lease.label === label) {
        lease.expiresAt = new Date(Date.now() + this.ttlMs).toISOString();
        return { ...lease };
      }
    }

    const candidates: number[] = [];
    if (
      typeof preferredPort === 'number' &&
      Number.isInteger(preferredPort) &&
      preferredPort >= 1024 &&
      preferredPort <= 65535
    ) {
      candidates.push(preferredPort);
    }
    for (let p = this.startPort; p <= this.endPort; p++) {
      if (p !== preferredPort) candidates.push(p);
    }

    for (const port of candidates) {
      if (this.leases.has(port)) continue;
      if (await isLocalPortFree(port)) {
        const now = Date.now();
        const lease: PortLease = {
          port,
          sessionId,
          label: label.trim().slice(0, 64) || 'dev-server',
          leasedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + this.ttlMs).toISOString(),
        };
        this.leases.set(port, lease);
        return { ...lease };
      }
    }

    throw new Error(`无可用本地端口（范围 ${this.startPort}-${this.endPort}）`);
  }

  releaseSession(sessionId: string): number {
    let released = 0;
    for (const [port, lease] of this.leases.entries()) {
      if (lease.sessionId === sessionId) {
        this.leases.delete(port);
        released++;
      }
    }
    return released;
  }

  releasePort(port: number, sessionId?: string): boolean {
    const existing = this.leases.get(port);
    if (!existing) return false;
    if (sessionId && existing.sessionId !== sessionId) return false;
    this.leases.delete(port);
    return true;
  }

  list(sessionId?: string): PortLease[] {
    this.pruneExpired();
    const rows = Array.from(this.leases.values());
    return (sessionId ? rows.filter((r) => r.sessionId === sessionId) : rows)
      .sort((a, b) => a.port - b.port)
      .map((r) => ({ ...r }));
  }
}

export const defaultPortLeaseAllocator = new PortLeaseAllocator();

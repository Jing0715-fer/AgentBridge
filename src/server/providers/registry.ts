import type { AgentProvider } from './types.js';

export class ProviderRegistry {
  private readonly providers = new Map<string, AgentProvider>();
  private readonly locks = new Map<string, Promise<unknown>>();

  register(provider: AgentProvider): void {
    this.providers.set(provider.id, provider);
  }

  unregister(id: string): boolean {
    return this.providers.delete(id);
  }

  unregisterWhere(predicate: (id: string) => boolean): number {
    let removed = 0;
    for (const id of Array.from(this.providers.keys())) {
      if (predicate(id)) {
        this.providers.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  get(id: string): AgentProvider | null {
    return this.providers.get(id) ?? null;
  }

  list(): AgentProvider[] {
    return Array.from(this.providers.values());
  }

  /**
   * Serializes concurrent invocations targeting the same (sessionId, agentId) key
   * so stateful threads are never corrupted by overlapping calls.
   */
  async withAgentLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chain = prev.then(() => next);
    this.locks.set(lockKey, chain);

    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.locks.get(lockKey) === chain) {
        this.locks.delete(lockKey);
      }
    }
  }
}

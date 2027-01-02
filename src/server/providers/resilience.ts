import type {
  CircuitState,
  FailoverConfig,
  HubConfig,
  ProviderCircuitStatus,
} from '../../shared/schemas.js';
import type { ProviderRegistry } from './registry.js';
import type { ProviderTurnResult } from './types.js';

interface InternalCircuit {
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  nextRetryAtMs: number | null;
  lastError: string | null;
  totalTrips: number;
  totalFailovers: number;
}

const POLICY_BLOCK_RE = /策略拦截|路径越界|禁止写入|未放行|permission tier|read_only mode|SSRF/i;

/**
 * Classifies whether a failed provider turn result is eligible for circuit counting & failover.
 * Explicit user aborts and policy/security rejections NEVER trip the circuit or fail over.
 */
export function isFailoverEligibleResult(
  res: Pick<ProviderTurnResult, 'ok' | 'aborted' | 'timedOut' | 'error' | 'exitCode'>
): boolean {
  if (res.ok || res.aborted) return false;
  const err = String(res.error || '');
  if (err && POLICY_BLOCK_RE.test(err)) return false;
  if (res.timedOut) return true;
  if (
    /429|rate.?limit|quota|too many requests|overloaded|503|502|504|timeout|timed out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|spawn|not found|离线|未启动|连接失败/i.test(
      err
    )
  ) {
    return true;
  }
  return res.exitCode !== 0;
}

/**
 * Checks whether a provider is currently enabled in HubConfig.
 */
export function isProviderEnabledInConfig(providerId: string, config: HubConfig): boolean {
  switch (providerId) {
    case 'codex':
      return Boolean(config.codex.enabled);
    case 'workbuddy':
      return Boolean(config.workbuddy.enabled);
    case 'claude-code':
      return Boolean(config.claudeCode.enabled);
    case 'gemini-cli':
      return Boolean(config.geminiCli.enabled);
    case 'openai-compat':
      return Boolean(config.openaiCompat.enabled);
    default:
      return true;
  }
}

/**
 * Per-provider 3-state circuit breaker (closed -> open -> half_open) + configurable failover chain resolver.
 */
export class ProviderResilienceManager {
  private readonly circuits = new Map<string, InternalCircuit>();
  private poolFallbackResolver: ((primaryProviderId: string, nowMs: number) => string | null) | null = null;

  setPoolFallbackResolver(fn: (primaryProviderId: string, nowMs: number) => string | null): void {
    this.poolFallbackResolver = fn;
  }

  private getOrCreate(providerId: string): InternalCircuit {
    let c = this.circuits.get(providerId);
    if (!c) {
      c = {
        state: 'closed',
        consecutiveFailures: 0,
        openedAtMs: null,
        nextRetryAtMs: null,
        lastError: null,
        totalTrips: 0,
        totalFailovers: 0,
      };
      this.circuits.set(providerId, c);
    }
    return c;
  }

  private refreshState(c: InternalCircuit, nowMs: number): void {
    if (c.state === 'open' && c.nextRetryAtMs !== null && nowMs >= c.nextRetryAtMs) {
      c.state = 'half_open';
    }
  }

  getStatus(providerId: string, nowMs = Date.now()): ProviderCircuitStatus {
    const c = this.getOrCreate(providerId);
    this.refreshState(c, nowMs);
    return {
      providerId,
      state: c.state,
      consecutiveFailures: c.consecutiveFailures,
      openedAt: c.openedAtMs ? new Date(c.openedAtMs).toISOString() : null,
      nextRetryAt: c.nextRetryAtMs ? new Date(c.nextRetryAtMs).toISOString() : null,
      lastError: c.lastError,
      totalTrips: c.totalTrips,
      totalFailovers: c.totalFailovers,
    };
  }

  listAllStatuses(providerIds: string[], nowMs = Date.now()): ProviderCircuitStatus[] {
    const allIds = Array.from(new Set([...providerIds, ...this.circuits.keys()]));
    return allIds.map((id) => this.getStatus(id, nowMs));
  }

  isCircuitOpen(providerId: string, nowMs = Date.now()): boolean {
    const c = this.getOrCreate(providerId);
    this.refreshState(c, nowMs);
    return c.state === 'open';
  }

  recordSuccess(providerId: string): ProviderCircuitStatus {
    const c = this.getOrCreate(providerId);
    c.state = 'closed';
    c.consecutiveFailures = 0;
    c.openedAtMs = null;
    c.nextRetryAtMs = null;
    c.lastError = null;
    return this.getStatus(providerId);
  }

  recordFailure(
    providerId: string,
    errorMsg: string,
    cfg: FailoverConfig,
    nowMs = Date.now()
  ): { tripped: boolean; status: ProviderCircuitStatus } {
    const c = this.getOrCreate(providerId);
    this.refreshState(c, nowMs);
    c.consecutiveFailures += 1;
    c.lastError = String(errorMsg || 'provider_failed').slice(0, 240);

    const threshold = Math.max(1, cfg.failureThreshold || 2);
    const cooldownMs = Math.max(10, cfg.cooldownSec || 120) * 1000;
    let tripped = false;

    if (c.state === 'half_open' || c.consecutiveFailures >= threshold) {
      c.state = 'open';
      c.openedAtMs = nowMs;
      c.nextRetryAtMs = nowMs + cooldownMs;
      c.totalTrips += 1;
      tripped = true;
    }

    return { tripped, status: this.getStatus(providerId, nowMs) };
  }

  recordFailover(fromProviderId: string): void {
    const c = this.getOrCreate(fromProviderId);
    c.totalFailovers += 1;
  }

  resetCircuit(providerId: string): ProviderCircuitStatus {
    const c = this.getOrCreate(providerId);
    c.state = 'closed';
    c.consecutiveFailures = 0;
    c.openedAtMs = null;
    c.nextRetryAtMs = null;
    c.lastError = null;
    return this.getStatus(providerId);
  }

  /**
   * Resolves the next healthy, enabled, registered fallback provider in the configured chain.
   */
  pickFallbackProvider(
    primaryProviderId: string,
    config: HubConfig,
    registry: ProviderRegistry,
    nowMs = Date.now()
  ): string | null {
    if (!config.failover?.enabled) return null;
    const chain = config.failover.chains?.[primaryProviderId] || [];
    for (const candidateId of chain) {
      if (!candidateId || candidateId === primaryProviderId) continue;
      const provider = registry.get(candidateId);
      if (!provider) continue;
      if (!isProviderEnabledInConfig(candidateId, config)) continue;
      if (this.isCircuitOpen(candidateId, nowMs)) continue;
      return candidateId;
    }
    if (this.poolFallbackResolver) {
      const poolNext = this.poolFallbackResolver(primaryProviderId, nowMs);
      if (poolNext && poolNext !== primaryProviderId && registry.get(poolNext) && !this.isCircuitOpen(poolNext, nowMs)) {
        return poolNext;
      }
    }
    return null;
  }
}

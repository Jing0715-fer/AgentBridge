import { selectBanditArm } from './bandit-router.js';
import { evaluateWorkspaceQuota } from '../telemetry/finops-breaker.js';
import type { ExternalMcpRegistry } from '../mcp/external-mcp-registry.js';
import type { WriteService } from '../policy/write-service.js';
import type { AgentBridgeStore } from '../storage/db.js';
import type {
  ModelCapabilityTag,
  ModelEndpoint,
  RoutingPolicy,
  RoutingStrategy,
} from '../storage/db-model-pool.js';
import { OpenAiCompatProvider, type HttpProviderRuntimeDeps } from './openai-compat.js';
import type { ProviderRegistry } from './registry.js';
import type { ProviderResilienceManager } from './resilience.js';

export const POOL_PROVIDER_PREFIX = 'pool:';
export const POOL_AUTO_PREFIX = 'pool:auto';

export function toPoolProviderId(endpointId: string): string {
  return `${POOL_PROVIDER_PREFIX}${endpointId}`;
}

export function fromPoolProviderId(providerId: string): string | null {
  if (!providerId.startsWith(POOL_PROVIDER_PREFIX) || providerId.startsWith(POOL_AUTO_PREFIX)) {
    return null;
  }
  return providerId.slice(POOL_PROVIDER_PREFIX.length) || null;
}

export interface PoolResolveRequest {
  requiredCapabilities?: ModelCapabilityTag[];
  preferredStrategy?: RoutingStrategy;
  excludeProviderIds?: string[];
  workspaceDir?: string;
  nowMs?: number;
}

export interface PoolScoredCandidate {
  endpointId: string;
  providerId: string;
  name: string;
  model: string;
  score: number;
  estimatedCostPer1m: number;
  latencyMs: number;
  priority: number;
  reason: string;
}

export interface PoolResolveResult {
  selected: ModelEndpoint | null;
  providerId: string | null;
  model: string | null;
  strategyUsed: RoutingStrategy;
  candidates: PoolScoredCandidate[];
  fallbackProviderIds: string[];
}

export interface PoolProbeResult {
  endpointId: string;
  providerId: string;
  ok: boolean;
  latencyMs: number;
  models: string[];
  error: string | null;
}

export class ModelPoolRouter {
  private readonly toolRuntime: HttpProviderRuntimeDeps;

  constructor(
    private readonly store: AgentBridgeStore,
    private readonly registry: ProviderRegistry,
    private readonly resilience: ProviderResilienceManager,
    private readonly externalMcp?: ExternalMcpRegistry,
    writes?: WriteService,
    onToolSpan?: HttpProviderRuntimeDeps['onToolSpan']
  ) {
    this.toolRuntime = { store, writes, onToolSpan };
    this.syncRegistry();
    this.resilience.setPoolFallbackResolver((primaryId, nowMs) => this.pickPoolFallback(primaryId, nowMs));
  }

  setToolSpanRecorder(fn: HttpProviderRuntimeDeps['onToolSpan']): void {
    this.toolRuntime.onToolSpan = fn;
  }

  setSubtaskSpawner(fn: HttpProviderRuntimeDeps['spawnSubtask']): void {
    this.toolRuntime.spawnSubtask = fn;
  }

  syncRegistry(): { registered: string[] } {
    this.registry.unregisterWhere((id) => id.startsWith(POOL_PROVIDER_PREFIX));
    const endpoints = this.store.modelPool.listEndpoints().filter((e) => e.enabled);
    const registered: string[] = [];
    for (const ep of endpoints) {
      const pid = toPoolProviderId(ep.id);
      this.registry.register(
        new OpenAiCompatProvider(
          this.externalMcp,
          {
            id: pid,
            displayName: `${ep.name} (Pool)`,
            protocol: ep.protocol,
            baseUrl: ep.baseUrl,
            apiKeyEnv: ep.apiKeyEnv,
            model: ep.defaultModel,
            timeoutMs: ep.timeoutMs,
            supportsVision: ep.supportsVision,
            supportsTools: ep.supportsTools,
            enableBuiltinTools: ep.enableBuiltinTools,
          },
          this.store.security,
          this.toolRuntime
        )
      );
      registered.push(pid);
    }
    return { registered };
  }

  getRoutingPolicy(): RoutingPolicy {
    return this.store.modelPool.getRoutingPolicy('default');
  }

  private getHistoricalTelemetryStats(): Map<string, { avgLatencyMs: number; successRate: number }> {
    const map = new Map<string, { avgLatencyMs: number; successRate: number }>();
    try {
      const rows = this.store.listTurnTelemetry({ limit: 300 });
      const acc = new Map<string, { sumMs: number; okCount: number; total: number }>();
      for (const r of rows) {
        if (!r.providerId.startsWith(POOL_PROVIDER_PREFIX)) continue;
        const cur = acc.get(r.providerId) || { sumMs: 0, okCount: 0, total: 0 };
        cur.sumMs += r.durationMs;
        cur.total += 1;
        if (r.verifyPassed !== false && r.replyChars > 0) cur.okCount += 1;
        acc.set(r.providerId, cur);
      }
      for (const [pid, v] of acc.entries()) {
        map.set(pid, {
          avgLatencyMs: Math.round(v.sumMs / Math.max(1, v.total)),
          successRate: v.okCount / Math.max(1, v.total),
        });
      }
    } catch {}
    return map;
  }

  resolveEndpoint(req: PoolResolveRequest = {}): PoolResolveResult {
    const policy = this.getRoutingPolicy();
    let strategy: RoutingStrategy = req.preferredStrategy ?? policy.strategy;
    const required = (req.requiredCapabilities || []).filter(Boolean);
    const exclude = new Set(req.excludeProviderIds || []);
    const nowMs = req.nowMs ?? Date.now();

    // M50: Automatic FinOps soft-degrade to cost_first when workspace reaches soft_degrade threshold
    if (!req.preferredStrategy) {
      const wsDir = req.workspaceDir || this.store.getConfig().writePolicy.defaultWorkspace || '*';
      try {
        const quotaDecision = evaluateWorkspaceQuota(this.store, wsDir, nowMs);
        if (
          (quotaDecision.status === 'soft_degrade' || quotaDecision.status === 'hard_blocked') &&
          quotaDecision.recommendedStrategy
        ) {
          strategy = quotaDecision.recommendedStrategy;
        }
      } catch {}
    }

    const allEnabled = this.store.modelPool.listEndpoints().filter((ep) => {
      if (!ep.enabled) return false;
      const pid = toPoolProviderId(ep.id);
      if (exclude.has(pid) || exclude.has(ep.id)) return false;
      if (this.resilience.isCircuitOpen(pid, nowMs)) return false;
      for (const cap of required) {
        if (cap === 'vision' && ep.supportsVision) continue;
        if (!ep.capabilities.includes(cap)) return false;
      }
      return true;
    });

    if (allEnabled.length === 0) {
      return {
        selected: null,
        providerId: null,
        model: null,
        strategyUsed: strategy,
        candidates: [],
        fallbackProviderIds: [],
      };
    }

    const telemetry = this.getHistoricalTelemetryStats();
    const explicitOrder: string[] = [];
    for (const cap of required) {
      const ids = policy.capabilityRules[cap] || [];
      for (const id of ids) {
        if (!explicitOrder.includes(id)) explicitOrder.push(id);
      }
    }
    for (const id of policy.fallbackOrder) {
      if (!explicitOrder.includes(id)) explicitOrder.push(id);
    }

    const scored: Array<{ ep: ModelEndpoint; info: PoolScoredCandidate }> = allEnabled.map((ep) => {
      const pid = toPoolProviderId(ep.id);
      const tStat = telemetry.get(pid);
      const latencyMs = tStat?.avgLatencyMs ?? ep.lastLatencyMs ?? 1500;
      const successRate = tStat?.successRate ?? (ep.lastHealthOk === false ? 0.5 : 1);
      const blendedCost = Number(((ep.costInputPer1m * 0.6 + ep.costOutputPer1m * 0.4)).toFixed(4));
      const explicitIdx = explicitOrder.findIndex((x) => x === ep.id || x === pid);
      const explicitBonus = explicitIdx >= 0 ? Math.max(0, 20 - explicitIdx * 4) : 0;

      // Lower score is better across all strategies
      let score = 0;
      let reason = '';
      if (strategy === 'cost_first') {
        score = blendedCost * 100 + ep.priority * 0.05 + latencyMs / 10000 - explicitBonus * 0.2;
        reason = `成本优先 ($${blendedCost}/1M, priority=${ep.priority})`;
      } else if (strategy === 'latency_first') {
        score = latencyMs + (1 - successRate) * 5000 + ep.priority * 0.5 - explicitBonus * 10;
        reason = `延迟优先 (${latencyMs}ms, ok=${Math.round(successRate * 100)}%)`;
      } else if (strategy === 'quality_first') {
        score = ep.priority * 10 - explicitBonus * 5 + (1 - successRate) * 100;
        reason = `质量/优先级优先 (priority=${ep.priority})`;
      } else {
        score =
          ep.priority * 0.4 +
          blendedCost * 12 +
          latencyMs / 250 +
          (1 - successRate) * 40 -
          explicitBonus;
        reason = `均衡策略 ($${blendedCost}/1M, ${latencyMs}ms, priority=${ep.priority})`;
      }

      return {
        ep,
        info: {
          endpointId: ep.id,
          providerId: pid,
          name: ep.name,
          model: ep.defaultModel,
          score: Number(score.toFixed(2)),
          estimatedCostPer1m: blendedCost,
          latencyMs,
          priority: ep.priority,
          reason,
        },
      };
    });

    scored.sort((a, b) => a.info.score - b.info.score || a.ep.priority - b.ep.priority);

    // M41: Thompson Sampling Bandit closed-loop selection when historical feedback exists
    let winner = scored[0]!;
    if (strategy === 'balanced' && scored.length >= 2) {
      try {
        const candidateIds = scored.map((s) => s.info.providerId);
        const existingStats = this.store.bandit.listStats('general');
        const hasSignal = existingStats.some((st) => candidateIds.includes(st.armId) && st.pulls > 0);
        if (hasSignal) {
          const picked = selectBanditArm(this.store.bandit, {
            candidateArmIds: candidateIds,
            taskClass: 'general',
          });
          const matched = scored.find((s) => s.info.providerId === picked.selectedArmId);
          if (matched) {
            winner = matched;
            winner.info.reason = `${winner.info.reason} · Bandit(${picked.explored ? 'explore' : 'exploit'})`;
          }
        }
      } catch {}
    }

    return {
      selected: winner.ep,
      providerId: winner.info.providerId,
      model: winner.ep.defaultModel,
      strategyUsed: strategy,
      candidates: scored.map((s) => s.info),
      fallbackProviderIds: scored.filter((s) => s !== winner).map((s) => s.info.providerId),
    };
  }

  /**
   * Resolves dynamic agent provider IDs such as `pool:auto` or `pool:auto:coding`
   * into a concrete registered `pool:<endpointId>` provider.
   */
  resolveAutoProviderId(rawProviderId: string, excludeProviderIds: string[] = []): string | null {
    if (!rawProviderId.startsWith(POOL_AUTO_PREFIX)) return rawProviderId;
    const capPart = rawProviderId.slice(POOL_AUTO_PREFIX.length).replace(/^:/, '').trim();
    const requiredCapabilities = capPart ? ([capPart] as ModelCapabilityTag[]) : [];
    const res = this.resolveEndpoint({ requiredCapabilities, excludeProviderIds });
    return res.providerId;
  }

  /**
   * Used by ProviderResilienceManager when static failover chains are exhausted or a pool endpoint fails.
   */
  pickPoolFallback(primaryProviderId: string, nowMs = Date.now()): string | null {
    const epId = fromPoolProviderId(primaryProviderId);
    if (epId) {
      const ep = this.store.modelPool.getEndpoint(epId);
      if (ep && ep.capabilities.length > 0) {
        for (const cap of ep.capabilities) {
          const sameCap = this.resolveEndpoint({
            requiredCapabilities: [cap],
            excludeProviderIds: [primaryProviderId],
            nowMs,
          });
          if (sameCap.providerId) return sameCap.providerId;
        }
      }
      const anyPool = this.resolveEndpoint({ excludeProviderIds: [primaryProviderId], nowMs });
      return anyPool.providerId;
    }

    // For built-in providers, only fall back into pool if explicit fallbackOrder includes a pool endpoint
    const policy = this.getRoutingPolicy();
    for (const candidate of policy.fallbackOrder) {
      const pid = candidate.startsWith(POOL_PROVIDER_PREFIX) ? candidate : toPoolProviderId(candidate);
      if (this.registry.get(pid) && !this.resilience.isCircuitOpen(pid, nowMs)) {
        return pid;
      }
    }
    return null;
  }

  async probeEndpoint(endpointId: string): Promise<PoolProbeResult> {
    const ep = this.store.modelPool.getEndpoint(endpointId);
    if (!ep) {
      throw new Error(`模型池端点不存在: ${endpointId}`);
    }
    const pid = toPoolProviderId(ep.id);
    const prov = new OpenAiCompatProvider(
      this.externalMcp,
      {
        id: pid,
        displayName: `${ep.name} (Pool)`,
        protocol: ep.protocol,
        baseUrl: ep.baseUrl,
        apiKeyEnv: ep.apiKeyEnv,
        model: ep.defaultModel,
        timeoutMs: ep.timeoutMs,
        supportsVision: ep.supportsVision,
        supportsTools: ep.supportsTools,
        enableBuiltinTools: ep.enableBuiltinTools,
      },
      this.store.security,
      this.toolRuntime
    );
    const cfg = this.store.getConfig();
    const started = Date.now();
    const health = await prov.checkHealth(cfg);
    const latencyMs = Date.now() - started;
    const models = health.online ? (await prov.listModels(cfg)).map((m) => m.id) : ep.models;
    this.store.modelPool.updateProbeResult(ep.id, {
      ok: health.online,
      latencyMs,
      models,
    });
    this.syncRegistry();
    return {
      endpointId: ep.id,
      providerId: pid,
      ok: health.online,
      latencyMs,
      models,
      error: health.error,
    };
  }
}

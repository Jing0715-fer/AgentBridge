import { Suspense, lazy, useEffect, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { FinOpsPanel, type CostAttributionData, type CostTrendsData } from '@web/components/FinOpsPanel';
import {
  OpsGovernancePanel,
  type DbHealthItem,
  type OutboundDeliveryItem,
  type OutboundWebhookItem,
} from '@web/components/OpsGovernancePanel';
import { SchedulesPanel } from '@web/components/SchedulesPanel';
import {
  MonitorTelemetryTables,
  type AgentMetricRow,
  type AgentRuntimeRow,
  type BehaviorLogItem,
  type PresetMetricRow,
  type ProviderMetricRow,
} from '@web/components/monitor/MonitorTelemetryTables';
import { formatBytes } from '@web/utils/markdown';

const ObservabilityWaterfallPanel = lazy(() =>
  import('@web/components/ObservabilityWaterfallPanel').then((m) => ({ default: m.ObservabilityWaterfallPanel }))
);

interface MonitorSummaryData {
  totals: { sessions: number; activeSessions: number; dbFileBytes: number };
  config?: { writePolicy?: { defaultWorkspace?: string } };
  agents: AgentRuntimeRow[];
  recentBehaviors: BehaviorLogItem[];
}

interface CollaborationMetricsData {
  summary: {
    firstPassVerifyRate?: number | null;
    avgRoundsToComplete: number;
    p50LatencyMs?: number | null;
    p95LatencyMs?: number | null;
    avgTokensPerGreenDelivery?: number | null;
    circuitBreakerIntercepts?: number;
    totalEstimatedTokens?: number;
  };
  comparisons?: {
    silentContract: {
      onAvgTokensPerGreenDelivery: number | null;
      offAvgTokensPerGreenDelivery: number | null;
      onSessions: number;
      offSessions: number;
    };
    pitfalls: { entryCount: number; totalHits: number; firstPassVerifyRate: number | null };
    visualVerify: { totalRuns: number; failedRuns: number; diffRegressions: number };
    forkReplay: {
      forkedCompletionRate: number | null;
      standardCompletionRate: number | null;
      forkedSessions: number;
      standardSessions: number;
    };
  };
  byPreset?: PresetMetricRow[];
  byProvider?: ProviderMetricRow[];
  agents: AgentMetricRow[];
}

export function MonitorView() {
  const [summary, setSummary] = useState<MonitorSummaryData | null>(null);
  const [metrics, setMetrics] = useState<CollaborationMetricsData | null>(null);
  const [costAttr, setCostAttr] = useState<CostAttributionData | null>(null);
  const [costTrends, setCostTrends] = useState<CostTrendsData | null>(null);
  const [dbHealth, setDbHealth] = useState<DbHealthItem | null>(null);
  const [webhooks, setWebhooks] = useState<OutboundWebhookItem[]>([]);
  const [deliveries, setDeliveries] = useState<OutboundDeliveryItem[]>([]);
  const [loading, setLoading] = useState(true);

  const load = async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const [s, m, wh, deliv, ca, ct, dbh] = await Promise.all([
        apiFetch<MonitorSummaryData>('/api/monitor/summary', { signal }),
        apiFetch<CollaborationMetricsData>('/api/metrics/collaboration', { signal }),
        apiFetch<{ webhooks: OutboundWebhookItem[] }>('/api/control-plane/outbound-webhooks', { signal }).catch(() => ({
          webhooks: [],
        })),
        apiFetch<{ deliveries: OutboundDeliveryItem[] }>('/api/control-plane/outbound-webhooks/deliveries?limit=20', {
          signal,
        }).catch(() => ({ deliveries: [] })),
        apiFetch<CostAttributionData>('/api/benchmarks/cost-attribution', { signal }).catch(() => null),
        apiFetch<CostTrendsData>('/api/benchmarks/cost-trends?days=14', { signal }).catch(() => null),
        apiFetch<DbHealthItem>('/api/ops/db/health', { signal }).catch(() => null),
      ]);
      setSummary(s);
      setMetrics(m);
      setWebhooks(wh.webhooks || []);
      setDeliveries(deliv.deliveries || []);
      setCostAttr(ca);
      setCostTrends(ct);
      setDbHealth(dbh);
    } catch {
      // ignore abort
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    const id = setInterval(() => void load(ctrl.signal), 15_000);
    return () => {
      ctrl.abort();
      clearInterval(id);
    };
  }, []);

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-line bg-surface/70 shrink-0">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <Activity className="w-4 h-4 text-accent-text" />
            <span>行为监控与真实结构化遥测</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5">
            指标源自 SQLite <code className="font-mono text-fg-2">turn_telemetry</code>、<code className="font-mono text-fg-2">verification_runs</code> 与 <code className="font-mono text-fg-2">deliveries</code> 表。
          </p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading} className="btn btn-secondary btn-sm">
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-5 text-ui">
        {metrics && summary && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3">
              {[
                { label: '会话总数 / 活跃', value: `${summary.totals.sessions} / ${summary.totals.activeSessions}` },
                {
                  label: '首验通过率',
                  value:
                    metrics.summary.firstPassVerifyRate !== null && metrics.summary.firstPassVerifyRate !== undefined
                      ? `${metrics.summary.firstPassVerifyRate}%`
                      : '-',
                },
                { label: '平均收敛轮次', value: `${metrics.summary.avgRoundsToComplete} 轮` },
                {
                  label: '延迟 P50 / P95',
                  value: metrics.summary.p50LatencyMs
                    ? `${(metrics.summary.p50LatencyMs / 1000).toFixed(1)}s / ${((metrics.summary.p95LatencyMs || 0) / 1000).toFixed(1)}s`
                    : '-',
                },
                {
                  label: '单次绿交均耗 Token',
                  value:
                    metrics.summary.avgTokensPerGreenDelivery !== null &&
                    metrics.summary.avgTokensPerGreenDelivery !== undefined
                      ? Number(metrics.summary.avgTokensPerGreenDelivery).toLocaleString()
                      : '-',
                },
                { label: '自动熔断拦截', value: `${Number(metrics.summary.circuitBreakerIntercepts || 0)} 次` },
                { label: '累计估算 Token', value: Number(metrics.summary.totalEstimatedTokens || 0).toLocaleString() },
                { label: 'SQLite 存储占用', value: formatBytes(summary.totals.dbFileBytes) },
              ].map((k) => (
                <div key={k.label} className="card p-4">
                  <div className="section-label">{k.label}</div>
                  <div className="mt-2 text-lg leading-7 font-semibold tracking-tight font-mono tabular-nums text-fg">
                    {k.value}
                  </div>
                </div>
              ))}
            </div>

            {metrics.comparisons && (
              <div className="card overflow-hidden">
                <div className="px-4 py-3 border-b border-line flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-ui font-semibold text-fg">v3.4 收益对照基准 (A/B & ROI)</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const data = await apiFetch<Record<string, unknown>>('/api/pitfalls/export');
                          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = `agentbridge-pitfalls-${new Date().toISOString().slice(0, 10)}.json`;
                          a.click();
                          URL.revokeObjectURL(url);
                        } catch {}
                      }}
                      className="btn btn-secondary btn-xs"
                    >
                      导出脱敏 Pitfall 包
                    </button>
                    <label className="btn btn-secondary btn-xs cursor-pointer">
                      导入 Pitfall 包
                      <input
                        type="file"
                        accept="application/json,.json"
                        className="hidden"
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          try {
                            const parsed = JSON.parse(await file.text()) as { items?: unknown[] };
                            const targetWs = summary?.config?.writePolicy?.defaultWorkspace || '.';
                            await apiFetch('/api/pitfalls/import', {
                              method: 'POST',
                              body: JSON.stringify({ targetWorkspaceDir: targetWs, items: parsed.items || [] }),
                            });
                            await load();
                          } catch {}
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const srcWs = summary?.config?.writePolicy?.defaultWorkspace || undefined;
                          await apiFetch('/api/pitfalls/sync-all', {
                            method: 'POST',
                            body: JSON.stringify({ sourceWorkspaceDir: srcWs }),
                          });
                          await load();
                        } catch {}
                      }}
                      className="btn btn-secondary btn-xs"
                    >
                      跨仓同步 Pitfall
                    </button>
                    <span className="section-label">Before / After</span>
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 divide-y md:divide-y-0 md:divide-x divide-line text-xs">
                  <div className="p-4 space-y-1">
                    <div className="section-label">静默契约 Token 对照</div>
                    <div className="font-mono text-fg tabular-nums">
                      ON: {metrics.comparisons.silentContract.onAvgTokensPerGreenDelivery !== null ? Number(metrics.comparisons.silentContract.onAvgTokensPerGreenDelivery).toLocaleString() : '-'} · OFF: {metrics.comparisons.silentContract.offAvgTokensPerGreenDelivery !== null ? Number(metrics.comparisons.silentContract.offAvgTokensPerGreenDelivery).toLocaleString() : '-'}
                    </div>
                    <div className="text-fg-muted">
                      会话 {metrics.comparisons.silentContract.onSessions} / {metrics.comparisons.silentContract.offSessions}
                    </div>
                  </div>
                  <div className="p-4 space-y-1">
                    <div className="section-label">Pitfall 经验库命中</div>
                    <div className="font-mono text-fg tabular-nums">
                      {metrics.comparisons.pitfalls.entryCount} 条 · {metrics.comparisons.pitfalls.totalHits} 次命中
                    </div>
                    <div className="text-fg-muted">
                      首验通过率: {metrics.comparisons.pitfalls.firstPassVerifyRate !== null ? `${metrics.comparisons.pitfalls.firstPassVerifyRate}%` : '-'}
                    </div>
                  </div>
                  <div className="p-4 space-y-1">
                    <div className="section-label">Visual Verify 视觉拦截</div>
                    <div className="font-mono text-fg tabular-nums">
                      共 {metrics.comparisons.visualVerify.totalRuns} 次 · 拦截 {metrics.comparisons.visualVerify.failedRuns} 次
                    </div>
                    <div className="text-fg-muted">
                      基线差异回归: {metrics.comparisons.visualVerify.diffRegressions} 次
                    </div>
                  </div>
                  <div className="p-4 space-y-1">
                    <div className="section-label">Fork-from-Failure 挽救率</div>
                    <div className="font-mono text-fg tabular-nums">
                      Fork: {metrics.comparisons.forkReplay.forkedCompletionRate !== null ? `${metrics.comparisons.forkReplay.forkedCompletionRate}%` : '-'} · 常规: {metrics.comparisons.forkReplay.standardCompletionRate !== null ? `${metrics.comparisons.forkReplay.standardCompletionRate}%` : '-'}
                    </div>
                    <div className="text-fg-muted">
                      样本 {metrics.comparisons.forkReplay.forkedSessions} / {metrics.comparisons.forkReplay.standardSessions}
                    </div>
                  </div>
                </div>
              </div>
            )}

            <MonitorTelemetryTables
              byPreset={metrics.byPreset || []}
              byProvider={metrics.byProvider || []}
              agents={metrics.agents || []}
              runtimeAgents={summary.agents || []}
              recentBehaviors={summary.recentBehaviors || []}
            />

            <FinOpsPanel costAttr={costAttr} costTrends={costTrends} />
            <Suspense fallback={null}>
              <ObservabilityWaterfallPanel />
            </Suspense>
            <SchedulesPanel />
            <OpsGovernancePanel
              dbHealth={dbHealth}
              webhooks={webhooks}
              deliveries={deliveries}
              onRefresh={load}
            />
          </>
        )}
      </div>
    </div>
  );
}

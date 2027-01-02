import { Suspense, lazy, useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

const BanditStatsCard = lazy(() =>
  import('./BanditStatsCard').then((m) => ({ default: m.BanditStatsCard }))
);

interface WorkspaceQuotaStatus {
  workspaceDir: string;
  status: 'ok' | 'soft_degrade' | 'hard_blocked';
  dailyUsd: number;
  weeklyUsd: number;
  dailyPct: number;
  weeklyPct: number;
  quota: { dailyUsdLimit: number; weeklyUsdLimit: number; softDegradePct: number } | null;
}

export interface CostAttributionData {
  totalTurns: number;
  totalTokens: number;
  totalEstimatedUsd: number;
  byWorkspace: Array<{ workspaceDir: string; turns: number; tokens: number; estimatedUsd: number }>;
  bySession: Array<{ sessionId: string; title: string; turns: number; tokens: number; estimatedUsd: number }>;
}

export interface CostTrendsData {
  days: number;
  thresholdUsd: number;
  series: Array<{
    date: string;
    turns: number;
    tokens: number;
    estimatedUsd: number;
    avgLatencyMs: number;
    anomaly: boolean;
  }>;
  summary: {
    totalEstimatedUsd: number;
    avgDailyUsd: number;
    maxDailyUsd: number;
    anomalyDays: number;
  };
}

export function FinOpsPanel({
  costAttr,
  costTrends,
}: {
  costAttr: CostAttributionData | null;
  costTrends: CostTrendsData | null;
}) {
  const [quotas, setQuotas] = useState<WorkspaceQuotaStatus[]>([]);

  useEffect(() => {
    let active = true;
    void apiFetch<{ ok: boolean; statuses?: WorkspaceQuotaStatus[] }>('/api/finops/quotas')
      .then((res) => {
        if (active && Array.isArray(res.statuses)) setQuotas(res.statuses);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  if (!costAttr) return null;

  const series = costTrends?.series || [];
  const maxUsd = Math.max(0.0001, ...series.map((p) => p.estimatedUsd));

  return (
    <div className="card overflow-hidden">
      <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-ui font-semibold text-fg">FinOps 成本归因与趋势看板</span>
          <span className="chip tone-neutral font-mono tabular-nums">
            ${Number(costAttr.totalEstimatedUsd || 0).toFixed(4)}
          </span>
          <span className="text-xs text-fg-muted font-mono tabular-nums">
            {Number(costAttr.totalTokens || 0).toLocaleString()} tokens · {costAttr.totalTurns || 0} turns
          </span>
          {costTrends && costTrends.summary.anomalyDays > 0 && (
            <span className="chip tone-danger font-mono text-2xs">
              异常日 {costTrends.summary.anomalyDays}
            </span>
          )}
        </div>
        <a
          href="/api/benchmarks/cost-attribution.csv"
          download="agentbridge-cost-attribution.csv"
          className="btn btn-secondary btn-xs"
        >
          导出 CSV
        </a>
      </div>

      {/* M50: Workspace FinOps Quota Status Strip */}
      {quotas.length > 0 && (
        <div className="px-4 py-2 border-b border-line bg-surface/60 flex flex-wrap items-center gap-2 text-2xs">
          <span className="font-medium text-fg-muted">工作区配额熔断:</span>
          {quotas.slice(0, 4).map((q) => (
            <span
              key={q.workspaceDir}
              className={`chip font-mono tabular-nums ${
                q.status === 'hard_blocked'
                  ? 'tone-danger'
                  : q.status === 'soft_degrade'
                    ? 'tone-warn'
                    : 'tone-success'
              }`}
              title={`${q.workspaceDir} · 日 $${q.dailyUsd.toFixed(4)}/${q.quota?.dailyUsdLimit ?? '-'} · 周 $${q.weeklyUsd.toFixed(4)}/${q.quota?.weeklyUsdLimit ?? '-'}`}
            >
              {q.workspaceDir === '*' ? '全局默认' : q.workspaceDir.split(/[\\/]/).pop()} · {q.status} ({Math.max(q.dailyPct, q.weeklyPct)}%)
            </span>
          ))}
        </div>
      )}

      {/* 14-day Lightweight SVG Cost Trend Bar */}
      {series.length > 0 && (
        <div className="px-4 py-3 border-b border-line bg-surface/40">
          <div className="flex items-center justify-between text-2xs text-fg-muted mb-2">
            <span>近 {costTrends?.days || 14} 日成本趋势 (USD / 日)</span>
            <span className="font-mono tabular-nums">
              日均 ${Number(costTrends?.summary.avgDailyUsd || 0).toFixed(4)} · 峰值 $
              {Number(costTrends?.summary.maxDailyUsd || 0).toFixed(4)} · 阈值 $
              {Number(costTrends?.thresholdUsd || 2).toFixed(2)}
            </span>
          </div>
          <div className="flex items-end gap-1 h-12" aria-label="14日成本趋势">
            {series.map((pt) => {
              const pct = pt.estimatedUsd > 0 ? Math.max(8, Math.round((pt.estimatedUsd / maxUsd) * 100)) : 4;
              return (
                <div
                  key={pt.date}
                  title={`${pt.date}: $${pt.estimatedUsd.toFixed(4)} (${pt.turns} turns, ${pt.tokens} tok)`}
                  className="flex-1 flex flex-col items-center justify-end h-full"
                >
                  <div
                    style={{ height: `${pct}%` }}
                    className={`w-full rounded-t-sm transition-all ${
                      pt.anomaly ? 'bg-danger/85' : pt.estimatedUsd > 0 ? 'bg-accent-text/75' : 'bg-line/70'
                    }`}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-line">
        <div className="p-3">
          <div className="text-xs font-medium text-fg-muted mb-2">Top Workspaces (USD)</div>
          {(costAttr.byWorkspace || []).length === 0 ? (
            <div className="text-xs text-fg-faint py-4 text-center">暂无成本记录</div>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-fg-faint border-b border-line">
                  <th className="text-left py-1 font-medium">Workspace</th>
                  <th className="text-right py-1 font-medium">Tokens</th>
                  <th className="text-right py-1 font-medium">USD</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/60">
                {(costAttr.byWorkspace || []).slice(0, 6).map((w) => (
                  <tr key={w.workspaceDir}>
                    <td className="py-1.5 font-mono truncate max-w-[220px]" title={w.workspaceDir}>
                      {w.workspaceDir}
                    </td>
                    <td className="py-1.5 text-right font-mono tabular-nums text-fg-muted">
                      {Number(w.tokens || 0).toLocaleString()}
                    </td>
                    <td className="py-1.5 text-right font-mono tabular-nums text-fg">
                      ${Number(w.estimatedUsd || 0).toFixed(4)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="p-3">
          <div className="text-xs font-medium text-fg-muted mb-2">Top Sessions (USD)</div>
          {(costAttr.bySession || []).length === 0 ? (
            <div className="text-xs text-fg-faint py-4 text-center">暂无会话成本</div>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-fg-faint border-b border-line">
                  <th className="text-left py-1 font-medium">Session</th>
                  <th className="text-right py-1 font-medium">Turns</th>
                  <th className="text-right py-1 font-medium">USD</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/60">
                {(costAttr.bySession || []).slice(0, 6).map((s) => (
                  <tr key={s.sessionId}>
                    <td className="py-1.5 truncate max-w-[220px]" title={s.title}>
                      {s.title}
                    </td>
                    <td className="py-1.5 text-right font-mono tabular-nums text-fg-muted">{s.turns}</td>
                    <td className="py-1.5 text-right font-mono tabular-nums text-fg">
                      ${Number(s.estimatedUsd || 0).toFixed(4)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      <Suspense fallback={null}>
        <BanditStatsCard />
      </Suspense>
    </div>
  );
}

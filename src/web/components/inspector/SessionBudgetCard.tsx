import { useCallback, useEffect, useState } from 'react';
import { Gauge, RefreshCw } from 'lucide-react';
import { apiFetch } from '@web/api/client';

interface BudgetSnapshot {
  ok: boolean;
  exceededReasons: string[];
  policy: {
    maxTotalDurationSec: number;
    maxEstimatedTokens: number;
    maxConsecutiveFailures: number;
    maxEstimatedUsd?: number;
  };
  usage: {
    totalDurationSec: number;
    totalTokens: number;
    consecutiveFailures: number;
    estimatedUsd?: number;
    turns: number;
  };
}

export function SessionBudgetCard({ sessionId, round }: { sessionId: string; round: number }) {
  const [data, setData] = useState<BudgetSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<BudgetSnapshot>(`/api/sessions/${sessionId}/budget`);
      setData(res);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load, round]);

  if (!data) return null;

  const metrics: Array<{ label: string; current: number; max: number; display: string }> = [
    {
      label: '累计耗时',
      current: data.usage.totalDurationSec,
      max: Math.max(1, data.policy.maxTotalDurationSec),
      display: `${data.usage.totalDurationSec}s / ${data.policy.maxTotalDurationSec}s`,
    },
    {
      label: '估算 Token',
      current: data.usage.totalTokens,
      max: Math.max(1, data.policy.maxEstimatedTokens),
      display: `${data.usage.totalTokens.toLocaleString()} / ${data.policy.maxEstimatedTokens.toLocaleString()}`,
    },
    {
      label: '估算费用',
      current: data.usage.estimatedUsd ?? 0,
      max: Math.max(0.01, data.policy.maxEstimatedUsd ?? 5),
      display: `$${(data.usage.estimatedUsd ?? 0).toFixed(3)} / $${(data.policy.maxEstimatedUsd ?? 5).toFixed(2)}`,
    },
    {
      label: '连续失败',
      current: data.usage.consecutiveFailures,
      max: Math.max(1, data.policy.maxConsecutiveFailures),
      display: `${data.usage.consecutiveFailures} / ${data.policy.maxConsecutiveFailures}`,
    },
  ];

  return (
    <section className="card p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 section-label">
          <Gauge className="w-3.5 h-3.5 text-accent-text" />
          <span>会话预算实时进度</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className={`chip ${data.ok ? 'tone-success' : 'tone-danger'}`}>
            {data.ok ? '健康' : '已熔断'}
          </span>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            aria-label="刷新预算进度"
            className="p-0.5 text-fg-faint hover:text-fg transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <div className="space-y-2">
        {metrics.map((m) => {
          const pct = Math.min(100, Math.round((m.current / m.max) * 100));
          const barColor = pct >= 95 ? 'bg-danger' : pct >= 75 ? 'bg-warning' : 'bg-accent';
          return (
            <div key={m.label} className="space-y-1">
              <div className="flex items-center justify-between text-2xs">
                <span className="text-fg-muted">{m.label}</span>
                <span className="font-mono tabular-nums text-fg-2">{m.display}</span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-elevated overflow-hidden">
                <div className={`h-full rounded-full transition-all ${barColor}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
      </div>

      {!data.ok && data.exceededReasons.length > 0 && (
        <div className="rounded-lg bg-danger/10 border border-danger/25 px-2.5 py-1.5 text-2xs text-danger leading-snug">
          {data.exceededReasons.join('；')}
        </div>
      )}
    </section>
  );
}

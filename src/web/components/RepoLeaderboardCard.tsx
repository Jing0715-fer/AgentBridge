import { useCallback, useEffect, useState } from 'react';
import { Award, Play, RefreshCw } from 'lucide-react';
import { apiFetch } from '@web/api/client';

interface StrategyRow {
  strategy: string;
  tasksTotal: number;
  tasksPassed: number;
  passAt1Pct: number;
  avgUsd: number;
  totalUsd: number;
  p95LatencyMs: number;
}

interface RepoBenchmarkRunDto {
  id: string;
  suiteName: string;
  taskCount: number;
  strategies: StrategyRow[];
  costDeltaPct: number;
  qualityDeltaPct: number;
  createdAt: string;
}

export function RepoLeaderboardCard() {
  const [runs, setRuns] = useState<RepoBenchmarkRunDto[]>([]);
  const [running, setRunning] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<{ ok: boolean; runs?: RepoBenchmarkRunDto[] }>('/api/benchmarks/repo/leaderboard?limit=5');
      setRuns(res.runs || []);
    } catch {}
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const triggerRun = async () => {
    setRunning(true);
    try {
      await apiFetch('/api/benchmarks/repo/run', { method: 'POST', body: JSON.stringify({}) });
      await load();
    } finally {
      setRunning(false);
    }
  };

  const latest = runs[0] || null;

  return (
    <div className="rounded-xl border border-line bg-surface p-3.5 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
          <Award className="w-3.5 h-3.5 text-accent-text" />
          <span>真实仓库基准榜 (Static Primary vs Bandit Balanced)</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={running}
            onClick={() => void triggerRun()}
            className="btn btn-primary h-6 px-2 text-[11px] flex items-center gap-1"
          >
            <Play className="w-3 h-3" />
            {running ? '压测中...' : '运行仓库基准'}
          </button>
          <button type="button" onClick={() => void load()} className="btn btn-secondary h-6 px-2 text-[11px]">
            <RefreshCw className="w-3 h-3" />
          </button>
        </div>
      </div>

      {!latest ? (
        <div className="text-xs text-fg-muted py-2 text-center">
          尚未运行离线真实仓库基准（点击「运行仓库基准」对比 Pass@1 / 均价 / P95）
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-muted">
            <span className="font-mono text-fg">{latest.suiteName}</span>
            <span className="chip tone-neutral font-mono">{latest.taskCount} tasks</span>
            <span className={`chip font-mono ${latest.costDeltaPct <= 0 ? 'tone-success' : 'tone-warn'}`}>
              成本变化 {latest.costDeltaPct > 0 ? `+${latest.costDeltaPct}%` : `${latest.costDeltaPct}%`}
            </span>
            <span className={`chip font-mono ${latest.qualityDeltaPct >= 0 ? 'tone-success' : 'tone-danger'}`}>
              质量变化 {latest.qualityDeltaPct >= 0 ? `+${latest.qualityDeltaPct}%` : `${latest.qualityDeltaPct}%`}
            </span>
          </div>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-fg-faint border-b border-line">
                <th className="text-left py-1 font-medium">策略</th>
                <th className="text-right py-1 font-medium">Pass@1</th>
                <th className="text-right py-1 font-medium">均价 (USD)</th>
                <th className="text-right py-1 font-medium">P95 (ms)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/60">
              {latest.strategies.map((s) => (
                <tr key={s.strategy}>
                  <td className="py-1.5 font-mono text-fg">{s.strategy}</td>
                  <td className="py-1.5 text-right font-mono tabular-nums text-fg">
                    {s.passAt1Pct}% ({s.tasksPassed}/{s.tasksTotal})
                  </td>
                  <td className="py-1.5 text-right font-mono tabular-nums text-fg-muted">
                    ${s.avgUsd.toFixed(4)}
                  </td>
                  <td className="py-1.5 text-right font-mono tabular-nums text-fg-muted">
                    {s.p95LatencyMs}ms
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

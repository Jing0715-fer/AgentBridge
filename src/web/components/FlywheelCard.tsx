import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { apiFetch } from '@web/api/client';

interface FlywheelCaseView {
  id: string;
  sourceSessionId: string;
  sourceSnapshotId: string;
  failureKind: string;
  winningArmId: string | null;
  banditUpdated: boolean;
  memoryEntryId: string | null;
  status: string;
}

interface FlywheelPayload {
  summary: {
    totalCases: number;
    promoted: number;
    resolved: number;
    banditUpdates: number;
    crystallizedMemories: number;
  };
  cases: FlywheelCaseView[];
}

export function FlywheelCard() {
  const [data, setData] = useState<FlywheelPayload | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [overnightDigest, setOvernightDigest] = useState<string | null>(null);
  const [runningOvernight, setRunningOvernight] = useState(false);

  const load = useCallback(async () => {
    try {
      const [res, rep] = await Promise.all([
        apiFetch<FlywheelPayload>('/api/flywheel/cases'),
        apiFetch<{ ok: boolean; reports?: Array<{ digestMarkdown: string }> }>('/api/flywheel/overnight/reports?limit=1').catch(() => null),
      ]);
      setData(res);
      if (rep?.reports?.[0]?.digestMarkdown) {
        setOvernightDigest(rep.reports[0].digestMarkdown);
      }
    } catch {}
  }, []);

  const runOvernight = async () => {
    setRunningOvernight(true);
    try {
      const res = await apiFetch<{ ok: boolean; report?: { digestMarkdown: string } }>('/api/flywheel/overnight/run', {
        method: 'POST',
        body: JSON.stringify({ lookbackHours: 24, maxCases: 10, maxBudgetUsd: 1.0 }),
      });
      if (res.report?.digestMarkdown) setOvernightDigest(res.report.digestMarkdown);
      await load();
    } finally {
      setRunningOvernight(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  const runSweep = async (id: string) => {
    setBusyId(id);
    try {
      await apiFetch(`/api/flywheel/cases/${id}/sweep`, {
        method: 'POST',
        body: JSON.stringify({ candidateArms: ['codex', 'gemini', 'claude'] }),
      });
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const crystallize = async (id: string) => {
    setBusyId(id);
    try {
      await apiFetch(`/api/flywheel/cases/${id}/crystallize`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await load();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="rounded-xl border border-line bg-surface p-3.5 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
          <Sparkles className="w-3.5 h-3.5 text-accent-text" />
          <span>Failure-to-Eval-to-Bandit 自愈飞轮</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={runningOvernight}
            onClick={() => void runOvernight()}
            className="btn btn-primary h-6 px-2 text-[11px]"
          >
            {runningOvernight ? '巡检中...' : '夜间巡检'}
          </button>
          <button type="button" onClick={() => void load()} className="btn btn-secondary h-6 px-2 text-[11px]">
            <RefreshCw className="w-3 h-3" />
          </button>
        </div>
      </div>
      {overnightDigest && (
        <pre className="rounded-lg bg-elevated/70 px-2.5 py-2 text-[10px] text-fg-muted whitespace-pre-wrap font-mono leading-relaxed">
          {overnightDigest}
        </pre>
      )}
      {data && (
        <div className="grid grid-cols-4 gap-2 text-center">
          {[
            ['总案例', data.summary.totalCases],
            ['待回放', data.summary.promoted],
            ['Bandit 回灌', data.summary.banditUpdates],
            ['记忆沉淀', data.summary.crystallizedMemories],
          ].map(([label, val]) => (
            <div key={String(label)} className="rounded-lg bg-elevated px-2 py-1.5">
              <div className="text-[10px] text-fg-muted">{label}</div>
              <div className="text-sm font-mono font-semibold text-fg tabular-nums">{val}</div>
            </div>
          ))}
        </div>
      )}
      {!data || data.cases.length === 0 ? (
        <div className="text-xs text-fg-muted py-2 text-center">暂无故障飞轮用例（失败 Turn 快照可一键提升）</div>
      ) : (
        <div className="space-y-1.5">
          {data.cases.slice(0, 5).map((c) => (
            <div key={c.id} className="flex items-center justify-between gap-2 rounded-lg bg-elevated/60 px-2.5 py-1.5 text-xs">
              <div className="min-w-0">
                <div className="font-mono text-[11px] truncate text-fg">{c.sourceSnapshotId}</div>
                <div className="text-[10px] text-fg-muted">
                  {c.failureKind} · {c.status} {c.winningArmId ? `· 胜出 ${c.winningArmId}` : ''}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {!c.banditUpdated && (
                  <button
                    type="button"
                    disabled={busyId === c.id}
                    onClick={() => void runSweep(c.id)}
                    className="btn btn-secondary h-6 px-2 text-[11px]"
                  >
                    重放寻优
                  </button>
                )}
                {c.banditUpdated && !c.memoryEntryId && (
                  <button
                    type="button"
                    disabled={busyId === c.id}
                    onClick={() => void crystallize(c.id)}
                    className="btn btn-primary h-6 px-2 text-[11px]"
                  >
                    沉淀记忆
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

import React, { useCallback, useEffect, useState } from 'react';
import { GitBranch, CheckCircle2, RotateCcw, Plus, RefreshCw } from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAppStore } from '../store/useAppStore';

interface CanaryArmStats {
  samples: number;
  passRatePct: number | null;
  avgUsd: number;
}

interface CanaryEvalRow {
  experiment: {
    id: string;
    name: string;
    targetKind: 'model_route' | 'skill_version';
    baselineRef: string;
    candidateRef: string;
    trafficPct: number;
    status: string;
  };
  baseline: CanaryArmStats;
  candidate: CanaryArmStats;
  passDropPct: number | null;
  usdSavingPct: number | null;
  decision: string;
  reason: string;
}

export const CanaryExperimentsTab: React.FC = () => {
  const { pushToast } = useAppStore();
  const [rows, setRows] = useState<CanaryEvalRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [name, setName] = useState('');
  const [baselineRef, setBaselineRef] = useState('provider:codex');
  const [candidateRef, setCandidateRef] = useState('provider:gemini');
  const [trafficPct, setTrafficPct] = useState(15);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch<{ experiments: CanaryEvalRow[] }>('/api/canary/experiments');
      setRows(data.experiments || []);
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async () => {
    if (!name.trim()) return;
    try {
      await apiFetch('/api/canary/experiments', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          targetKind: 'model_route',
          baselineRef: baselineRef.trim(),
          candidateRef: candidateRef.trim(),
          trafficPct,
        }),
      });
      setName('');
      pushToast({ level: 'success', message: '金丝雀实验已创建并开始分流采样' });
      await load();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建失败' });
    }
  };

  const handleAction = async (id: string, action: 'promote' | 'rollback') => {
    try {
      await apiFetch(`/api/canary/experiments/${id}/${action}`, { method: 'POST', body: JSON.stringify({}) });
      pushToast({ level: 'success', message: action === 'promote' ? '策略已批准晋升' : '实验已回滚至基线' });
      await load();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '操作失败' });
    }
  };

  return (
    <div data-testid="canary-experiments-tab" className="space-y-4">
      <div className="rounded-lg border border-slate-700/60 bg-slate-900/60 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="实验名称（如 Gemini 降本金丝雀）"
            className="input h-8 flex-1 min-w-[160px] text-xs"
          />
          <input
            value={baselineRef}
            onChange={(e) => setBaselineRef(e.target.value)}
            placeholder="Baseline"
            className="input h-8 w-36 text-xs font-mono"
          />
          <input
            value={candidateRef}
            onChange={(e) => setCandidateRef(e.target.value)}
            placeholder="Candidate"
            className="input h-8 w-36 text-xs font-mono"
          />
          <input
            type="number"
            min={5}
            max={50}
            value={trafficPct}
            onChange={(e) => setTrafficPct(Number(e.target.value || 10))}
            className="input h-8 w-20 text-xs font-mono"
            title="灰度流量百分比"
          />
          <button type="button" onClick={handleCreate} className="btn btn-primary btn-sm h-8">
            <Plus className="h-3.5 w-3.5" /> 新建金丝雀
          </button>
          <button type="button" onClick={() => void load()} className="btn btn-secondary btn-sm h-8" disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-700 p-6 text-center text-xs text-slate-400">
          暂无金丝雀路由实验。创建一个灰度实验即可自动追踪 pass@1 与单次 USD 降幅。
        </div>
      ) : (
        <div className="space-y-2.5">
          {rows.map((r) => (
            <div key={r.experiment.id} className="rounded-lg border border-slate-700/60 bg-slate-900/50 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <GitBranch className="h-4 w-4 text-indigo-400" />
                  <span className="text-xs font-semibold text-slate-100">{r.experiment.name}</span>
                  <span className="chip font-mono text-[10px]">{r.experiment.status}</span>
                  <span className="text-[11px] text-slate-400 font-mono">
                    {r.experiment.baselineRef} → {r.experiment.candidateRef} ({r.experiment.trafficPct}%)
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleAction(r.experiment.id, 'promote')}
                    className="btn btn-secondary btn-sm h-7 text-emerald-300"
                  >
                    <CheckCircle2 className="h-3 w-3" /> 晋升
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleAction(r.experiment.id, 'rollback')}
                    className="btn btn-secondary btn-sm h-7 text-amber-300"
                  >
                    <RotateCcw className="h-3 w-3" /> 回滚
                  </button>
                </div>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 text-[11px] text-slate-300 sm:grid-cols-4">
                <div>Baseline 样本: <span className="font-mono">{r.baseline.samples}</span></div>
                <div>Candidate 样本: <span className="font-mono">{r.candidate.samples}</span></div>
                <div>pass@1 差值: <span className="font-mono">{r.passDropPct ?? '—'}%</span></div>
                <div>USD 降幅: <span className="font-mono">{r.usdSavingPct ?? '—'}%</span></div>
              </div>
              <p className="mt-1.5 text-[11px] text-slate-400">{r.reason}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

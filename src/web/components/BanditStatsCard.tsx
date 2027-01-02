import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

interface BanditStatRow {
  armId: string;
  taskClass: string;
  pulls: number;
  expectedWinRate: number;
  avgCostUsd: number;
  avgLatencyMs: number;
}

export const BanditStatsCard: React.FC = () => {
  const [stats, setStats] = useState<BanditStatRow[]>([]);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ stats: BanditStatRow[] }>('/api/model-pool/bandit/stats');
      setStats(res.stats || []);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const resetAll = async () => {
    await apiFetch('/api/model-pool/bandit/reset', { method: 'POST', body: '{}' });
    await load();
  };

  return (
    <div className="rounded-xl border border-white/10 bg-zinc-900/60 p-3 text-xs text-zinc-200">
      <div className="mb-2 flex items-center justify-between">
        <div>
          <h4 className="font-semibold text-zinc-100">Bandit 质量 × 成本自适应路由</h4>
          <p className="text-[11px] text-zinc-400">Thompson Sampling 在线 Beta 后验分布（含成本惩罚与 10% 探索保底）</p>
        </div>
        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={() => void load()}
            className="rounded border border-white/10 px-2 py-1 text-[11px] hover:bg-white/10"
          >
            刷新
          </button>
          <button
            type="button"
            onClick={() => void resetAll()}
            className="rounded border border-rose-500/30 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/15"
          >
            重置后验
          </button>
        </div>
      </div>

      {loading && stats.length === 0 ? (
        <div className="py-4 text-center text-zinc-500">加载中...</div>
      ) : stats.length === 0 ? (
        <div className="py-4 text-center text-zinc-500">尚无在线路由反馈样本</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[11px]">
            <thead className="border-b border-white/10 text-zinc-400">
              <tr>
                <th className="py-1 pr-2">模型节点</th>
                <th className="py-1 pr-2">任务类</th>
                <th className="py-1 pr-2">样本数</th>
                <th className="py-1 pr-2">预期胜率</th>
                <th className="py-1 pr-2">均值成本</th>
                <th className="py-1">延迟</th>
              </tr>
            </thead>
            <tbody>
              {stats.map((s) => (
                <tr key={`${s.armId}:${s.taskClass}`} className="border-b border-white/5">
                  <td className="py-1 pr-2 font-mono text-emerald-300">{s.armId}</td>
                  <td className="py-1 pr-2 text-zinc-400">{s.taskClass}</td>
                  <td className="py-1 pr-2">{s.pulls}</td>
                  <td className="py-1 pr-2 font-semibold">{(s.expectedWinRate * 100).toFixed(1)}%</td>
                  <td className="py-1 pr-2">${s.avgCostUsd.toFixed(4)}</td>
                  <td className="py-1">{s.avgLatencyMs}ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

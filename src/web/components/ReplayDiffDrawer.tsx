import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

interface ReplaySnapshotItem {
  id: string;
  turnIndex: number;
  agentId: string;
  modelId: string;
  verifyOk: boolean | null;
  estimatedUsd: number;
  durationMs: number;
  parentSnapshotId: string | null;
  createdAt: string;
}

interface ReplayDiffLine {
  type: 'same' | 'added' | 'removed';
  text: string;
}

interface ReplayDiffResult {
  addedLines: number;
  removedLines: number;
  latencyDeltaMs: number;
  costDeltaUsd: number;
  outputDiff: ReplayDiffLine[];
}

export const ReplayDiffDrawer: React.FC<{ sessionId: string; onClose: () => void }> = ({
  sessionId,
  onClose,
}) => {
  const [snapshots, setSnapshots] = useState<ReplaySnapshotItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [overrideModel, setOverrideModel] = useState<string>('');
  const [diff, setDiff] = useState<ReplayDiffResult | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const res = await apiFetch<{ snapshots: ReplaySnapshotItem[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/replay/snapshots`
    );
    setSnapshots(res.snapshots || []);
    if (!selectedId && res.snapshots?.[0]) setSelectedId(res.snapshots[0].id);
  };

  useEffect(() => {
    void load();
  }, [sessionId]);

  const runReplay = async () => {
    if (!selectedId) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ diff: ReplayDiffResult }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/replay/run`,
        {
          method: 'POST',
          body: JSON.stringify({
            snapshotId: selectedId,
            mode: 'offline_mock',
            overrideModel: overrideModel.trim() || undefined,
          }),
        }
      );
      setDiff(res.diff);
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-2xl flex-col border-l border-white/10 bg-zinc-950 p-4 text-zinc-100 shadow-2xl">
        <div className="mb-3 flex items-center justify-between border-b border-white/10 pb-2">
          <div>
            <h3 className="text-sm font-semibold">确定性回合回放与分叉 Diff</h3>
            <p className="text-xs text-zinc-400">零副作用离线回放冻结上下文与工具桩</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-white/10 px-2 py-1 text-xs hover:bg-white/10"
          >
            关闭
          </button>
        </div>

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <select
            value={selectedId}
            onChange={(e) => setSelectedId(e.target.value)}
            className="flex-1 rounded-md border border-white/10 bg-zinc-900 px-2 py-1.5 text-xs"
          >
            {snapshots.length === 0 && <option value="">暂无快照</option>}
            {snapshots.map((s) => (
              <option key={s.id} value={s.id}>
                Turn #{s.turnIndex} · {s.agentId}/{s.modelId} · {s.parentSnapshotId ? '重放' : '原稿'}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={overrideModel}
            onChange={(e) => setOverrideModel(e.target.value)}
            placeholder="可选替换模型 ID"
            className="w-40 rounded-md border border-white/10 bg-zinc-900 px-2 py-1.5 text-xs"
          />
          <button
            type="button"
            disabled={!selectedId || busy}
            onClick={runReplay}
            className="rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {busy ? '回放中...' : '离线回放'}
          </button>
        </div>

        {diff && (
          <div className="flex-1 overflow-auto rounded-lg border border-white/10 bg-zinc-900/80 p-3 font-mono text-xs">
            <div className="mb-2 flex gap-3 text-[11px] text-zinc-400">
              <span>+{diff.addedLines} / -{diff.removedLines} 行</span>
              <span>耗时差 {diff.latencyDeltaMs}ms</span>
              <span>成本差 ${diff.costDeltaUsd}</span>
            </div>
            {diff.outputDiff.map((line, idx) => (
              <div
                key={idx}
                className={
                  line.type === 'added'
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : line.type === 'removed'
                      ? 'bg-rose-500/15 text-rose-300'
                      : 'text-zinc-300'
                }
              >
                {line.type === 'added' ? '+ ' : line.type === 'removed' ? '- ' : '  '}
                {line.text}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

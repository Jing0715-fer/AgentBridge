import { useMemo } from 'react';
import { CheckCircle2, GitBranch, GitMerge, RefreshCw, Trash2, XCircle } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { DiffViewer } from '@web/components/DiffViewer';
import { useAppStore } from '@web/store/useAppStore';

export interface MobileDeliveryQueueEntry {
  sessionId: string;
  title: string;
  goal: string;
  status: string;
  currentRound: number;
  maxRounds: number;
  riskTier?: 'low' | 'medium' | 'high';
  riskReasons?: string[];
  worktree: {
    baseRepoDir: string;
    worktreePath: string;
    branchName: string;
    baseCommit: string;
    status: string;
  };
  latestVerification: { ok: boolean; command: string; exitCode: number; durationMs: number; at: string } | null;
  diff: {
    aheadCount: number;
    dirtyCount: number;
    files: Array<{ status: string; path: string }>;
    stat: string;
    hasConflicts: boolean;
    conflicts: string[];
    diffText: string;
  } | null;
}

export function MobileDeliveriesTab({
  queue,
  loadingQueue,
  onReload,
}: {
  queue: MobileDeliveryQueueEntry[];
  loadingQueue: boolean;
  onReload: () => Promise<void>;
}) {
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const eligibleLowRisk = useMemo(
    () => queue.filter((item) => item.riskTier === 'low' && item.latestVerification?.ok && !item.diff?.hasConflicts),
    [queue]
  );

  const doMergeWorktree = (item: MobileDeliveryQueueEntry) => {
    askConfirm({
      title: '批准合并到主分支',
      description: `将隔离分支 ${item.worktree.branchName} 以 Squash 方式合并回：\n${item.worktree.baseRepoDir}\n并在合并后自动清理临时 Worktree。`,
      confirmLabel: '确认合并',
      onConfirm: async () => {
        const res = await apiFetch<{ commitHash: string }>(`/api/sessions/${item.sessionId}/worktree/merge`, {
          method: 'POST',
          body: JSON.stringify({ strategy: 'squash', cleanup: true, confirmed: true }),
        });
        pushToast({ level: 'success', message: `已合并回主分支 @ ${res.commitHash.slice(0, 8)}` });
        await onReload();
      },
    });
  };

  const doBatchMergeLowRisk = () => {
    if (eligibleLowRisk.length === 0) return;
    askConfirm({
      title: `批量合并 ${eligibleLowRisk.length} 个低风险绿灯分支`,
      description: ['仅合并风险等级为 LOW、验证 PASS 且无冲突的分支：', ...eligibleLowRisk.map((i) => `• ${i.worktree.branchName}`)].join('\n'),
      confirmLabel: '确认批量合并',
      onConfirm: async () => {
        const res = await apiFetch<{ merged: Array<{ branchName: string }>; skipped: Array<{ reason: string }> }>(
          '/api/control-plane/delivery-queue/batch-merge',
          { method: 'POST', body: JSON.stringify({ confirmed: true, sessionIds: eligibleLowRisk.map((i) => i.sessionId) }) }
        );
        pushToast({
          level: 'success',
          message: `已批量合并 ${res.merged.length} 个低风险分支${res.skipped.length ? `（跳过 ${res.skipped.length} 个）` : ''}`,
        });
        await onReload();
      },
    });
  };

  const doDiscardWorktree = (item: MobileDeliveryQueueEntry) => {
    askConfirm({
      title: '一键丢弃 Worktree',
      description: `确认销毁隔离分支 ${item.worktree.branchName} 与工作树？未合并代码将永久清除。`,
      confirmLabel: '确认丢弃',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/sessions/${item.sessionId}/worktree?deleteBranch=true&status=abandoned`, { method: 'DELETE' });
        pushToast({ level: 'info', message: `已丢弃隔离分支 ${item.worktree.branchName}` });
        await onReload();
      },
    });
  };

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between gap-2 px-0.5 flex-wrap">
        <span className="section-label">隔离 Worktree 交付审批队列</span>
        <div className="flex items-center gap-1.5 flex-wrap">
          {eligibleLowRisk.length > 0 && (
            <button type="button" data-testid="mobile-delivery-batch-low" onClick={doBatchMergeLowRisk} className="btn btn-primary btn-sm">
              <GitMerge className="w-3.5 h-3.5" /> 批量合并低风险 ({eligibleLowRisk.length})
            </button>
          )}
          <button type="button" data-testid="mobile-deliveries-refresh" onClick={() => void onReload()} disabled={loadingQueue} className="btn btn-secondary btn-sm">
            <RefreshCw className={`w-3.5 h-3.5 ${loadingQueue ? 'animate-spin' : ''}`} /> 刷新
          </button>
        </div>
      </div>
      {queue.length === 0 ? (
        <div data-testid="mobile-deliveries-empty" className="py-12 text-center text-xs text-fg-muted">暂无待审批的隔离 Worktree 分支</div>
      ) : (
        queue.map((item) => (
          <div key={item.sessionId} data-testid="mobile-delivery-card" className="card p-4 space-y-3">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-fg break-words">{item.title}</div>
              <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                <span className="chip tone-accent font-mono max-w-full truncate"><GitBranch className="w-3 h-3 shrink-0" /> {item.worktree.branchName}</span>
                {item.latestVerification ? (
                  <span className={`chip font-mono ${item.latestVerification.ok ? 'tone-success' : 'tone-danger'}`}>
                    {item.latestVerification.ok ? <CheckCircle2 className="w-3 h-3" /> : <XCircle className="w-3 h-3" />}
                    {item.latestVerification.ok ? '验证 PASS' : `FAIL (${item.latestVerification.exitCode})`}
                  </span>
                ) : <span className="chip tone-neutral">尚未运行验证</span>}
                {item.riskTier && (
                  <span data-testid="mobile-delivery-risk" data-risk-tier={item.riskTier} className={`chip ${item.riskTier === 'high' ? 'tone-danger' : item.riskTier === 'low' ? 'tone-success' : 'tone-warning'}`}>
                    风险: {item.riskTier.toUpperCase()}
                  </span>
                )}
                {item.diff && <span className={`chip ${item.diff.hasConflicts ? 'tone-danger' : 'tone-success'}`}>{item.diff.hasConflicts ? '存在合并冲突' : '冲突预检通过'}</span>}
              </div>
            </div>
            {item.diff?.stat && <pre className="rounded-lg border border-line bg-canvas p-2.5 font-mono text-2xs text-fg-2 overflow-x-auto">{item.diff.stat}</pre>}
            {item.diff?.diffText && (
              <DiffViewer
                diff={{
                  isNewFile: false,
                  added: (item.diff.diffText.match(/^\+[^+]/gm) || []).length,
                  removed: (item.diff.diffText.match(/^-[^-]/gm) || []).length,
                  hunks: (item.diff.diffText.match(/^@@/gm) || []).length,
                  truncated: false,
                  diffText: item.diff.diffText,
                }}
                compact
              />
            )}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
              <button type="button" data-testid="mobile-delivery-merge" disabled={Boolean(item.diff?.hasConflicts)} onClick={() => doMergeWorktree(item)} className="btn btn-primary h-10">
                <GitMerge className="w-4 h-4" /> 批准合并主分支
              </button>
              <button type="button" data-testid="mobile-delivery-keep" onClick={() => pushToast({ level: 'info', message: `已保留分支 ${item.worktree.branchName}，可在桌面端继续审阅` })} className="btn btn-secondary h-10">
                保留分支待桌面处理
              </button>
              <button type="button" data-testid="mobile-delivery-discard" onClick={() => doDiscardWorktree(item)} className="btn btn-danger h-10">
                <Trash2 className="w-4 h-4" /> 丢弃 Worktree
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}

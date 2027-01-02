import { useState } from 'react';
import { GitBranch, GitMerge, Trash2 } from 'lucide-react';
import type { Session } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { DiffViewer } from '../DiffViewer';

export interface WorktreeDiff {
  sessionId: string;
  baseRepoDir: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  aheadCount: number;
  dirtyCount: number;
  stat: string;
  diffText: string;
  files: Array<{ status: string; path: string }>;
  hasConflicts: boolean;
  conflicts: string[];
  conflictCheckMode: string;
}

export function WorktreeMergeTab({
  session,
  wtDiff,
  commitMessage,
  submitting,
  setSubmitting,
  onReload,
  onClose,
}: {
  session: Session;
  wtDiff: WorktreeDiff | null;
  commitMessage: string;
  submitting: boolean;
  setSubmitting: (v: boolean) => void;
  onReload: () => Promise<void>;
  onClose: () => void;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const [mergeStrategy, setMergeStrategy] = useState<'squash' | 'cherry_pick' | 'ff_only'>('squash');
  const [cleanupAfterMerge, setCleanupAfterMerge] = useState(true);

  const handleProvision = async () => {
    setSubmitting(true);
    try {
      await apiFetch(`/api/sessions/${session.id}/worktree/provision`, { method: 'POST', body: JSON.stringify({}) });
      pushToast({ level: 'success', message: '已派生会话专属 Git Worktree 沙盒' });
      await onReload();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Worktree 派生失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleMerge = () => {
    askConfirm({
      title: '确认合并 Worktree 到主仓库',
      description: `将隔离分支 ${session.worktree?.branchName} 以 ${mergeStrategy} 方式合并至主仓库：\n${session.worktree?.baseRepoDir}`,
      confirmLabel: '确认合并',
      onConfirm: async () => {
        setSubmitting(true);
        try {
          const res = await apiFetch<{ commitHash: string }>(`/api/sessions/${session.id}/worktree/merge`, {
            method: 'POST',
            body: JSON.stringify({
              strategy: mergeStrategy,
              commitMessage: commitMessage || undefined,
              cleanup: cleanupAfterMerge,
              confirmed: true,
            }),
          });
          pushToast({ level: 'success', message: `已合并回主仓库 @ ${res.commitHash.slice(0, 8)}` });
          onClose();
        } finally {
          setSubmitting(false);
        }
      },
    });
  };

  const handleRemove = () => {
    askConfirm({
      title: '清理隔离 Worktree',
      description: `确认移除隔离工作树 ${session.worktree?.worktreePath} 并删除临时分支 ${session.worktree?.branchName}？未合并改动将会丢失。`,
      confirmLabel: '确认清理',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/sessions/${session.id}/worktree?deleteBranch=true&status=abandoned`, { method: 'DELETE' });
        pushToast({ level: 'info', message: '已清理 Worktree 沙盒与临时分支' });
        await onReload();
      },
    });
  };

  if (!session.worktree) {
    return (
      <div className="card p-6 text-center space-y-3">
        <GitBranch className="w-8 h-8 text-accent-text mx-auto" />
        <div className="text-sm font-semibold text-fg">当前会话运行在共享工作区</div>
        <p className="text-xs text-fg-muted max-w-md mx-auto leading-relaxed">
          派生独立 Git Worktree 后，Agent 所有落盘写入与单测验证都在 <code className="font-mono">.agentbridge-worktrees/</code> 隔离分支中执行，零污染主工作树，支持无污染冲突预检与一键 Squash / Cherry-pick 合并。
        </p>
        <button type="button" disabled={submitting} onClick={() => void handleProvision()} className="btn btn-primary">
          <GitBranch className="w-4 h-4" /> 一键派生隔离 Worktree 沙盒
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="card p-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GitBranch className="w-4 h-4 text-accent-text" />
            <span className="font-mono text-xs font-semibold text-fg">{session.worktree.branchName}</span>
            <span className={`chip ${session.worktree.status === 'active' ? 'tone-success' : 'tone-neutral'}`}>{session.worktree.status}</span>
          </div>
          {wtDiff && (
            <span className={`chip ${wtDiff.hasConflicts ? 'tone-danger' : 'tone-success'}`}>
              {wtDiff.hasConflicts ? `检测到 ${wtDiff.conflicts.length} 处冲突` : '冲突预检通过 (无冲突)'}
            </span>
          )}
        </div>
        <div className="text-2xs font-mono text-fg-muted break-all">
          Worktree: {session.worktree.worktreePath} · 基线: {session.worktree.baseCommit.slice(0, 8)}
          {wtDiff ? ` · 领先 ${wtDiff.aheadCount} 提交 / 未提交 ${wtDiff.dirtyCount} 文件` : ''}
        </div>
      </div>

      {wtDiff?.hasConflicts && (
        <div className="rounded-xl border border-danger/35 bg-danger/10 p-3 text-xs text-danger space-y-1">
          <div className="font-semibold">合并冲突预检详情 (git merge-tree)</div>
          {wtDiff.conflicts.map((c, i) => <div key={i} className="font-mono text-2xs">{c}</div>)}
        </div>
      )}

      {wtDiff?.diffText ? (
        <DiffViewer
          diff={{
            isNewFile: false,
            added: (wtDiff.diffText.match(/^\+[^+]/gm) || []).length,
            removed: (wtDiff.diffText.match(/^-[^-]/gm) || []).length,
            hunks: (wtDiff.diffText.match(/^@@/gm) || []).length,
            truncated: false,
            diffText: wtDiff.diffText,
          }}
        />
      ) : (
        <div className="rounded-xl border border-line bg-elevated/40 p-4 text-center text-xs text-fg-muted">
          当前 Worktree 暂无相对基线的文本 Diff
        </div>
      )}

      {session.worktree.status === 'active' && (
        <div className="card p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 flex-wrap">
            <label className="flex items-center gap-1.5 text-xs text-fg-2">
              <span>合并策略</span>
              <select value={mergeStrategy} onChange={(e) => setMergeStrategy(e.target.value as typeof mergeStrategy)} className="select h-7 text-xs">
                <option value="squash">Squash 单提交合并</option>
                <option value="cherry_pick">Cherry-pick 逐提交</option>
                <option value="ff_only">Fast-forward Only</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
              <input type="checkbox" checked={cleanupAfterMerge} onChange={(e) => setCleanupAfterMerge(e.target.checked)} className="rounded accent-[var(--accent)]" />
              <span>合并后自动清理 Worktree</span>
            </label>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={handleRemove} disabled={submitting} className="btn btn-danger btn-sm">
              <Trash2 className="w-3.5 h-3.5" /> 丢弃清理
            </button>
            <button type="button" onClick={handleMerge} disabled={submitting || Boolean(wtDiff?.hasConflicts)} className="btn btn-primary btn-sm">
              <GitMerge className="w-3.5 h-3.5" /> 合并回主分支
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

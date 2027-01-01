import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequestDraft,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { Session } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { DiffViewer } from '../DiffViewer';

interface DeliveryPreview {
  sessionId: string;
  repoDir: string;
  branchName: string;
  isWorktree: boolean;
  verified: boolean;
  latestVerification: {
    id: string;
    command: string;
    exitCode: number;
    ok: boolean;
    durationMs: number;
    at: string;
  } | null;
  changedFiles: Array<{ status: string; path: string }>;
  diffStat: string;
  suggestedCommitMessage: string;
  suggestedPrTitle: string;
  suggestedPrBody: string;
  adrPath: string | null;
}

interface WorktreeDiff {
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

export function DeliveryModal({
  open,
  initialTab = 'deliver',
  session,
  onClose,
}: {
  open: boolean;
  initialTab?: 'deliver' | 'worktree';
  session: Session | null;
  onClose: () => void;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const askConfirm = useAppStore((s) => s.askConfirm);

  const [tab, setTab] = useState<'deliver' | 'worktree'>(initialTab);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<DeliveryPreview | null>(null);
  const [wtDiff, setWtDiff] = useState<WorktreeDiff | null>(null);
  const [blastGuard, setBlastGuard] = useState<{
    ok: boolean;
    requiresApproval: boolean;
    violations: Array<{ code: string; severity: string; message: string }>;
  } | null>(null);
  const [attestation, setAttestation] = useState<{ sha256: string; payload: Record<string, unknown> } | null>(null);

  const [commitMessage, setCommitMessage] = useState('');
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [allowUnverified, setAllowUnverified] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [mergeStrategy, setMergeStrategy] = useState<'squash' | 'cherry_pick' | 'ff_only'>('squash');
  const [cleanupAfterMerge, setCleanupAfterMerge] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const loadData = useCallback(async () => {
    if (!session) return;
    setLoading(true);
    setError('');
    try {
      if (tab === 'deliver') {
        const res = await apiFetch<DeliveryPreview>(`/api/sessions/${session.id}/deliver/preview`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        setPreview(res);
        setCommitMessage(res.suggestedCommitMessage);
        setSelectedFiles(res.changedFiles.map((f) => f.path));
        setPrTitle(res.suggestedPrTitle);
        setPrBody(res.suggestedPrBody);
        setAllowUnverified(false);
        try {
          const br = await apiFetch<{
            ok: boolean;
            requiresApproval: boolean;
            violations: Array<{ code: string; severity: string; message: string }>;
          }>(`/api/sessions/${session.id}/blast-radius-check`, {
            method: 'POST',
            body: JSON.stringify({ changedFiles: res.changedFiles.map((f) => f.path) }),
          });
          setBlastGuard(br);
        } catch {
          setBlastGuard(null);
        }
        try {
          const att = await apiFetch<{ sha256: string; payload: Record<string, unknown> }>(
            `/api/sessions/${session.id}/attestation`
          );
          setAttestation(att);
        } catch {
          setAttestation(null);
        }
      } else if (session.worktree) {
        const diff = await apiFetch<WorktreeDiff>(`/api/sessions/${session.id}/worktree/diff`);
        setWtDiff(diff);
      } else {
        setWtDiff(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载交付预览失败');
    } finally {
      setLoading(false);
    }
  }, [session, tab]);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (open && session) void loadData();
  }, [open, session?.id, tab, loadData]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, submitting, onClose]);

  if (!open || !session) return null;

  const toggleFile = (p: string) => {
    setSelectedFiles((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  };

  const handleCommit = async () => {
    setSubmitting(true);
    try {
      const res = await apiFetch<{ commitHash: string; branchName: string }>(`/api/sessions/${session.id}/deliver/commit`, {
        method: 'POST',
        body: JSON.stringify({
          message: commitMessage,
          files: selectedFiles,
          allowUnverified,
        }),
      });
      pushToast({
        level: 'success',
        message: `提交成功：${res.branchName} @ ${res.commitHash.slice(0, 8)}`,
      });
      await loadData();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Git 提交失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePrDraft = () => {
    askConfirm({
      title: '推送分支并创建 Draft PR',
      description: `即将执行 git push -u origin ${preview?.branchName || ''} 并通过本机 gh CLI 创建草稿 PR：\n${prTitle}`,
      confirmLabel: '确认推送并创建 PR',
      onConfirm: async () => {
        setSubmitting(true);
        try {
          const res = await apiFetch<{ prUrl: string }>(`/api/sessions/${session.id}/deliver/pr-draft`, {
            method: 'POST',
            body: JSON.stringify({
              title: prTitle,
              body: prBody,
              allowUnverified,
              confirmed: true,
            }),
          });
          pushToast({ level: 'success', message: `Draft PR 已创建：${res.prUrl}` });
        } finally {
          setSubmitting(false);
        }
      },
    });
  };

  const handleProvisionWorktree = async () => {
    setSubmitting(true);
    try {
      await apiFetch(`/api/sessions/${session.id}/worktree/provision`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      pushToast({ level: 'success', message: '已派生会话专属 Git Worktree 沙盒' });
      await loadData();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Worktree 派生失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleMergeWorktree = () => {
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

  const handleRemoveWorktree = () => {
    askConfirm({
      title: '清理隔离 Worktree',
      description: `确认移除隔离工作树 ${session.worktree?.worktreePath} 并删除临时分支 ${session.worktree?.branchName}？未合并改动将会丢失。`,
      confirmLabel: '确认清理',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/sessions/${session.id}/worktree?deleteBranch=true&status=abandoned`, {
          method: 'DELETE',
        });
        pushToast({ level: 'info', message: '已清理 Worktree 沙盒与临时分支' });
        await loadData();
      },
    });
  };

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="绿灯交付与 Worktree 沙盒"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="panel w-full max-w-3xl max-h-[88vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-line shrink-0">
          <div className="flex items-center gap-2">
            <GitCommitHorizontal className="w-4 h-4 text-accent-text" />
            <h2 className="text-sm font-semibold tracking-tight text-fg">绿灯交付与 Git Worktree 沙盒</h2>
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => void loadData()} disabled={loading} className="btn btn-ghost btn-icon-sm" title="刷新">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button type="button" onClick={onClose} aria-label="关闭" className="btn btn-ghost btn-icon-sm">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="px-5 py-2.5 border-b border-line shrink-0">
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-elevated p-1" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'deliver'}
              onClick={() => setTab('deliver')}
              className={`flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium transition-all cursor-pointer ${
                tab === 'deliver' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
              }`}
            >
              <GitCommitHorizontal className="w-3.5 h-3.5" />
              <span>Verify → Commit / Draft PR</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'worktree'}
              onClick={() => setTab('worktree')}
              className={`flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium transition-all cursor-pointer ${
                tab === 'worktree' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
              }`}
            >
              <GitBranch className="w-3.5 h-3.5" />
              <span>Worktree 隔离沙盒</span>
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-ui">
          {loading ? (
            <div className="py-12 text-center text-xs text-fg-muted">正在检测 Git 工作树与验证证据...</div>
          ) : error ? (
            <div className="rounded-xl border border-danger/30 bg-danger/10 p-4 text-xs text-danger">{error}</div>
          ) : tab === 'deliver' && preview ? (
            <>
              {blastGuard && (
                <div
                  className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-start justify-between gap-2 ${
                    blastGuard.ok && !blastGuard.requiresApproval
                      ? 'border-success/30 bg-success/10 text-success'
                      : blastGuard.ok
                        ? 'border-warning/30 bg-warning/10 text-warning'
                        : 'border-danger/30 bg-danger/10 text-danger'
                  }`}
                >
                  <div className="space-y-0.5">
                    <div className="font-medium">
                      Blast-Radius 护栏：
                      {blastGuard.ok && !blastGuard.requiresApproval
                        ? 'PASS（无敏感文件或越界改动）'
                        : blastGuard.ok
                          ? '需人工确认（涉及锁文件/敏感路径）'
                          : 'BLOCKED（检测到高危违规或疑似弱化测试）'}
                    </div>
                    {blastGuard.violations.length > 0 && (
                      <div className="text-2xs opacity-90">
                        {blastGuard.violations.map((v) => v.message).join(' · ')}
                      </div>
                    )}
                  </div>
                </div>
              )}
              {attestation && (
                <div className="rounded-xl border border-line bg-elevated/60 px-3.5 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-medium text-fg">SHA-256 交付证明</span>
                    <code className="font-mono text-2xs text-accent-text truncate">
                      {attestation.sha256.slice(0, 16)}…
                    </code>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        const blob = new Blob([JSON.stringify(attestation, null, 2)], { type: 'application/json' });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = `attestation-${session.id}.json`;
                        a.click();
                        URL.revokeObjectURL(url);
                        pushToast({ level: 'success', message: '已导出 SHA-256 交付证明 JSON' });
                      }}
                      className="btn btn-secondary btn-xs"
                    >
                      导出 JSON
                    </button>
                    <a
                      href={`/api/sessions/${session.id}/attestation.md`}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-ghost btn-xs"
                    >
                      PR 摘要 (MD)
                    </a>
                  </div>
                </div>
              )}
              <div className="card p-3.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {preview.verified ? (
                    <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-warning shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-fg">
                      {preview.verified ? '验证门禁已通过 (PASS)' : '尚未通过最新验证门禁'}
                    </div>
                    <div className="text-2xs font-mono text-fg-muted truncate">
                      分支: {preview.branchName} · 仓库: {preview.repoDir}
                    </div>
                  </div>
                </div>
                {preview.latestVerification && (
                  <span className={`chip font-mono tabular-nums ${preview.verified ? 'tone-success' : 'tone-danger'}`}>
                    {preview.latestVerification.command} ({preview.latestVerification.durationMs}ms)
                  </span>
                )}
              </div>

              {!preview.verified && (
                <label className="flex items-center gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allowUnverified}
                    onChange={(e) => setAllowUnverified(e.target.checked)}
                    className="rounded accent-[var(--warning)]"
                  />
                  <span>人工显式允许未验绿提交（将写入安全审计告警记录）</span>
                </label>
              )}

              <div className="space-y-2">
                <div className="section-label">勾选参与提交的文件 ({selectedFiles.length}/{preview.changedFiles.length})</div>
                {preview.changedFiles.length === 0 ? (
                  <div className="rounded-lg border border-line bg-elevated/50 px-3 py-2.5 text-xs text-fg-muted">
                    当前工作树无未提交改动
                  </div>
                ) : (
                  <div className="max-h-36 overflow-y-auto rounded-lg border border-line bg-canvas divide-y divide-line">
                    {preview.changedFiles.map((f) => (
                      <label
                        key={f.path}
                        className="flex items-center gap-2.5 px-3 py-1.5 text-xs hover:bg-hover/50 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={selectedFiles.includes(f.path)}
                          onChange={() => toggleFile(f.path)}
                          className="rounded accent-[var(--accent)]"
                        />
                        <span className="chip tone-neutral font-mono w-7 justify-center">{f.status}</span>
                        <span className="font-mono text-fg-2 truncate">{f.path}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <label className="block space-y-1.5">
                <span className="section-label">Conventional Commit 提交信息</span>
                <textarea
                  rows={5}
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  className="textarea font-mono text-xs"
                />
              </label>

              <details className="card p-3.5">
                <summary className="text-xs font-semibold text-fg cursor-pointer select-none">
                  预览 Draft PR 标题与 Markdown 正文
                </summary>
                <div className="mt-3 space-y-2.5">
                  <input value={prTitle} onChange={(e) => setPrTitle(e.target.value)} className="input font-mono text-xs" />
                  <textarea rows={6} value={prBody} onChange={(e) => setPrBody(e.target.value)} className="textarea font-mono text-xs" />
                </div>
              </details>
            </>
          ) : tab === 'worktree' ? (
            !session.worktree ? (
              <div className="card p-6 text-center space-y-3">
                <GitBranch className="w-8 h-8 text-accent-text mx-auto" />
                <div className="text-sm font-semibold text-fg">当前会话运行在共享工作区</div>
                <p className="text-xs text-fg-muted max-w-md mx-auto leading-relaxed">
                  派生独立 Git Worktree 后，Agent 所有落盘写入与单测验证都在 <code className="font-mono">.agentbridge-worktrees/</code> 隔离分支中执行，零污染主工作树，支持无污染冲突预检与一键 Squash / Cherry-pick 合并。
                </p>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleProvisionWorktree()}
                  className="btn btn-primary"
                >
                  <GitBranch className="w-4 h-4" /> 一键派生隔离 Worktree 沙盒
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="card p-3.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <GitBranch className="w-4 h-4 text-accent-text" />
                      <span className="font-mono text-xs font-semibold text-fg">{session.worktree.branchName}</span>
                      <span className={`chip ${session.worktree.status === 'active' ? 'tone-success' : 'tone-neutral'}`}>
                        {session.worktree.status}
                      </span>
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
                    {wtDiff.conflicts.map((c, i) => (
                      <div key={i} className="font-mono text-2xs">{c}</div>
                    ))}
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
                        <select
                          value={mergeStrategy}
                          onChange={(e) => setMergeStrategy(e.target.value as typeof mergeStrategy)}
                          className="select h-7 text-xs"
                        >
                          <option value="squash">Squash 单提交合并</option>
                          <option value="cherry_pick">Cherry-pick 逐提交</option>
                          <option value="ff_only">Fast-forward Only</option>
                        </select>
                      </label>
                      <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={cleanupAfterMerge}
                          onChange={(e) => setCleanupAfterMerge(e.target.checked)}
                          className="rounded accent-[var(--accent)]"
                        />
                        <span>合并后自动清理 Worktree</span>
                      </label>
                    </div>
                    <div className="flex items-center gap-2">
                      <button type="button" onClick={handleRemoveWorktree} disabled={submitting} className="btn btn-danger btn-sm">
                        <Trash2 className="w-3.5 h-3.5" /> 丢弃清理
                      </button>
                      <button
                        type="button"
                        onClick={handleMergeWorktree}
                        disabled={submitting || Boolean(wtDiff?.hasConflicts)}
                        className="btn btn-primary btn-sm"
                      >
                        <GitMerge className="w-3.5 h-3.5" /> 合并回主分支
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          ) : null}
        </div>

        <div className="shrink-0 px-5 py-3 border-t border-line bg-elevated/40 flex items-center justify-between gap-2">
          <span className="text-2xs text-fg-faint">所有 Git 写入均注入 AGENTBRIDGE_INTERNAL=1 防递归标记</span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} disabled={submitting} className="btn btn-secondary">
              关闭
            </button>
            {tab === 'deliver' && preview && (
              <>
                <button
                  type="button"
                  disabled={submitting || (!preview.verified && !allowUnverified)}
                  onClick={handlePrDraft}
                  className="btn btn-secondary"
                >
                  <GitPullRequestDraft className="w-3.5 h-3.5" /> 推送并建 Draft PR
                </button>
                <button
                  type="button"
                  disabled={
                    submitting ||
                    selectedFiles.length === 0 ||
                    (!preview.verified && !allowUnverified)
                  }
                  onClick={() => void handleCommit()}
                  className="btn btn-primary"
                >
                  <GitCommitHorizontal className="w-3.5 h-3.5" /> {submitting ? '提交中...' : '执行 Git 提交'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

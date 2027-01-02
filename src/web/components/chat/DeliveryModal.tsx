import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, GitBranch, GitCommitHorizontal, GitPullRequestDraft, RefreshCw, X } from 'lucide-react';
import type { Session } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { WorktreeMergeTab, type WorktreeDiff } from './WorktreeMergeTab';

interface DeliveryPreview {
  sessionId: string;
  repoDir: string;
  branchName: string;
  verified: boolean;
  latestVerification: { command: string; durationMs: number } | null;
  changedFiles: Array<{ status: string; path: string }>;
  suggestedCommitMessage: string;
  suggestedPrTitle: string;
  suggestedPrBody: string;
}

export function DeliveryModal({
  open, initialTab = 'deliver', session, onClose,
}: {
  open: boolean; initialTab?: 'deliver' | 'worktree'; session: Session | null; onClose: () => void;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const askConfirm = useAppStore((s) => s.askConfirm);

  const [tab, setTab] = useState<'deliver' | 'worktree'>(initialTab);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<DeliveryPreview | null>(null);
  const [wtDiff, setWtDiff] = useState<WorktreeDiff | null>(null);
  const [blastGuard, setBlastGuard] = useState<{ ok: boolean; requiresApproval: boolean; violations: Array<{ message: string }> } | null>(null);
  const [attestation, setAttestation] = useState<{ sha256: string; payload: Record<string, unknown> } | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [allowUnverified, setAllowUnverified] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadData = useCallback(async () => {
    if (!session) return;
    setLoading(true); setError('');
    try {
      if (tab === 'deliver') {
        const res = await apiFetch<DeliveryPreview>(`/api/sessions/${session.id}/deliver/preview`, { method: 'POST', body: '{}' });
        setPreview(res); setCommitMessage(res.suggestedCommitMessage); setSelectedFiles(res.changedFiles.map((f) => f.path));
        setPrTitle(res.suggestedPrTitle); setPrBody(res.suggestedPrBody); setAllowUnverified(false);
        const [br, att] = await Promise.all([
          apiFetch<{ ok: boolean; requiresApproval: boolean; violations: Array<{ message: string }> }>(`/api/sessions/${session.id}/blast-radius-check`, { method: 'POST', body: JSON.stringify({ changedFiles: res.changedFiles.map((f) => f.path) }) }).catch(() => null),
          apiFetch<{ sha256: string; payload: Record<string, unknown> }>(`/api/sessions/${session.id}/attestation`).catch(() => null),
        ]);
        setBlastGuard(br); setAttestation(att);
      } else {
        setWtDiff(session.worktree ? await apiFetch<WorktreeDiff>(`/api/sessions/${session.id}/worktree/diff`) : null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载交付预览失败');
    } finally { setLoading(false); }
  }, [session, tab]);

  useEffect(() => { if (open) setTab(initialTab); }, [open, initialTab]);
  useEffect(() => { if (open && session) void loadData(); }, [open, session?.id, tab, loadData]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !submitting) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, submitting, onClose]);

  if (!open || !session) return null;
  const toggleFile = (p: string) => setSelectedFiles((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));

  const handleCommit = async () => {
    setSubmitting(true);
    try {
      const res = await apiFetch<{ commitHash: string; branchName: string }>(`/api/sessions/${session.id}/deliver/commit`, {
        method: 'POST', body: JSON.stringify({ message: commitMessage, files: selectedFiles, allowUnverified }),
      });
      pushToast({ level: 'success', message: `提交成功：${res.branchName} @ ${res.commitHash.slice(0, 8)}` });
      await loadData();
    } catch (err) { pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Git 提交失败' }); }
    finally { setSubmitting(false); }
  };

  const handlePrDraft = () => askConfirm({
    title: '推送分支并创建 Draft PR',
    description: `即将推送 ${preview?.branchName || ''} 并通过 gh CLI 创建 Draft PR：\n${prTitle}`,
    confirmLabel: '确认推送并建 PR',
    onConfirm: async () => {
      setSubmitting(true);
      try {
        const res = await apiFetch<{ prUrl: string }>(`/api/sessions/${session.id}/deliver/pr-draft`, {
          method: 'POST', body: JSON.stringify({ title: prTitle, body: prBody, allowUnverified, confirmed: true }),
        });
        pushToast({ level: 'success', message: `Draft PR 已创建：${res.prUrl}` });
      } finally { setSubmitting(false); }
    },
  });

  const exportAttestation = () => {
    if (!attestation) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(attestation, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `attestation-${session.id}.json`; a.click(); URL.revokeObjectURL(url);
    pushToast({ level: 'success', message: '已导出 SHA-256 交付证明 JSON' });
  };

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="绿灯交付与 Worktree 沙盒" onClick={(e) => { if (e.target === e.currentTarget && !submitting) onClose(); }}>
      <div className="panel w-full max-w-3xl max-h-[88vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-line shrink-0">
          <div className="flex items-center gap-2"><GitCommitHorizontal className="w-4 h-4 text-accent-text" /><h2 className="text-sm font-semibold text-fg">绿灯交付与 Git Worktree 沙盒</h2></div>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => void loadData()} disabled={loading} className="btn btn-ghost btn-icon-sm" title="刷新"><RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /></button>
            <button type="button" onClick={onClose} aria-label="关闭" className="btn btn-ghost btn-icon-sm"><X className="w-4 h-4" /></button>
          </div>
        </div>

        <div className="px-5 py-2.5 border-b border-line shrink-0">
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-elevated p-1" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'deliver'} onClick={() => setTab('deliver')} className={`flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium cursor-pointer ${tab === 'deliver' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'}`}><GitCommitHorizontal className="w-3.5 h-3.5" /> Verify → Commit / Draft PR</button>
            <button type="button" role="tab" aria-selected={tab === 'worktree'} onClick={() => setTab('worktree')} className={`flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium cursor-pointer ${tab === 'worktree' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'}`}><GitBranch className="w-3.5 h-3.5" /> Worktree 隔离沙盒</button>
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
                <div className={`rounded-xl border px-3.5 py-2 text-xs ${blastGuard.ok && !blastGuard.requiresApproval ? 'border-success/30 bg-success/10 text-success' : blastGuard.ok ? 'border-warning/30 bg-warning/10 text-warning' : 'border-danger/30 bg-danger/10 text-danger'}`}>
                  <div className="font-medium">Blast-Radius：{blastGuard.ok && !blastGuard.requiresApproval ? 'PASS' : blastGuard.ok ? '需人工确认（涉及敏感路径）' : 'BLOCKED（检测到高危违规）'}</div>
                  {blastGuard.violations.length > 0 && <div className="text-2xs opacity-90">{blastGuard.violations.map((v) => v.message).join(' · ')}</div>}
                </div>
              )}
              {attestation && (
                <div className="rounded-xl border border-line bg-elevated/60 px-3.5 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-fg">SHA-256 存证 <code className="font-mono text-2xs text-accent-text ml-1">{attestation.sha256.slice(0, 16)}…</code></span>
                  <div className="flex items-center gap-1.5">
                    <button type="button" onClick={exportAttestation} className="btn btn-secondary btn-xs">导出 JSON</button>
                    <a href={`/api/sessions/${session.id}/attestation.md`} target="_blank" rel="noreferrer" className="btn btn-ghost btn-xs">PR 摘要 (MD)</a>
                  </div>
                </div>
              )}
              <div className="card p-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {preview.verified ? <CheckCircle2 className="w-4 h-4 text-success shrink-0" /> : <AlertTriangle className="w-4 h-4 text-warning shrink-0" />}
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-fg">{preview.verified ? '验证门禁已通过 (PASS)' : '尚未通过最新验证门禁'}</div>
                    <div className="text-2xs font-mono text-fg-muted truncate">{preview.branchName} · {preview.repoDir}</div>
                  </div>
                </div>
                {preview.latestVerification && <span className={`chip font-mono tabular-nums ${preview.verified ? 'tone-success' : 'tone-danger'}`}>{preview.latestVerification.command} ({preview.latestVerification.durationMs}ms)</span>}
              </div>

              {!preview.verified && (
                <label className="flex items-center gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning cursor-pointer">
                  <input type="checkbox" checked={allowUnverified} onChange={(e) => setAllowUnverified(e.target.checked)} />
                  <span>人工显式允许未验绿提交（写入安全审计告警）</span>
                </label>
              )}

              <div className="space-y-1.5">
                <div className="section-label">参与提交的文件 ({selectedFiles.length}/{preview.changedFiles.length})</div>
                {preview.changedFiles.length === 0 ? (
                  <div className="rounded-lg border border-line bg-elevated/50 px-3 py-2 text-xs text-fg-muted">无未提交改动</div>
                ) : (
                  <div className="max-h-36 overflow-y-auto rounded-lg border border-line bg-canvas divide-y divide-line">
                    {preview.changedFiles.map((f) => (
                      <label key={f.path} className="flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-hover/50 cursor-pointer">
                        <input type="checkbox" checked={selectedFiles.includes(f.path)} onChange={() => toggleFile(f.path)} />
                        <span className="chip tone-neutral font-mono w-7 justify-center">{f.status}</span>
                        <span className="font-mono text-fg-2 truncate">{f.path}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <label className="block space-y-1"><span className="section-label">Conventional Commit 信息</span><textarea rows={4} value={commitMessage} onChange={(e) => setCommitMessage(e.target.value)} className="textarea font-mono text-xs" /></label>

              <details className="card p-3">
                <summary className="text-xs font-semibold text-fg cursor-pointer select-none">预览 Draft PR 标题与 Markdown 正文</summary>
                <div className="mt-2.5 space-y-2">
                  <input value={prTitle} onChange={(e) => setPrTitle(e.target.value)} className="input font-mono text-xs" />
                  <textarea rows={5} value={prBody} onChange={(e) => setPrBody(e.target.value)} className="textarea font-mono text-xs" />
                </div>
              </details>
            </>
          ) : tab === 'worktree' ? (
            <WorktreeMergeTab session={session} wtDiff={wtDiff} commitMessage={commitMessage} submitting={submitting} setSubmitting={setSubmitting} onReload={loadData} onClose={onClose} />
          ) : null}
        </div>

        <div className="shrink-0 px-5 py-3 border-t border-line bg-elevated/40 flex items-center justify-between gap-2">
          <span className="text-2xs text-fg-faint">注入 AGENTBRIDGE_INTERNAL=1 防递归标记</span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} disabled={submitting} className="btn btn-secondary">关闭</button>
            {tab === 'deliver' && preview && (
              <>
                <button type="button" disabled={submitting || (!preview.verified && !allowUnverified)} onClick={handlePrDraft} className="btn btn-secondary"><GitPullRequestDraft className="w-3.5 h-3.5" /> 推送并建 Draft PR</button>
                <button type="button" disabled={submitting || selectedFiles.length === 0 || (!preview.verified && !allowUnverified)} onClick={() => void handleCommit()} className="btn btn-primary"><GitCommitHorizontal className="w-3.5 h-3.5" /> {submitting ? '提交中...' : '执行 Git 提交'}</button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

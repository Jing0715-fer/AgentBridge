import { useMemo, useState } from 'react';
import { Check, CheckCheck, FileDiff, GitCommitHorizontal, RotateCcw, Shield, X, XCircle } from 'lucide-react';
import type { WriteProposal } from '@shared/schemas';
import { ApiError, apiFetch } from '@web/api/client';
import { DeliveryModal } from '@web/components/chat/DeliveryModal';
import { DiffViewer } from '@web/components/DiffViewer';
import { useAppStore } from '@web/store/useAppStore';
import { formatBytes, formatTimeShort } from '@web/utils/markdown';

const STATUS_TABS = [
  { id: 'pending', label: '待审批' },
  { id: 'applied', label: '已落盘' },
  { id: 'rejected', label: '已拒绝' },
  { id: 'rolled_back', label: '已回滚' },
  { id: 'all', label: '全部' },
] as const;

export function WritesView() {
  const writes = useAppStore((s) => s.writes);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const config = useAppStore((s) => s.config);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? null,
    [sessions, activeSessionId]
  );

  const [tab, setTab] = useState<(typeof STATUS_TABS)[number]['id']>('pending');
  const [pathOverrides, setPathOverrides] = useState<Record<string, string>>({});
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deliverOpen, setDeliverOpen] = useState(false);

  const filtered = useMemo(() => {
    return writes.filter((w) => {
      if (tab === 'all') return true;
      if (tab === 'applied') return w.status === 'approved' || w.status === 'auto_approved';
      if (tab === 'pending') return w.status === 'pending' || w.status === 'failed';
      return w.status === tab;
    });
  }, [writes, tab]);

  const pendingVisibleIds = useMemo(
    () => filtered.filter((w) => w.status === 'pending' || w.status === 'failed').map((w) => w.id),
    [filtered]
  );

  const approveOne = async (w: WriteProposal) => {
    setBusyId(w.id);
    try {
      const override = pathOverrides[w.id]?.trim();
      await apiFetch(`/api/writes/${w.id}/approve`, {
        method: 'POST',
        body: JSON.stringify(override && override !== w.targetPath ? { targetPath: override } : {}),
      });
      pushToast({ level: 'success', message: `已落盘: ${w.targetPath.split(/[\\/]/).pop()}` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '批准写入失败' });
    } finally {
      setBusyId(null);
    }
  };

  const rejectOne = async (w: WriteProposal) => {
    setBusyId(w.id);
    try {
      await apiFetch(`/api/writes/${w.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason: '人工审阅拒绝' }),
      });
      pushToast({ level: 'info', message: `已拒绝写入提案` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '拒绝失败' });
    } finally {
      setBusyId(null);
    }
  };

  const rollbackOne = async (w: WriteProposal, force = false) => {
    setBusyId(w.id);
    try {
      await apiFetch(`/api/writes/${w.id}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ force }),
      });
      pushToast({ level: 'warn', message: `已安全回滚: ${w.targetPath.split(/[\\/]/).pop()}` });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EXTERNAL_MODIFICATION' && !force) {
        askConfirm({
          title: '检测到外部文件改动（回滚冲突）',
          description: `${w.targetPath}\n\n该文件在落盘后已被人工或其他工具修改。强行回滚会覆盖后续改动，确定要强制恢复至写前快照吗？`,
          confirmLabel: '强行回滚',
          danger: true,
          onConfirm: () => rollbackOne(w, true),
        });
      } else {
        pushToast({ level: 'error', message: err instanceof Error ? err.message : '回滚失败' });
      }
    } finally {
      setBusyId(null);
    }
  };

  const runBatch = (action: 'approve' | 'reject') => {
    const ids = selectedIds.length > 0 ? selectedIds : pendingVisibleIds;
    if (ids.length === 0) return;
    askConfirm({
      title: action === 'approve' ? `批量批准 ${ids.length} 项写入` : `批量拒绝 ${ids.length} 项写入`,
      description: `确认对选中的 ${ids.length} 条写入提案执行批量${action === 'approve' ? '落盘' : '拒绝'}操作？`,
      confirmLabel: action === 'approve' ? '批量批准' : '批量拒绝',
      danger: action === 'reject',
      onConfirm: async () => {
        await apiFetch('/api/writes/batch', {
          method: 'POST',
          body: JSON.stringify({ action, ids }),
        });
        setSelectedIds([]);
        pushToast({ level: 'success', message: `已完成 ${ids.length} 项批量${action === 'approve' ? '落盘' : '拒绝'}` });
      },
    });
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-line bg-surface/70 shrink-0">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <FileDiff className="w-4 h-4 text-accent-text" />
            <span>本地写入与精准 Patch 审批队列</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5">
            当前策略：<code className="font-mono font-medium text-fg-2">{config?.writePolicy.mode}</code> · 支持并排 Diff、批量审批与 SHA-256 冲突校验回滚
          </p>
        </div>
        <div className="flex items-center gap-2">
          {pendingVisibleIds.length > 0 && (
            <>
              <button type="button" onClick={() => runBatch('approve')} className="btn btn-primary btn-sm">
                <CheckCheck className="w-3.5 h-3.5" /> 批量批准 ({selectedIds.length || pendingVisibleIds.length})
              </button>
              <button type="button" onClick={() => runBatch('reject')} className="btn btn-danger btn-sm">
                <XCircle className="w-3.5 h-3.5" /> 批量拒绝
              </button>
            </>
          )}
          {activeSession && (
            <button type="button" onClick={() => setDeliverOpen(true)} className="btn btn-secondary btn-sm">
              <GitCommitHorizontal className="w-3.5 h-3.5 text-success" /> 绿灯交付 / Worktree
            </button>
          )}
          <button type="button" onClick={() => setSettingsOpen(true)} className="btn btn-secondary btn-sm">
            <Shield className="w-3.5 h-3.5" /> 策略配置
          </button>
        </div>
      </div>

      {/* Status Filter Tabs */}
      <div className="px-5 py-2.5 border-b border-line bg-surface/40 shrink-0">
        <div className="inline-flex items-center gap-1 rounded-lg bg-elevated p-1">
          {STATUS_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                setSelectedIds([]);
              }}
              className={`rounded-md px-3 h-7 text-xs font-medium transition-all cursor-pointer ${
                tab === t.id ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Proposal Cards */}
      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {filtered.length === 0 ? (
          <div className="py-16 text-center text-xs text-fg-muted">当前分类暂无写入提案</div>
        ) : (
          filtered.map((w) => {
            const canAct = w.status === 'pending' || w.status === 'failed';
            const canRollback = (w.status === 'approved' || w.status === 'auto_approved') && !w.rolledBackAt;
            const checked = selectedIds.includes(w.id);
            const statusTone =
              w.status === 'approved' || w.status === 'auto_approved'
                ? 'tone-success'
                : w.status === 'pending'
                  ? 'tone-warning'
                  : w.status === 'rolled_back'
                    ? 'tone-info'
                    : 'tone-danger';

            return (
              <div key={w.id} data-write-id={w.id} className="card p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2.5">
                  <div className="flex items-start gap-2.5 min-w-0">
                    {canAct && (
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setSelectedIds((prev) => (checked ? prev.filter((x) => x !== w.id) : [...prev, w.id]))
                        }
                        className="mt-1 rounded accent-[var(--accent)]"
                        aria-label={`选择 ${w.targetPath}`}
                      />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-ui font-semibold text-fg break-all">{w.targetPath}</span>
                        <span className="chip tone-neutral font-mono">{w.kind}</span>
                        <span className={`chip ${statusTone}`}>{w.status}</span>
                      </div>
                      <div className="mt-1 text-xs text-fg-muted font-mono tabular-nums">
                        @{w.requestedBy} · {formatBytes(w.sizeBytes)} · {formatTimeShort(w.createdAt)}
                        {w.reason ? <span className="font-sans"> · {w.reason}</span> : null}
                      </div>
                      {w.error && <div className="mt-1 text-xs text-danger">错误：{w.error}</div>}
                      {w.rejectReason && <div className="mt-1 text-xs text-warning">原因：{w.rejectReason}</div>}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {canAct && (
                      <>
                        <button
                          type="button"
                          disabled={busyId === w.id}
                          onClick={() => void approveOne(w)}
                          className="btn btn-primary btn-sm"
                        >
                          <Check className="w-3.5 h-3.5" /> 批准落盘
                        </button>
                        <button
                          type="button"
                          disabled={busyId === w.id}
                          onClick={() => void rejectOne(w)}
                          className="btn btn-danger btn-sm"
                        >
                          <X className="w-3.5 h-3.5" /> 拒绝
                        </button>
                      </>
                    )}
                    {canRollback && (
                      <button
                        type="button"
                        disabled={busyId === w.id}
                        onClick={() =>
                          askConfirm({
                            title: '安全回滚文件写入',
                            description: `确认将 ${w.targetPath} 恢复至写入前状态？（若检测到外部修改会拦截提醒）`,
                            confirmLabel: '确认回滚',
                            danger: true,
                            onConfirm: () => rollbackOne(w, false),
                          })
                        }
                        className="btn btn-secondary btn-sm text-warning border-warning/35 hover:border-warning/55"
                      >
                        <RotateCcw className="w-3.5 h-3.5" /> 一键回滚
                      </button>
                    )}
                  </div>
                </div>

                {canAct && (
                  <div className="flex items-center gap-2.5 text-xs">
                    <span className="text-fg-muted shrink-0">目标路径</span>
                    <input
                      type="text"
                      value={pathOverrides[w.id] ?? w.targetPath}
                      onChange={(e) => setPathOverrides((prev) => ({ ...prev, [w.id]: e.target.value }))}
                      className="input h-7 font-mono text-xs flex-1"
                    />
                  </div>
                )}

                <DiffViewer diff={w.diff} />
              </div>
            );
          })
        )}
      </div>

      <DeliveryModal
        open={deliverOpen}
        initialTab="deliver"
        session={activeSession}
        onClose={() => setDeliverOpen(false)}
      />
    </div>
  );
}

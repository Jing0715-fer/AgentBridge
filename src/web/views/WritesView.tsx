import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCheck, FileDiff, GitCommitHorizontal, Shield, XCircle } from 'lucide-react';
import type { WriteProposal } from '@shared/schemas';
import { ApiError, apiFetch } from '@web/api/client';
import { DeliveryModal } from '@web/components/chat/DeliveryModal';
import {
  DesktopApprovalsTabs,
  WriteProposalCard,
  type DesktopWorkflowGateItem,
} from '@web/components/DesktopApprovalsTabs';
import type { MobileDeliveryQueueEntry } from '@web/components/mobile/MobileDeliveriesTab';
import { useAppStore } from '@web/store/useAppStore';

const CATEGORY_TABS = [
  { id: 'writes', label: '文件写盘' },
  { id: 'plan_gates', label: '方案门禁' },
  { id: 'workflow_gates', label: 'Workflow 门禁' },
  { id: 'deliveries', label: 'Worktree 交付' },
] as const;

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
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const refreshApprovalsCount = useAppStore((s) => s.refreshApprovalsCount);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? null,
    [sessions, activeSessionId]
  );

  const [category, setCategory] = useState<(typeof CATEGORY_TABS)[number]['id']>('writes');
  const [tab, setTab] = useState<(typeof STATUS_TABS)[number]['id']>('pending');
  const [pathOverrides, setPathOverrides] = useState<Record<string, string>>({});
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deliverOpen, setDeliverOpen] = useState(false);
  const [workflowGates, setWorkflowGates] = useState<DesktopWorkflowGateItem[]>([]);
  const [deliveryQueue, setDeliveryQueue] = useState<MobileDeliveryQueueEntry[]>([]);
  const [loadingGates, setLoadingGates] = useState(false);

  const planGateSessions = useMemo(
    () => sessions.filter((s) => s.status === 'awaiting_approval' && s.pendingPlan),
    [sessions]
  );
  const pendingWritesCount = useMemo(
    () => writes.filter((w) => w.status === 'pending' || w.status === 'failed').length,
    [writes]
  );

  const loadGateQueues = useCallback(async () => {
    setLoadingGates(true);
    try {
      const [pending, dq] = await Promise.all([
        apiFetch<{ workflowGates?: DesktopWorkflowGateItem[] }>('/api/approvals/pending').catch(() => null),
        apiFetch<{ queue?: MobileDeliveryQueueEntry[] }>('/api/control-plane/delivery-queue').catch(() => null),
      ]);
      if (pending?.workflowGates) setWorkflowGates(pending.workflowGates);
      if (dq?.queue) setDeliveryQueue(dq.queue);
      void refreshApprovalsCount();
    } finally {
      setLoadingGates(false);
    }
  }, [refreshApprovalsCount]);

  useEffect(() => {
    void loadGateQueues();
  }, [loadGateQueues, sessions.length, writes.length]);

  const filtered = useMemo(
    () =>
      writes.filter((w) => {
        if (tab === 'all') return true;
        if (tab === 'applied') return w.status === 'approved' || w.status === 'auto_approved';
        if (tab === 'pending') return w.status === 'pending' || w.status === 'failed';
        return w.status === tab;
      }),
    [writes, tab]
  );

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
      void refreshApprovalsCount();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '批准写入失败' });
    } finally {
      setBusyId(null);
    }
  };

  const rejectOne = async (w: WriteProposal) => {
    setBusyId(w.id);
    try {
      await apiFetch(`/api/writes/${w.id}/reject`, { method: 'POST', body: JSON.stringify({ reason: '人工审阅拒绝' }) });
      pushToast({ level: 'info', message: '已拒绝写入提案' });
      void refreshApprovalsCount();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '拒绝失败' });
    } finally {
      setBusyId(null);
    }
  };

  const rollbackOne = async (w: WriteProposal, force = false) => {
    setBusyId(w.id);
    try {
      await apiFetch(`/api/writes/${w.id}/rollback`, { method: 'POST', body: JSON.stringify({ force }) });
      pushToast({ level: 'warn', message: `已安全回滚: ${w.targetPath.split(/[\\/]/).pop()}` });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EXTERNAL_MODIFICATION' && !force) {
        askConfirm({
          title: '检测到外部文件改动（回滚冲突）',
          description: `${w.targetPath}\n\n该文件在落盘后已被修改，确定强制恢复至写前快照？`,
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
      description: `确认对选中的 ${ids.length} 条写入提案执行批量${action === 'approve' ? '落盘' : '拒绝'}？`,
      confirmLabel: action === 'approve' ? '批量批准' : '批量拒绝',
      danger: action === 'reject',
      onConfirm: async () => {
        await apiFetch('/api/writes/batch', { method: 'POST', body: JSON.stringify({ action, ids }) });
        setSelectedIds([]);
        pushToast({ level: 'success', message: `已完成 ${ids.length} 项批量${action === 'approve' ? '落盘' : '拒绝'}` });
        void refreshApprovalsCount();
      },
    });
  };

  const categoryCounts: Record<(typeof CATEGORY_TABS)[number]['id'], number> = {
    writes: pendingWritesCount,
    plan_gates: planGateSessions.length,
    workflow_gates: workflowGates.length,
    deliveries: deliveryQueue.length,
  };

  return (
    <div data-testid="desktop-approvals-center" className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-line bg-surface/70 shrink-0">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <FileDiff className="w-4 h-4 text-accent-text" />
            <span>统一审批中心</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5">
            当前策略：<code className="font-mono font-medium text-fg-2">{config?.writePolicy.mode}</code> · 聚合文件写盘、方案门禁、Workflow 门禁与 Worktree 交付
          </p>
        </div>
        <div className="flex items-center gap-2">
          {category === 'writes' && pendingVisibleIds.length > 0 && (
            <>
              <button type="button" onClick={() => runBatch('approve')} className="btn btn-primary btn-sm"><CheckCheck className="w-3.5 h-3.5" /> 批量批准 ({selectedIds.length || pendingVisibleIds.length})</button>
              <button type="button" onClick={() => runBatch('reject')} className="btn btn-danger btn-sm"><XCircle className="w-3.5 h-3.5" /> 批量拒绝</button>
            </>
          )}
          {activeSession && <button type="button" onClick={() => setDeliverOpen(true)} className="btn btn-secondary btn-sm"><GitCommitHorizontal className="w-3.5 h-3.5 text-success" /> 绿灯交付</button>}
          <button type="button" onClick={() => setSettingsOpen(true)} className="btn btn-secondary btn-sm"><Shield className="w-3.5 h-3.5" /> 策略配置</button>
        </div>
      </div>

      <div className="px-5 py-2.5 border-b border-line bg-surface/40 shrink-0 flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="审批类别" className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-elevated p-1">
          {CATEGORY_TABS.map((ct) => (
            <button
              key={ct.id}
              type="button"
              role="tab"
              aria-selected={category === ct.id}
              data-testid={`approvals-tab-${ct.id}`}
              onClick={() => setCategory(ct.id)}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 h-7 text-xs font-medium cursor-pointer ${category === ct.id ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'}`}
            >
              <span>{ct.label}</span>
              {categoryCounts[ct.id] > 0 && <span className="chip tone-warning font-mono tabular-nums">{categoryCounts[ct.id]}</span>}
            </button>
          ))}
        </div>
        {category === 'writes' && (
          <div className="inline-flex items-center gap-1 rounded-lg bg-elevated p-1">
            {STATUS_TABS.map((t) => (
              <button key={t.id} type="button" onClick={() => { setTab(t.id); setSelectedIds([]); }} className={`rounded-md px-2.5 h-7 text-xs font-medium cursor-pointer ${tab === t.id ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'}`}>{t.label}</button>
            ))}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {category !== 'writes' ? (
          <DesktopApprovalsTabs
            activeKind={category}
            planGateSessions={planGateSessions}
            workflowGates={workflowGates}
            deliveryQueue={deliveryQueue}
            loading={loadingGates}
            onReload={loadGateQueues}
            onOpenSession={(sid) => setActiveSessionId(sid)}
          />
        ) : filtered.length === 0 ? (
          <div className="py-16 text-center text-xs text-fg-muted">当前分类暂无写入提案</div>
        ) : (
          filtered.map((w) => (
            <WriteProposalCard
              key={w.id}
              w={w}
              checked={selectedIds.includes(w.id)}
              busy={busyId === w.id}
              pathOverride={pathOverrides[w.id] ?? w.targetPath}
              onToggleSelect={() => setSelectedIds((p) => (p.includes(w.id) ? p.filter((x) => x !== w.id) : [...p, w.id]))}
              onPathChange={(val) => setPathOverrides((p) => ({ ...p, [w.id]: val }))}
              onApprove={() => void approveOne(w)}
              onReject={() => void rejectOne(w)}
              onRollback={() => askConfirm({ title: '安全回滚文件写入', description: `确认将 ${w.targetPath} 恢复至写前状态？`, confirmLabel: '确认回滚', danger: true, onConfirm: () => rollbackOne(w, false) })}
              onSubmitReviewComments={async (formattedPrompt) => {
                try {
                  await apiFetch('/api/messages', { method: 'POST', body: JSON.stringify({ sessionId: w.sessionId || activeSession?.id || null, senderId: 'you', content: `@${w.requestedBy} ${formattedPrompt}` }) });
                  pushToast({ level: 'success', message: `已将行内批注返工指令发送给 @${w.requestedBy}` });
                } catch (err) { pushToast({ level: 'error', message: err instanceof Error ? err.message : '发送返工失败' }); }
              }}
            />
          ))
        )}
      </div>

      <DeliveryModal open={deliverOpen} initialTab="deliver" session={activeSession} onClose={() => setDeliverOpen(false)} />
    </div>
  );
}

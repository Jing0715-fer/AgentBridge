import { useState } from 'react';
import { Check, ExternalLink, ListChecks, RefreshCw, RotateCcw, Workflow, X } from 'lucide-react';
import type { Session, WriteProposal } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { DiffViewer } from '@web/components/DiffViewer';
import { MobileDeliveriesTab, type MobileDeliveryQueueEntry } from '@web/components/mobile/MobileDeliveriesTab';
import { useAppStore } from '@web/store/useAppStore';
import { formatBytes, formatTimeShort } from '@web/utils/markdown';

export interface DesktopWorkflowGateItem {
  id: string;
  runId: string;
  workflowName: string;
  stageTitle: string;
  input: string;
  createdAt: string;
}

export function DesktopApprovalsTabs({
  activeKind,
  planGateSessions,
  workflowGates,
  deliveryQueue,
  loading,
  onReload,
  onOpenSession,
}: {
  activeKind: 'plan_gates' | 'workflow_gates' | 'deliveries';
  planGateSessions: Session[];
  workflowGates: DesktopWorkflowGateItem[];
  deliveryQueue: MobileDeliveryQueueEntry[];
  loading: boolean;
  onReload: () => Promise<void>;
  onOpenSession: (sessionId: string) => void;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const decidePlan = async (sess: Session, approve: boolean) => {
    const text = (notes[sess.id] || '').trim();
    if (!approve && !text) {
      pushToast({ level: 'warn', message: '退回重规划请先填写修改意见' });
      return;
    }
    setBusyId(sess.id);
    try {
      const ep = approve ? `/api/sessions/${sess.id}/plan/approve` : `/api/sessions/${sess.id}/plan/reject`;
      await apiFetch(ep, {
        method: 'POST',
        body: JSON.stringify(approve ? { note: text || '桌面审批中心放行' } : { feedback: text }),
      });
      pushToast({ level: approve ? 'success' : 'info', message: approve ? `已批准方案：${sess.title}` : `已退回重规划：${sess.title}` });
      await onReload();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '方案审批失败' });
    } finally {
      setBusyId(null);
    }
  };

  const decideWorkflow = (gate: DesktopWorkflowGateItem, approve: boolean) => {
    const text = (notes[gate.runId] || '').trim();
    askConfirm({
      title: approve ? '放行 Workflow 人工门禁' : '驳回当前阶段',
      description: `${approve ? '批准放行' : '驳回'}「${gate.workflowName}」的阶段「${gate.stageTitle}」？`,
      confirmLabel: approve ? '批准放行' : '确认驳回',
      danger: !approve,
      onConfirm: async () => {
        setBusyId(gate.runId);
        try {
          const ep = approve
            ? `/api/workflows/runs/${gate.runId}/approve`
            : `/api/workflows/runs/${gate.runId}/reject`;
          await apiFetch(ep, {
            method: 'POST',
            body: JSON.stringify(
              approve
                ? { note: text || '桌面审批中心放行', sync: false }
                : { feedback: text || '请重新优化当前阶段产出', sync: false }
            ),
          });
          pushToast({ level: approve ? 'success' : 'info', message: approve ? 'Workflow 阶段已放行' : 'Workflow 阶段已驳回' });
          await onReload();
        } catch (err) {
          pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Workflow 审批失败' });
        } finally {
          setBusyId(null);
        }
      },
    });
  };

  if (activeKind === 'deliveries') {
    return (
      <div data-testid="desktop-deliveries-panel" className="max-w-4xl">
        <MobileDeliveriesTab queue={deliveryQueue} loadingQueue={loading} onReload={onReload} />
      </div>
    );
  }

  if (activeKind === 'plan_gates') {
    return (
      <div data-testid="desktop-plan-gates-panel" className="space-y-4 max-w-4xl">
        <div className="flex items-center justify-between gap-2">
          <span className="section-label">待审批实施方案（Plan Gate）</span>
          <button type="button" onClick={() => void onReload()} disabled={loading} className="btn btn-secondary btn-sm">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
          </button>
        </div>
        {planGateSessions.length === 0 ? (
          <div className="py-16 text-center text-xs text-fg-muted">暂无等待方案审批的会话</div>
        ) : (
          planGateSessions.map((sess) => (
            <div key={sess.id} data-testid="desktop-plan-gate-card" className="card p-4 space-y-3 border-warning/35">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-ui font-semibold text-fg">
                    <ListChecks className="w-4 h-4 text-warning shrink-0" />
                    <span className="truncate">{sess.title}</span>
                    <span className="chip tone-warning">awaiting_approval</span>
                  </div>
                  <div className="mt-1 text-xs text-fg-muted font-mono tabular-nums">
                    {sess.participants.map((p) => `@${p}`).join(' · ')} · 更新于 {formatTimeShort(sess.updatedAt)}
                  </div>
                </div>
                <button type="button" onClick={() => onOpenSession(sess.id)} className="btn btn-secondary btn-sm">
                  <ExternalLink className="w-3.5 h-3.5" /> 进入会话
                </button>
              </div>
              {sess.pendingPlan?.summary && (
                <div className="rounded-lg border border-line bg-canvas p-3 text-xs text-fg-2 whitespace-pre-wrap">
                  {sess.pendingPlan.summary}
                </div>
              )}
              {sess.pendingPlan?.tasks?.length ? (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-fg-muted">拟议任务清单 ({sess.pendingPlan.tasks.length})</div>
                  <ul className="space-y-1 rounded-lg border border-line bg-elevated/40 p-2.5 text-xs text-fg-2">
                    {sess.pendingPlan.tasks.map((t) => (
                      <li key={t.id} className="font-mono break-words">
                        • <span className="text-accent-text">@{t.ownerAgent}</span> {t.title}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={notes[sess.id] || ''}
                  onChange={(e) => setNotes((p) => ({ ...p, [sess.id]: e.target.value }))}
                  placeholder="可选放行备注，或退回修改意见..."
                  className="input h-8 text-xs flex-1 min-w-[200px]"
                />
                <button
                  type="button"
                  disabled={busyId === sess.id}
                  onClick={() => void decidePlan(sess, true)}
                  className="btn btn-primary btn-sm"
                >
                  <Check className="w-3.5 h-3.5" /> 批准放行
                </button>
                <button
                  type="button"
                  disabled={busyId === sess.id}
                  onClick={() => void decidePlan(sess, false)}
                  className="btn btn-danger btn-sm"
                >
                  <X className="w-3.5 h-3.5" /> 退回重规划
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    );
  }

  return (
    <div data-testid="desktop-workflow-gates-panel" className="space-y-4 max-w-4xl">
      <div className="flex items-center justify-between gap-2">
        <span className="section-label">待放行 Workflow 人工门禁</span>
        <button type="button" onClick={() => void onReload()} disabled={loading} className="btn btn-secondary btn-sm">
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
        </button>
      </div>
      {workflowGates.length === 0 ? (
        <div className="py-16 text-center text-xs text-fg-muted">暂无等待放行的 Workflow 人工门禁</div>
      ) : (
        workflowGates.map((gate) => (
          <div key={gate.runId} data-testid="desktop-workflow-gate-card" className="card p-4 space-y-3 border-accent/35">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-ui font-semibold text-fg min-w-0">
                <Workflow className="w-4 h-4 text-accent-text shrink-0" />
                <span className="truncate">{gate.workflowName}</span>
                <span className="chip tone-accent">{gate.stageTitle}</span>
              </div>
              <span className="text-xs font-mono text-fg-muted tabular-nums">{formatTimeShort(gate.createdAt)}</span>
            </div>
            {gate.input && (
              <div className="rounded-lg border border-line bg-canvas p-3 text-xs text-fg-2 whitespace-pre-wrap">
                {gate.input.slice(0, 600)}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={notes[gate.runId] || ''}
                onChange={(e) => setNotes((p) => ({ ...p, [gate.runId]: e.target.value }))}
                placeholder="可选审批备注或驳回反馈..."
                className="input h-8 text-xs flex-1 min-w-[200px]"
              />
              <button
                type="button"
                disabled={busyId === gate.runId}
                onClick={() => decideWorkflow(gate, true)}
                className="btn btn-primary btn-sm"
              >
                <Check className="w-3.5 h-3.5" /> 放行下一阶段
              </button>
              <button
                type="button"
                disabled={busyId === gate.runId}
                onClick={() => decideWorkflow(gate, false)}
                className="btn btn-danger btn-sm"
              >
                <X className="w-3.5 h-3.5" /> 驳回阶段
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}

export function WriteProposalCard({
  w,
  checked,
  busy,
  pathOverride,
  onToggleSelect,
  onPathChange,
  onApprove,
  onReject,
  onRollback,
  onSubmitReviewComments,
}: {
  w: WriteProposal;
  checked: boolean;
  busy: boolean;
  pathOverride: string;
  onToggleSelect: () => void;
  onPathChange: (val: string) => void;
  onApprove: () => void;
  onReject: () => void;
  onRollback: () => void;
  onSubmitReviewComments: (formattedPrompt: string) => Promise<void>;
}) {
  const canAct = w.status === 'pending' || w.status === 'failed';
  const canRollback = (w.status === 'approved' || w.status === 'auto_approved') && !w.rolledBackAt;
  const statusTone =
    w.status === 'approved' || w.status === 'auto_approved'
      ? 'tone-success'
      : w.status === 'pending'
        ? 'tone-warning'
        : w.status === 'rolled_back'
          ? 'tone-info'
          : 'tone-danger';

  return (
    <div data-write-id={w.id} className="card p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="flex items-start gap-2.5 min-w-0">
          {canAct && (
            <input type="checkbox" checked={checked} onChange={onToggleSelect} className="mt-1 rounded accent-[var(--accent)]" aria-label={`选择 ${w.targetPath}`} />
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
              <button type="button" disabled={busy} onClick={onApprove} className="btn btn-primary btn-sm"><Check className="w-3.5 h-3.5" /> 批准落盘</button>
              <button type="button" disabled={busy} onClick={onReject} className="btn btn-danger btn-sm"><X className="w-3.5 h-3.5" /> 拒绝</button>
            </>
          )}
          {canRollback && (
            <button type="button" disabled={busy} onClick={onRollback} className="btn btn-secondary btn-sm text-warning border-warning/35 hover:border-warning/55">
              <RotateCcw className="w-3.5 h-3.5" /> 一键回滚
            </button>
          )}
        </div>
      </div>
      {canAct && (
        <div className="flex items-center gap-2.5 text-xs">
          <span className="text-fg-muted shrink-0">目标路径</span>
          <input type="text" value={pathOverride} onChange={(e) => onPathChange(e.target.value)} className="input h-7 font-mono text-xs flex-1" />
        </div>
      )}
      <DiffViewer diff={w.diff} filePath={w.targetPath} onSubmitReviewComments={onSubmitReviewComments} />
    </div>
  );
}

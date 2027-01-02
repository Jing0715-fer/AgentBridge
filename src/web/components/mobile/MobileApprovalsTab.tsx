import { useState } from 'react';
import { Check, ListChecks, RotateCcw, Workflow, X } from 'lucide-react';
import type { Session, WriteProposal } from '@shared/schemas';
import { ApiError, apiFetch } from '@web/api/client';
import { DiffViewer } from '@web/components/DiffViewer';
import { useAppStore } from '@web/store/useAppStore';
import { formatBytes } from '@web/utils/markdown';

export interface PendingWorkflowGateItem {
  runId: string;
  workflowName: string;
  stageTitle: string;
  input: string;
  updatedAt: string;
}

export function MobileApprovalsTab({
  pendingWrites,
  recentApplied,
  planGateSessions,
  workflowGates,
  onReload,
}: {
  pendingWrites: WriteProposal[];
  recentApplied: WriteProposal[];
  planGateSessions: Session[];
  workflowGates: PendingWorkflowGateItem[];
  onReload: () => Promise<void>;
}) {
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);
  const [feedbackMap, setFeedbackMap] = useState<Record<string, string>>({});

  const doApprove = (w: WriteProposal) => {
    askConfirm({
      title: '确认批准落盘',
      description: `即将修改本地文件：\n${w.targetPath}\n方式：${w.kind}（${formatBytes(w.sizeBytes)}）`,
      confirmLabel: '确认写入',
      onConfirm: async () => {
        await apiFetch(`/api/writes/${w.id}/approve`, { method: 'POST', body: JSON.stringify({}) });
        pushToast({ level: 'success', message: '写入已执行' });
        await onReload();
      },
    });
  };

  const doReject = (w: WriteProposal) => {
    askConfirm({
      title: '确认拒绝提案',
      description: `拒绝写入 ${w.targetPath}？`,
      confirmLabel: '确认拒绝',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/writes/${w.id}/reject`, {
          method: 'POST',
          body: JSON.stringify({ reason: '移动端审阅拒绝' }),
        });
        pushToast({ level: 'info', message: '已拒绝' });
        await onReload();
      },
    });
  };

  const doRollback = (w: WriteProposal, force = false) => {
    askConfirm({
      title: force ? '强行回滚（覆盖外部修改）' : '确认回滚文件',
      description: force
        ? `目标文件落盘后已被外部改动，确认强行恢复至写前快照？\n${w.targetPath}`
        : `将 ${w.targetPath} 恢复至写入前状态？`,
      confirmLabel: force ? '强行回滚' : '确认回滚',
      danger: true,
      onConfirm: async () => {
        try {
          await apiFetch(`/api/writes/${w.id}/rollback`, { method: 'POST', body: JSON.stringify({ force }) });
          pushToast({ level: 'warn', message: '已安全回滚' });
        } catch (err) {
          if (err instanceof ApiError && err.code === 'EXTERNAL_MODIFICATION' && !force) {
            doRollback(w, true);
          } else {
            pushToast({ level: 'error', message: err instanceof Error ? err.message : '回滚失败' });
          }
        }
      },
    });
  };

  const doPlanDecision = (sess: Session, approve: boolean) => {
    const fb = (feedbackMap[sess.id] || '').trim();
    askConfirm({
      title: approve ? '批准执行方案' : '退回重新规划',
      description: approve
        ? `放行「${sess.title}」的方案并启动 Task DAG 执行？`
        : `退回「${sess.title}」方案并要求重新规划？`,
      confirmLabel: approve ? '批准放行' : '退回重规划',
      danger: !approve,
      onConfirm: async () => {
        const ep = approve ? `/api/sessions/${sess.id}/plan/approve` : `/api/sessions/${sess.id}/plan/reject`;
        await apiFetch(ep, {
          method: 'POST',
          body: JSON.stringify(approve ? { note: fb || '移动端审批放行' } : { feedback: fb || '请补充风险评估与测试方案' }),
        });
        pushToast({ level: approve ? 'success' : 'info', message: approve ? '方案已放行' : '已退回重规划' });
        await onReload();
      },
    });
  };

  const doWorkflowGateDecision = (gate: PendingWorkflowGateItem, approve: boolean) => {
    const fb = (feedbackMap[gate.runId] || '').trim();
    askConfirm({
      title: approve ? '放行 Workflow 门禁' : '驳回当前阶段',
      description: `${approve ? '放行' : '驳回'}「${gate.workflowName}」阶段：${gate.stageTitle}`,
      confirmLabel: approve ? '批准放行' : '确认驳回',
      danger: !approve,
      onConfirm: async () => {
        const ep = approve
          ? `/api/workflows/runs/${gate.runId}/approve`
          : `/api/workflows/runs/${gate.runId}/reject`;
        await apiFetch(ep, {
          method: 'POST',
          body: JSON.stringify(approve ? { note: fb || '移动端放行', sync: false } : { feedback: fb || '请优化本阶段产出', sync: false }),
        });
        pushToast({ level: approve ? 'success' : 'info', message: approve ? 'Workflow 已放行' : 'Workflow 已驳回' });
        await onReload();
      },
    });
  };

  const totalPending = pendingWrites.length + planGateSessions.length + workflowGates.length;
  return (
    <div className="space-y-3.5">
      {planGateSessions.map((sess) => (
        <div key={sess.id} data-testid="mobile-plan-gate-card" className="card p-4 space-y-2.5 border-warning/35">
          <div className="flex items-center gap-2 text-xs font-semibold text-warning">
            <ListChecks className="w-4 h-4 shrink-0" />
            <span className="truncate">方案审批门禁 · {sess.title}</span>
          </div>
          {sess.pendingPlan?.summary && <p className="text-xs text-fg-2 break-words">{sess.pendingPlan.summary}</p>}
          {sess.pendingPlan?.tasks?.length ? (
            <ul className="space-y-1 text-2xs text-fg-muted">
              {sess.pendingPlan.tasks.slice(0, 6).map((t) => (
                <li key={t.id} className="truncate font-mono">• [{t.ownerAgent}] {t.title}</li>
              ))}
            </ul>
          ) : null}
          <input
            value={feedbackMap[sess.id] || ''}
            onChange={(e) => setFeedbackMap((p) => ({ ...p, [sess.id]: e.target.value }))}
            placeholder="可选审批备注或退回修改意见..."
            className="input text-xs h-8"
          />
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => doPlanDecision(sess, true)} className="btn btn-primary h-9"><Check className="w-3.5 h-3.5" /> 批准放行</button>
            <button type="button" onClick={() => doPlanDecision(sess, false)} className="btn btn-danger h-9"><X className="w-3.5 h-3.5" /> 退回重规划</button>
          </div>
        </div>
      ))}

      {workflowGates.map((gate) => (
        <div key={gate.runId} data-testid="mobile-workflow-gate-card" className="card p-4 space-y-2.5 border-accent/35">
          <div className="flex items-center gap-2 text-xs font-semibold text-accent-text">
            <Workflow className="w-4 h-4 shrink-0" />
            <span className="truncate">Workflow 人工门禁 · {gate.workflowName}</span>
          </div>
          <div className="text-xs text-fg-2 break-words">当前阶段：{gate.stageTitle}</div>
          <input
            value={feedbackMap[gate.runId] || ''}
            onChange={(e) => setFeedbackMap((p) => ({ ...p, [gate.runId]: e.target.value }))}
            placeholder="可选放行备注或驳回反馈..."
            className="input text-xs h-8"
          />
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => doWorkflowGateDecision(gate, true)} className="btn btn-primary h-9"><Check className="w-3.5 h-3.5" /> 放行下一阶段</button>
            <button type="button" onClick={() => doWorkflowGateDecision(gate, false)} className="btn btn-danger h-9"><X className="w-3.5 h-3.5" /> 驳回阶段</button>
          </div>
        </div>
      ))}

      {totalPending === 0 ? (
        <div data-testid="mobile-writes-empty" className="py-12 text-center text-xs text-fg-muted">暂无待审批写入或门禁</div>
      ) : (
        pendingWrites.map((w) => (
          <div key={w.id} data-testid="mobile-write-card" className="card p-4 space-y-3">
            <div className="font-mono text-ui font-semibold text-fg break-all">{w.targetPath}</div>
            <div className="text-xs text-fg-muted font-mono tabular-nums">@{w.requestedBy} · {w.kind} · {formatBytes(w.sizeBytes)}</div>
            <DiffViewer diff={w.diff} compact />
            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button type="button" data-testid="mobile-write-approve" onClick={() => doApprove(w)} className="btn btn-primary h-10"><Check className="w-4 h-4" /> 批准落盘</button>
              <button type="button" data-testid="mobile-write-reject" onClick={() => doReject(w)} className="btn btn-danger h-10"><X className="w-4 h-4" /> 拒绝</button>
            </div>
          </div>
        ))
      )}

      {recentApplied.length > 0 && (
        <div className="pt-2 space-y-2.5">
          <div className="section-label px-1">近期已落盘（支持安全回滚）</div>
          {recentApplied.map((w) => (
            <div key={w.id} data-testid="mobile-applied-card" className="card p-3.5 flex items-center justify-between gap-2.5">
              <div className="min-w-0">
                <div className="font-mono text-ui text-fg truncate">{w.targetPath.split(/[\\/]/).pop()}</div>
                <div className="text-xs text-fg-muted font-mono tabular-nums">{w.status} · {formatBytes(w.bytesWritten || w.sizeBytes)}</div>
              </div>
              <button type="button" data-testid="mobile-write-rollback" onClick={() => doRollback(w)} className="btn btn-secondary h-9 text-warning border-warning/35 shrink-0">
                <RotateCcw className="w-3.5 h-3.5" /> 回滚
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

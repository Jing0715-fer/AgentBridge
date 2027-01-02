import { useEffect, useState } from 'react';
import { CheckCircle2, ClipboardCheck, Plus, RotateCcw, Trash2 } from 'lucide-react';
import type { PendingPlanTask, Session } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export function PlanApprovalBanner({ session }: { session: Session }) {
  const pushToast = useAppStore((s) => s.pushToast);
  const plan = session.pendingPlan;

  const [tasks, setTasks] = useState<PendingPlanTask[]>([]);
  const [note, setNote] = useState('');
  const [rejectOpen, setRejectOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const nonHuman = session.participants.filter((p) => p !== 'you');

  useEffect(() => {
    setTasks(plan?.tasks ? plan.tasks.map((t) => ({ ...t })) : []);
    setNote('');
    setRejectOpen(false);
    setFeedback('');
  }, [session.id, plan?.proposedAt]);

  if (session.status !== 'awaiting_approval' || !plan) return null;

  const updateTask = (idx: number, patch: Partial<PendingPlanTask>) => {
    setTasks((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)));
  };

  const removeTask = (idx: number) => {
    setTasks((prev) => prev.filter((_, i) => i !== idx));
  };

  const addTask = () => {
    setTasks((prev) => [
      ...prev,
      {
        id: `t${prev.length + 1}`,
        title: '',
        description: '',
        ownerAgent: nonHuman[prev.length % Math.max(1, nonHuman.length)] || 'codex',
        dependsOn: [],
        files: [],
      },
    ]);
  };

  const handleApprove = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const cleanTasks = tasks.filter((t) => t.title.trim().length > 0);
      await apiFetch(`/api/sessions/${session.id}/plan/approve`, {
        method: 'POST',
        body: JSON.stringify({
          summary: plan.summary,
          tasks: cleanTasks,
          note: note.trim() || undefined,
        }),
      });
      pushToast({ level: 'success', message: `已批准方案（${cleanTasks.length} 项任务），开始执行` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '批准方案失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleReject = async () => {
    if (submitting || !feedback.trim()) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/sessions/${session.id}/plan/reject`, {
        method: 'POST',
        body: JSON.stringify({ feedback: feedback.trim() }),
      });
      pushToast({ level: 'info', message: '已退回方案，正在重新规划第 1 轮' });
      setRejectOpen(false);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '退回方案失败' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="mt-5 rounded-xl border border-warning/40 bg-warning/[0.06] p-4 space-y-3 animate-[slide-up_.2s_ease-out]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2.5 min-w-0">
          <ClipboardCheck className="w-4 h-4 text-warning shrink-0 mt-0.5" />
          <div className="min-w-0">
            <div className="text-ui font-semibold text-fg">
              实施方案等待人工审批（由 @{plan.proposedBy} 提出）
            </div>
            <p className="mt-0.5 text-xs text-fg-2 leading-relaxed">{plan.summary}</p>
          </div>
        </div>
        <button type="button" onClick={addTask} className="btn btn-secondary btn-sm shrink-0">
          <Plus className="w-3.5 h-3.5" /> 增加子任务
        </button>
      </div>

      {tasks.length > 0 && (
        <div className="space-y-1.5">
          {tasks.map((t, idx) => (
            <div
              key={`${t.id}-${idx}`}
              className="flex flex-wrap sm:flex-nowrap items-center gap-2 rounded-lg border border-line bg-surface/90 px-2.5 py-2"
            >
              <span className="chip tone-neutral font-mono shrink-0">{t.id}</span>
              <input
                value={t.title}
                onChange={(e) => updateTask(idx, { title: e.target.value })}
                placeholder="子任务标题..."
                className="input h-7 text-xs flex-1 min-w-[160px]"
              />
              <select
                value={t.ownerAgent}
                onChange={(e) => updateTask(idx, { ownerAgent: e.target.value })}
                className="select h-7 text-xs font-mono shrink-0"
              >
                {(nonHuman.length > 0 ? nonHuman : ['codex']).map((p) => (
                  <option key={p} value={p}>
                    @{p}
                  </option>
                ))}
              </select>
              {t.dependsOn.length > 0 && (
                <span className="chip tone-info font-mono shrink-0" title="前置依赖任务">
                  ← {t.dependsOn.join(',')}
                </span>
              )}
              {t.files.length > 0 && (
                <span className="hidden md:inline-flex chip tone-neutral font-mono max-w-[150px] truncate" title={t.files.join(', ')}>
                  {t.files[0]}
                </span>
              )}
              <button
                type="button"
                onClick={() => removeTask(idx)}
                aria-label="删除子任务"
                className="p-1 text-fg-faint hover:text-danger transition-colors shrink-0 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-2">
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="可选：批准时的补充说明或约束..."
          className="input h-8 text-xs flex-1"
        />
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={submitting}
            onClick={() => setRejectOpen((v) => !v)}
            className="btn btn-secondary btn-sm"
          >
            <RotateCcw className="w-3.5 h-3.5" /> 退回修改
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleApprove()}
            className="btn btn-primary btn-sm"
          >
            <CheckCircle2 className="w-3.5 h-3.5" /> {submitting ? '处理中...' : '批准并执行'}
          </button>
        </div>
      </div>

      {rejectOpen && (
        <div className="flex gap-2 pt-1 border-t border-line">
          <input
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder="填写退回原因或需要补充的设计细节..."
            className="input h-8 text-xs flex-1"
          />
          <button
            type="button"
            disabled={submitting || !feedback.trim()}
            onClick={() => void handleReject()}
            className="btn btn-danger btn-sm shrink-0"
          >
            确认退回重规划
          </button>
        </div>
      )}
    </section>
  );
}

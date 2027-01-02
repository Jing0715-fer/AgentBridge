import { useEffect, useState } from 'react';
import { CheckCircle2, Circle, Clock, GitFork, List, ListChecks, Plus, Trash2, XCircle } from 'lucide-react';
import type { Session, SessionTask, SessionTaskStatus } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { TaskDagGraph } from './TaskDagGraph';

const NEXT_STATUS: Record<SessionTaskStatus, SessionTaskStatus> = {
  pending: 'completed',
  running: 'completed',
  completed: 'skipped',
  failed: 'pending',
  skipped: 'pending',
};

export function SessionTaskBoard({
  session,
  initialTasks,
}: {
  session: Session;
  initialTasks: SessionTask[];
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const liveTasks = useAppStore((s) => s.sessionTasks[session.id]);
  const [tasks, setTasks] = useState<SessionTask[]>(initialTasks);
  const [viewMode, setViewMode] = useState<'list' | 'dag'>('list');
  const [title, setTitle] = useState('');
  const [owner, setOwner] = useState('');

  const nonHuman = session.participants.filter((p) => p !== 'you');

  useEffect(() => {
    setTasks(liveTasks ?? initialTasks);
  }, [liveTasks, initialTasks]);

  useEffect(() => {
    setOwner(nonHuman[0] || 'codex');
  }, [session.id]);

  const addTask = async () => {
    if (!title.trim()) return;
    try {
      const res = await apiFetch<{ tasks: SessionTask[] }>(`/api/sessions/${session.id}/tasks`, {
        method: 'POST',
        body: JSON.stringify({
          title: title.trim(),
          ownerAgent: owner || nonHuman[0] || 'codex',
        }),
      });
      setTasks(res.tasks);
      setTitle('');
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '添加子任务失败' });
    }
  };

  const cycleStatus = async (task: SessionTask) => {
    const next = NEXT_STATUS[task.status] ?? 'pending';
    try {
      const res = await apiFetch<{ tasks: SessionTask[] }>(`/api/sessions/${session.id}/tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next }),
      });
      setTasks(res.tasks);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '更新状态失败' });
    }
  };

  const removeTask = async (taskId: string) => {
    try {
      const res = await apiFetch<{ tasks: SessionTask[] }>(`/api/sessions/${session.id}/tasks/${taskId}`, {
        method: 'DELETE',
      });
      setTasks(res.tasks);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '删除子任务失败' });
    }
  };

  const doneCount = tasks.filter((t) => t.status === 'completed' || t.status === 'skipped').length;

  return (
    <section className="card p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 section-label">
          <ListChecks className="w-3.5 h-3.5 text-accent-text" />
          <span>Task DAG 子任务板</span>
        </div>
        {tasks.length > 0 && (
          <div className="flex items-center gap-1.5">
            <div className="inline-flex items-center rounded-md bg-elevated p-0.5 border border-line">
              <button
                type="button"
                onClick={() => setViewMode('list')}
                title="列表视图"
                className={`px-1.5 h-5 rounded text-2xs inline-flex items-center gap-1 cursor-pointer ${
                  viewMode === 'list' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'
                }`}
              >
                <List className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => setViewMode('dag')}
                title="SVG DAG 拓扑图"
                className={`px-1.5 h-5 rounded text-2xs inline-flex items-center gap-1 cursor-pointer ${
                  viewMode === 'dag' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'
                }`}
              >
                <GitFork className="w-3 h-3" />
              </button>
            </div>
            <span className="chip tone-neutral font-mono tabular-nums">
              {doneCount}/{tasks.length}
            </span>
          </div>
        )}
      </div>

      {tasks.length > 0 && viewMode === 'dag' && (
        <TaskDagGraph tasks={tasks} onSelectTask={(t) => void cycleStatus(t)} />
      )}

      {tasks.length > 0 && viewMode === 'list' && (
        <div className="space-y-1.5">
          {tasks.map((t) => {
            const icon =
              t.status === 'completed' ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
              ) : t.status === 'failed' ? (
                <XCircle className="w-3.5 h-3.5 text-danger shrink-0" />
              ) : t.status === 'running' ? (
                <Clock className="w-3.5 h-3.5 text-warning animate-pulse shrink-0" />
              ) : (
                <Circle className="w-3.5 h-3.5 text-fg-faint shrink-0" />
              );
            return (
              <div
                key={t.id}
                className="rounded-lg bg-elevated px-2.5 py-2 text-xs space-y-1 border border-line"
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => void cycleStatus(t)}
                    title="点击切换任务状态"
                    className="flex items-start gap-1.5 text-left min-w-0 flex-1 cursor-pointer"
                  >
                    <span className="mt-0.5">{icon}</span>
                    <span
                      className={`leading-snug break-words ${
                        t.status === 'completed' || t.status === 'skipped'
                          ? 'line-through text-fg-muted'
                          : 'text-fg'
                      }`}
                    >
                      {t.title}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void removeTask(t.id)}
                    aria-label="删除任务"
                    className="p-0.5 text-fg-faint hover:text-danger transition-colors shrink-0 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-1 pl-5">
                  <span className="chip tone-neutral font-mono">{t.id}</span>
                  <span className="chip tone-accent font-mono">@{t.ownerAgent}</span>
                  {t.dependsOn.length > 0 && (
                    <span className="chip tone-info font-mono">← {t.dependsOn.join(',')}</span>
                  )}
                  {t.files.slice(0, 2).map((f) => (
                    <span key={f} className="chip tone-neutral font-mono max-w-[120px] truncate" title={f}>
                      {f.split('/').pop()}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex gap-1.5">
        <select
          value={owner}
          onChange={(e) => setOwner(e.target.value)}
          className="select h-7 text-xs font-mono px-1.5 shrink-0"
        >
          {(nonHuman.length > 0 ? nonHuman : ['codex']).map((p) => (
            <option key={p} value={p}>
              @{p}
            </option>
          ))}
        </select>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') void addTask();
          }}
          placeholder="新增 DAG 子任务..."
          className="input h-7 text-xs flex-1 min-w-0"
        />
        <button type="button" onClick={() => void addTask()} className="btn btn-primary btn-sm shrink-0">
          <Plus className="w-3 h-3" />
        </button>
      </div>
    </section>
  );
}

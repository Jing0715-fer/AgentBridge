import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

interface CheckpointSummary {
  id: string;
  label: string;
  round: number;
  createdAt: string;
  gitHead?: string | null;
}

export function CheckpointDrawer({
  sessionId,
  currentRound,
}: {
  sessionId: string;
  currentRound: number;
}) {
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const pushToast = useAppStore((s) => s.pushToast);
  const [checkpoints, setCheckpoints] = useState<CheckpointSummary[]>([]);
  const [cpBusy, setCpBusy] = useState(false);

  const loadCheckpoints = useCallback(async () => {
    try {
      const data = await apiFetch<{ checkpoints: CheckpointSummary[] }>(
        `/api/sessions/${sessionId}/checkpoints`
      );
      setCheckpoints(data.checkpoints || []);
    } catch {
      setCheckpoints([]);
    }
  }, [sessionId]);

  useEffect(() => {
    void loadCheckpoints();
  }, [loadCheckpoints]);

  const handleCreate = async () => {
    if (cpBusy) return;
    setCpBusy(true);
    try {
      await apiFetch(`/api/sessions/${sessionId}/checkpoint`, {
        method: 'POST',
        body: JSON.stringify({ label: `Manual R${currentRound}` }),
      });
      pushToast({ level: 'success', message: '已保存会话检查点' });
      await loadCheckpoints();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '保存检查点失败' });
    } finally {
      setCpBusy(false);
    }
  };

  const handleResume = async (checkpointId: string) => {
    if (cpBusy) return;
    setCpBusy(true);
    try {
      await apiFetch(`/api/sessions/${sessionId}/resume-checkpoint`, {
        method: 'POST',
        body: JSON.stringify({ checkpointId }),
      });
      pushToast({ level: 'success', message: '已回滚并恢复到指定检查点' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '恢复检查点失败' });
    } finally {
      setCpBusy(false);
    }
  };

  const handleFork = async (checkpointId: string) => {
    if (cpBusy) return;
    setCpBusy(true);
    try {
      const res = await apiFetch<{ forkedSession: { id: string; title: string } }>(
        `/api/sessions/${sessionId}/fork-checkpoint`,
        {
          method: 'POST',
          body: JSON.stringify({ checkpointId }),
        }
      );
      pushToast({ level: 'success', message: `已分叉新会话：${res.forkedSession.title}` });
      setActiveSessionId(res.forkedSession.id);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Fork 会话失败' });
    } finally {
      setCpBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-line bg-canvas/70 p-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs font-medium text-fg-2">检查点时间轴 ({checkpoints.length})</span>
        <button
          type="button"
          disabled={cpBusy}
          onClick={() => void handleCreate()}
          className="btn btn-secondary btn-xs"
        >
          {cpBusy ? '处理中...' : '+ 打点'}
        </button>
      </div>
      {checkpoints.length === 0 ? (
        <div className="text-2xs text-fg-faint">暂无检查点（执行轮次时会自动打点）</div>
      ) : (
        <div className="space-y-1.5 max-h-40 overflow-y-auto">
          {checkpoints.slice(0, 6).map((cp) => (
            <div
              key={cp.id}
              className="flex items-center justify-between gap-1.5 rounded bg-elevated px-2 py-1.5 text-2xs"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-fg">{cp.label}</div>
                <div className="font-mono text-fg-faint">
                  R{cp.round}
                  {cp.gitHead ? ` · ${cp.gitHead.slice(0, 7)}` : ''}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={cpBusy}
                  onClick={() => void handleResume(cp.id)}
                  className="px-1.5 py-0.5 rounded bg-surface hover:bg-hover text-fg-2 cursor-pointer"
                  title="回滚并恢复到此检查点"
                >
                  恢复
                </button>
                <button
                  type="button"
                  disabled={cpBusy}
                  onClick={() => void handleFork(cp.id)}
                  className="px-1.5 py-0.5 rounded bg-accent/15 hover:bg-accent/25 text-accent-text cursor-pointer"
                  title="从此检查点分叉新会话"
                >
                  Fork
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export function DeliveryStatusBar({ sessionId }: { sessionId: string | null }) {
  const activeTurns = useAppStore((s) => s.activeTurns);
  const streamBuffers = useAppStore((s) => s.streamBuffers);
  const agents = useAppStore((s) => s.agents);
  const pushToast = useAppStore((s) => s.pushToast);

  const relevant = activeTurns.filter((t) => !sessionId || !t.sessionId || t.sessionId === sessionId);
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => {
    if (relevant.length === 0) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [relevant.length]);

  if (relevant.length === 0) return null;

  const handleAbort = async (turnId: string) => {
    try {
      await apiFetch(`/api/turns/${turnId}/abort`, { method: 'POST' });
      pushToast({ level: 'warn', message: '已发送中止信号，正在终止子进程树...' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '中止失败' });
    }
  };

  const handleAbortAll = async () => {
    if (!sessionId) return;
    try {
      await apiFetch(`/api/sessions/${sessionId}/abort`, { method: 'POST' });
      pushToast({ level: 'warn', message: '已中止当前会话全部在途进程' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '中止失败' });
    }
  };

  return (
    <div className="shrink-0 border-b border-line bg-surface/70 px-4 sm:px-6 py-2.5">
      <div className="max-w-3xl mx-auto space-y-2">
        {relevant.length > 1 && sessionId && (
          <div className="flex items-center justify-between text-xs text-fg-muted">
            <span className="tabular-nums">当前并发执行中：{relevant.length} 个任务</span>
            <button type="button" onClick={() => void handleAbortAll()} className="btn btn-danger btn-sm h-6 px-2 text-2xs">
              <Square className="w-2.5 h-2.5 fill-current" /> 全部中止
            </button>
          </div>
        )}
        {relevant.map((turn) => {
          const ag = agents.find((a) => a.id === turn.agentId);
          const color = ag?.color || 'var(--accent)';
          const elapsedSec = Math.max(0, Math.floor((nowMs - new Date(turn.startedAt).getTime()) / 1000));
          const mm = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
          const ss = String(elapsedSec % 60).padStart(2, '0');
          const liveText = streamBuffers[turn.turnId] || turn.streamPreview;

          return (
            <div key={turn.turnId} className="relative overflow-hidden card px-3.5 py-2.5">
              <div
                aria-hidden="true"
                className="absolute inset-x-0 top-0 h-[2px] shimmer-bar"
                style={{
                  backgroundImage: `linear-gradient(90deg, transparent 0%, ${color} 50%, transparent 100%)`,
                }}
              />
              <div className="flex items-center justify-between gap-2 text-ui">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2 h-2 rounded-full shrink-0 animate-pulse"
                    style={{
                      backgroundColor: color,
                      boxShadow: `0 0 0 3px color-mix(in oklab, ${color} 24%, transparent)`,
                    }}
                  />
                  <span className="font-mono text-xs font-semibold shrink-0" style={{ color }}>
                    @{turn.agentId}
                  </span>
                  <span className="truncate text-xs text-fg-2">{turn.statusText}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-mono text-xs tabular-nums text-fg-muted">
                    {mm}:{ss}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleAbort(turn.turnId)}
                    className="btn btn-danger btn-sm h-6 px-2 text-2xs"
                  >
                    <Square className="w-2.5 h-2.5 fill-current" /> 中止
                  </button>
                </div>
              </div>
              {liveText && (
                <div className="relative mt-2">
                  <pre className="max-h-28 overflow-y-auto rounded-lg border border-line bg-canvas p-2.5 font-mono text-xs text-fg-2 whitespace-pre-wrap leading-relaxed">
                    {liveText.slice(-800)}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

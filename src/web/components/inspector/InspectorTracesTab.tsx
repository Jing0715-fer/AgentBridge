import { GitCommitVertical } from 'lucide-react';
import type { Session, StateTransition, TraceEvent } from '@shared/schemas';
import { CheckpointDrawer } from '@web/components/CheckpointDrawer';
import { formatTimeShort } from '@web/utils/markdown';

export function InspectorTracesTab({
  activeSession,
  traces,
  stateTransitions,
}: {
  activeSession: Session | null;
  traces: TraceEvent[];
  stateTransitions: StateTransition[];
}) {
  return (
    <div className="space-y-2.5">
      {activeSession && (
        <>
          <div className="flex items-center justify-between rounded-lg border border-line bg-canvas/70 px-2.5 py-2">
            <span className="text-2xs text-fg-muted">离线时间轴复盘</span>
            <a
              href={`/api/sessions/${activeSession.id}/replay.html`}
              target="_blank"
              rel="noreferrer"
              className="text-2xs font-medium text-accent-text hover:underline"
            >
              打开回放报告 (HTML) →
            </a>
          </div>
          <CheckpointDrawer sessionId={activeSession.id} currentRound={activeSession.currentRound ?? 0} />

          {/* M10: State Machine Transitions Timeline */}
          {stateTransitions.length > 0 && (
            <section className="card p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 section-label">
                  <GitCommitVertical className="w-3.5 h-3.5 text-accent-text" />
                  <span>状态机跃迁时间轴</span>
                </div>
                <span className="chip tone-neutral font-mono tabular-nums">{stateTransitions.length}</span>
              </div>
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-0.5">
                {stateTransitions
                  .slice(-12)
                  .reverse()
                  .map((tr) => {
                    const tone =
                      tr.toStatus === 'completed'
                        ? 'tone-success'
                        : tr.toStatus === 'awaiting_approval' || tr.toStatus === 'paused'
                          ? 'tone-warning'
                          : tr.toStatus === 'stopped'
                            ? 'tone-danger'
                            : 'tone-info';
                    return (
                      <div key={tr.id} className="rounded-lg bg-elevated px-2.5 py-1.5 text-xs space-y-0.5">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="font-mono text-2xs text-fg-2 truncate">
                            {tr.fromStatus} → <span className={`chip ${tone}`}>{tr.toStatus}</span>
                          </span>
                          <span className="text-2xs font-mono tabular-nums text-fg-faint shrink-0">
                            R{tr.round}/{tr.maxRounds}
                          </span>
                        </div>
                        <div className="text-2xs text-fg-muted leading-snug break-words">{tr.reason}</div>
                        <div className="text-2xs font-mono tabular-nums text-fg-faint">
                          {formatTimeShort(tr.at)}
                          {tr.speaker ? ` · @${tr.speaker}` : ''}
                        </div>
                      </div>
                    );
                  })}
              </div>
            </section>
          )}
        </>
      )}

      {traces.length === 0 ? (
        <div className="py-12 text-center text-xs text-fg-muted">暂无追踪事件</div>
      ) : (
        traces.slice(0, 80).map((tr) => {
          const dot =
            tr.level === 'error'
              ? 'bg-danger'
              : tr.level === 'warn'
                ? 'bg-warning'
                : /完成|PASS|已执行/.test(tr.summary)
                  ? 'bg-success'
                  : 'bg-accent';
          return (
            <div
              key={tr.id}
              className="flex items-start gap-2.5 rounded-lg border border-line bg-canvas/70 px-2.5 py-2"
            >
              <span className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${dot}`} />
              <div className="min-w-0 flex-1">
                <div className="text-xs text-fg leading-snug break-words">{tr.summary}</div>
                <div className="mt-1 text-2xs font-mono tabular-nums text-fg-faint">
                  {formatTimeShort(tr.timestamp)}
                  {tr.targetId ? ` · → ${tr.targetId}` : ''}
                </div>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

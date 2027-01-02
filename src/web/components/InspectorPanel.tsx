import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { BookMarked, Bot, ClipboardList, History } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import type { BlackboardPayload } from './inspector/InspectorBlackboardTab';
import { InspectorTracesTab } from './inspector/InspectorTracesTab';

const InspectorBlackboardTab = lazy(() =>
  import('./inspector/InspectorBlackboardTab').then((m) => ({ default: m.InspectorBlackboardTab }))
);
const InspectorAgentsTab = lazy(() =>
  import('./inspector/InspectorAgentsTab').then((m) => ({ default: m.InspectorAgentsTab }))
);
const ReplayDiffDrawer = lazy(() =>
  import('./ReplayDiffDrawer').then((m) => ({ default: m.ReplayDiffDrawer }))
);

export function InspectorPanel() {
  const open = useAppStore((s) => s.inspectorOpen);
  const tab = useAppStore((s) => s.inspectorTab);
  const openInspectorTab = useAppStore((s) => s.openInspectorTab);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const sessions = useAppStore((s) => s.sessions);
  const traces = useAppStore((s) => s.traces);
  const agents = useAppStore((s) => s.agents);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const [bb, setBb] = useState<BlackboardPayload | null>(null);
  const [replayOpen, setReplayOpen] = useState(false);

  const loadBlackboard = useCallback(async () => {
    if (!activeSessionId) {
      setBb(null);
      return;
    }
    try {
      const data = await apiFetch<BlackboardPayload>(`/api/sessions/${activeSessionId}/blackboard`);
      setBb(data);
    } catch {}
  }, [activeSessionId]);

  useEffect(() => {
    if (open && (tab === 'blackboard' || tab === 'traces')) {
      void loadBlackboard();
    }
  }, [open, tab, activeSessionId, activeSession?.currentRound, activeSession?.status, loadBlackboard]);

  if (!open) return null;

  return (
    <aside className="hidden xl:flex w-[332px] shrink-0 flex-col border-l border-line bg-surface h-full">
      {/* Segmented Control Tab Bar */}
      <div className="p-2.5 border-b border-line">
        <div className="grid grid-cols-3 gap-1 rounded-lg bg-elevated p-1" role="tablist">
          {[
            { id: 'traces' as const, label: '实时追踪', icon: <ClipboardList className="w-3.5 h-3.5" /> },
            { id: 'blackboard' as const, label: '黑板门禁', icon: <BookMarked className="w-3.5 h-3.5" /> },
            { id: 'agents' as const, label: 'Agent', icon: <Bot className="w-3.5 h-3.5" /> },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => openInspectorTab(t.id)}
              className={`flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium transition-all cursor-pointer ${
                tab === t.id ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
              }`}
            >
              <span className={tab === t.id ? 'text-accent-text' : ''}>{t.icon}</span>
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-3 text-ui">
        {tab === 'traces' && (
          <InspectorTracesTab
            activeSession={activeSession}
            traces={traces}
            stateTransitions={bb?.stateTransitions || []}
          />
        )}
        <Suspense fallback={<div className="py-8 text-center text-xs text-fg-muted">加载中...</div>}>
          {tab === 'blackboard' && (
            <InspectorBlackboardTab activeSession={activeSession} bb={bb} onReload={loadBlackboard} />
          )}
          {tab === 'agents' && <InspectorAgentsTab activeSession={activeSession} agents={agents} />}
        </Suspense>
      </div>
      {activeSessionId && (
        <div className="px-3 py-2 border-t border-line flex items-center justify-between bg-elevated/40">
          <span className="text-[11px] text-fg-muted">确定性回放与差异对比</span>
          <button
            type="button"
            onClick={() => setReplayOpen(true)}
            className="btn btn-secondary h-7 px-2.5 text-xs flex items-center gap-1"
          >
            <History className="w-3.5 h-3.5" />
            <span>Replay Diff</span>
          </button>
        </div>
      )}
      {replayOpen && activeSessionId && (
        <Suspense fallback={null}>
          <ReplayDiffDrawer sessionId={activeSessionId} onClose={() => setReplayOpen(false)} />
        </Suspense>
      )}
    </aside>
  );
}

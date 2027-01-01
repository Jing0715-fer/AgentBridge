import { Suspense, lazy, useMemo, useState } from 'react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { ChatHeaderStrip } from './chat/ChatHeaderStrip';
import { ComposerDock } from './chat/ComposerDock';
import { DeliveryStatusBar } from './chat/DeliveryStatusBar';
import { MessageTimeline } from './chat/MessageTimeline';

const DeliveryModal = lazy(() =>
  import('./chat/DeliveryModal').then((m) => ({ default: m.DeliveryModal }))
);

export function ChatView() {
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const messages = useAppStore((s) => s.messages);
  const agents = useAppStore((s) => s.agents);
  const writes = useAppStore((s) => s.writes);
  const config = useAppStore((s) => s.config);
  const inspectorOpen = useAppStore((s) => s.inspectorOpen);
  const setInspectorOpen = useAppStore((s) => s.setInspectorOpen);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const setHtmlPreviewCode = useAppStore((s) => s.setHtmlPreviewCode);
  const setView = useAppStore((s) => s.setView);
  const pushToast = useAppStore((s) => s.pushToast);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const sessionMessages = useMemo(
    () => (activeSession ? messages.filter((m) => m.sessionId === activeSession.id) : []),
    [messages, activeSession]
  );

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const [input, setInput] = useState('');
  const [senderId, setSenderId] = useState('you');
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [provisioningWorktree, setProvisioningWorktree] = useState(false);
  const [deliverModal, setDeliverModal] = useState<{ open: boolean; tab: 'deliver' | 'worktree' }>({
    open: false,
    tab: 'deliver',
  });

  const sendMessage = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || sending) return;
    setSending(true);
    try {
      let targetSessionId = activeSession?.id ?? null;
      if (!targetSessionId) {
        const created = await apiFetch<{ id: string }>('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({
            firstMessage: text,
            goal: text.slice(0, 200),
            participants: ['gemini', 'codex', 'workbuddy'],
            sessionMode: 'multi_agent',
            executionEngine: 'autonomous',
          }),
        });
        targetSessionId = created.id;
        setActiveSessionId(created.id);
      }

      await apiFetch('/api/messages', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: targetSessionId,
          channelId: activeSession?.channelId || 'general-hub',
          senderId,
          content: text,
          payload: attachedFiles.length > 0 ? { files: attachedFiles } : null,
        }),
      });
      setInput('');
      setAttachedFiles([]);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '发送失败' });
    } finally {
      setSending(false);
    }
  };

  const sessionAction = async (action: 'start' | 'pause' | 'resume' | 'stop' | 'step') => {
    if (!activeSession) return;
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/${action}`, { method: 'POST', body: JSON.stringify({}) });
      const labels: Record<typeof action, string> = {
        start: '已启动自主协作',
        pause: '已暂停会话',
        resume: '已恢复协作',
        stop: '已终止会话并中止在途任务',
        step: '正在单步执行 1 轮',
      };
      pushToast({ level: 'info', message: labels[action] });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '操作失败' });
    }
  };

  const createArena = async () => {
    if (!activeSession) return;
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/arena`, {
        method: 'POST',
        body: JSON.stringify({
          labelA: '红蓝对抗',
          presetA: 'red_blue',
          labelB: '均衡协作',
          presetB: 'balanced',
          isolateWorktrees: true,
        }),
      });
      pushToast({
        level: 'success',
        message: '已创建隔离 A/B 竞技场双分支',
        actionLabel: '查看竞技场',
        onAction: () => setView('arena'),
      });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建竞技场失败' });
    }
  };

  const proposeAdr = async () => {
    if (!activeSession) return;
    try {
      const res = await apiFetch<{ targetPath: string }>(`/api/sessions/${activeSession.id}/propose-adr`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      pushToast({
        level: 'success',
        message: `已生成 ADR 提案: ${res.targetPath.split(/[\\/]/).pop()}`,
        actionLabel: '去审批',
        onAction: () => setView('writes'),
      });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '生成 ADR 失败' });
    }
  };

  const provisionWorktree = async () => {
    if (!activeSession || provisioningWorktree) return;
    setProvisioningWorktree(true);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/worktree/provision`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      pushToast({ level: 'success', message: '已为当前会话派生独立 Git Worktree 沙盒' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Worktree 派生失败' });
    } finally {
      setProvisioningWorktree(false);
    }
  };

  const forkAtMessage = async (messageId: string) => {
    if (!activeSession) return;
    try {
      const res = await apiFetch<{ session: { id: string; title: string } }>(
        `/api/sessions/${activeSession.id}/fork`,
        {
          method: 'POST',
          body: JSON.stringify({ upToMessageId: messageId }),
        }
      );
      setActiveSessionId(res.session.id);
      pushToast({ level: 'success', message: `已从所选消息分叉新会话「${res.session.title}」` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '分叉失败' });
    }
  };

  const isRunning = Boolean(activeSession && ['running', 'waiting_agent', 'verifying'].includes(activeSession.status));

  return (
    <div className="flex-1 flex flex-col min-w-0 h-full bg-canvas">
      <ChatHeaderStrip
        session={activeSession}
        isRunning={isRunning}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => setInspectorOpen(!inspectorOpen)}
        onEditSession={(s) => openSessionModal(s)}
        onSessionAction={(act) => void sessionAction(act)}
        onCreateArena={() => void createArena()}
        onProposeAdr={() => void proposeAdr()}
        onProvisionWorktree={() => void provisionWorktree()}
        onOpenDeliver={(tab = 'deliver') => setDeliverModal({ open: true, tab })}
        provisioningWorktree={provisioningWorktree}
      />

      <DeliveryStatusBar sessionId={activeSession?.id ?? null} />

      <MessageTimeline
        session={activeSession}
        messages={sessionMessages}
        agentMap={agentMap}
        writes={writes}
        onSelectTemplate={(prompt) => setInput(prompt)}
        onPreviewHtml={(code) => setHtmlPreviewCode(code)}
        onOpenWrites={() => setView('writes')}
        onCopy={(text) => {
          void navigator.clipboard.writeText(text);
          pushToast({ level: 'success', message: '已复制到剪贴板' });
        }}
        onForkAtMessage={(mid) => void forkAtMessage(mid)}
        onOpenDeliver={(tab = 'deliver') => setDeliverModal({ open: true, tab })}
      />

      <ComposerDock
        agents={agents}
        input={input}
        onInputChange={setInput}
        senderId={senderId}
        onSenderChange={setSenderId}
        attachedFiles={attachedFiles}
        onToggleFile={(p) =>
          setAttachedFiles((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]))
        }
        onRemoveFile={(p) => setAttachedFiles((prev) => prev.filter((x) => x !== p))}
        initialWorkspaceDir={activeSession?.workspaceDir || config?.writePolicy.defaultWorkspace || ''}
        sending={sending}
        onSend={() => void sendMessage()}
      />

      {deliverModal.open && (
        <Suspense fallback={null}>
          <DeliveryModal
            open={deliverModal.open}
            initialTab={deliverModal.tab}
            session={activeSession}
            onClose={() => setDeliverModal((prev) => ({ ...prev, open: false }))}
          />
        </Suspense>
      )}
    </div>
  );
}

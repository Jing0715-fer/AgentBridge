import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { Compass, Zap } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { ChatHeaderStrip } from './chat/ChatHeaderStrip';
import { ComposerDock, type ComposerSkillHint, type UploadedImageItem } from './chat/ComposerDock';
import { DeliveryStatusBar } from './chat/DeliveryStatusBar';
import { MessageTimeline } from './chat/MessageTimeline';

const DeliveryModal = lazy(() =>
  import('./chat/DeliveryModal').then((m) => ({ default: m.DeliveryModal }))
);
const OnboardingWizard = lazy(() =>
  import('./OnboardingWizard').then((m) => ({ default: m.OnboardingWizard }))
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
  const [attachedImages, setAttachedImages] = useState<UploadedImageItem[]>([]);
  const [uploadingImages, setUploadingImages] = useState(false);
  const [skills, setSkills] = useState<ComposerSkillHint[]>([]);
  const [steerInput, setSteerInput] = useState('');
  const [steerTarget, setSteerTarget] = useState('');
  const [pendingSteers, setPendingSteers] = useState<Array<{ id: string; instruction: string; mode: string }>>([]);
  const [sending, setSending] = useState(false);
  const [provisioningWorktree, setProvisioningWorktree] = useState(false);
  const [deliverModal, setDeliverModal] = useState<{ open: boolean; tab: 'deliver' | 'worktree' }>({
    open: false,
    tab: 'deliver',
  });

  useEffect(() => {
    const repoDir = activeSession?.workspaceDir || config?.writePolicy.defaultWorkspace || '';
    const q = repoDir ? `?repoDir=${encodeURIComponent(repoDir)}` : '';
    apiFetch<{ skills?: ComposerSkillHint[] }>(`/api/skills${q}`)
      .then((res) => setSkills(res.skills || []))
      .catch(() => {});
  }, [activeSession?.workspaceDir, config?.writePolicy.defaultWorkspace]);

  const uploadImages = async (files: File[]) => {
    if (files.length === 0) return;
    setUploadingImages(true);
    try {
      const uploaded: UploadedImageItem[] = [];
      for (const file of files.slice(0, 4)) {
        const fd = new FormData();
        fd.append('file', file, file.name || 'screenshot.png');
        if (activeSession?.id) fd.append('sessionId', activeSession.id);
        const res = await apiFetch<UploadedImageItem>('/api/attachments', {
          method: 'POST',
          body: fd,
        });
        uploaded.push(res);
      }
      setAttachedImages((prev) => {
        const map = new Map(prev.map((x) => [x.id, x]));
        for (const item of uploaded) map.set(item.id, item);
        return Array.from(map.values());
      });
      pushToast({ level: 'success', message: `已上传 ${uploaded.length} 张截图` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '图片上传失败' });
    } finally {
      setUploadingImages(false);
    }
  };

  const sendMessage = async (overrideText?: string) => {
    const rawText = (overrideText ?? input).trim();
    const text = rawText || (attachedImages.length > 0 ? '请结合附图分析问题。' : '');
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

      const payload: Record<string, unknown> = {};
      if (attachedFiles.length > 0) payload.files = attachedFiles;
      if (attachedImages.length > 0) {
        payload.attachments = attachedImages.map((img) => ({
          id: img.id,
          fileName: img.fileName,
          mimeType: img.mimeType,
          sizeBytes: img.sizeBytes,
          url: img.url,
        }));
      }

      await apiFetch('/api/messages', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: targetSessionId,
          channelId: activeSession?.channelId || 'general-hub',
          senderId,
          content: text,
          payload: Object.keys(payload).length > 0 ? payload : null,
        }),
      });
      setInput('');
      setAttachedFiles([]);
      setAttachedImages([]);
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

  useEffect(() => {
    if (!activeSession || !isRunning) {
      setPendingSteers([]);
      return;
    }
    apiFetch<{ pending?: Array<{ id: string; instruction: string; mode: string }> }>(
      `/api/sessions/${activeSession.id}/steer`
    )
      .then((res) => setPendingSteers(res.pending || []))
      .catch(() => {});
  }, [activeSession, isRunning]);

  const submitSteer = async (mode: 'queue_next' | 'interrupt_now') => {
    if (!activeSession || !steerInput.trim()) return;
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/steer`, {
        method: 'POST',
        body: JSON.stringify({
          mode,
          instruction: steerInput.trim(),
          targetAgent: steerTarget || null,
        }),
      });
      setSteerInput('');
      pushToast({
        level: mode === 'interrupt_now' ? 'warn' : 'success',
        message: mode === 'interrupt_now' ? '已紧急打断并带纠偏指令重跑本轮' : '已加入下轮优先纠偏队列',
      });
      const latest = await apiFetch<{ pending?: Array<{ id: string; instruction: string; mode: string }> }>(
        `/api/sessions/${activeSession.id}/steer`
      );
      setPendingSteers(latest.pending || []);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '纠偏发送失败' });
    }
  };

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

      {!activeSession && sessions.length === 0 && (
        <Suspense fallback={null}>
          <OnboardingWizard />
        </Suspense>
      )}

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

      {isRunning && activeSession && (
        <div
          data-testid="live-steering-bar"
          className="shrink-0 px-4 sm:px-6 pt-1"
        >
          <div className="max-w-3xl mx-auto rounded-xl border border-warning/35 bg-warning/[0.06] px-3 py-2 flex items-center gap-2 flex-wrap">
            <Compass className="w-3.5 h-3.5 text-warning shrink-0" />
            <input
              value={steerInput}
              onChange={(e) => setSteerInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitSteer('queue_next');
                }
              }}
              placeholder="运行中热插队纠偏（如：先补边界测试再改路由）..."
              className="input h-7 text-xs flex-1 min-w-[160px]"
            />
            <select
              value={steerTarget}
              onChange={(e) => setSteerTarget(e.target.value)}
              aria-label="指定纠偏对象"
              className="select h-7 text-xs font-mono"
            >
              <option value="">自动路由</option>
              {activeSession.participants
                .filter((p) => p !== 'you')
                .map((p) => (
                  <option key={p} value={p}>
                    @{p}
                  </option>
                ))}
            </select>
            <button
              type="button"
              disabled={!steerInput.trim()}
              onClick={() => void submitSteer('queue_next')}
              className="btn btn-secondary btn-sm h-7"
            >
              下轮插队
            </button>
            <button
              type="button"
              disabled={!steerInput.trim()}
              onClick={() => void submitSteer('interrupt_now')}
              className="btn btn-primary btn-sm h-7"
            >
              <Zap className="w-3 h-3" /> 打断重跑
            </button>
            {pendingSteers.length > 0 && (
              <span className="chip tone-warning font-mono tabular-nums">
                待生效 {pendingSteers.length}
              </span>
            )}
          </div>
        </div>
      )}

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
        attachedImages={attachedImages}
        onUploadImages={(files) => void uploadImages(files)}
        onRemoveImage={(id) => setAttachedImages((prev) => prev.filter((x) => x.id !== id))}
        uploadingImages={uploadingImages}
        skills={skills}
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

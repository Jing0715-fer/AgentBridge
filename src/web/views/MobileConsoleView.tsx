import { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarClock, ImagePlus, Monitor, Moon, Pause, Play, Sun } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { MobileApprovalsTab, type PendingWorkflowGateItem } from '@web/components/mobile/MobileApprovalsTab';
import { MobileControlSheet } from '@web/components/mobile/MobileControlSheet';
import { MobileDeliveriesTab, type MobileDeliveryQueueEntry } from '@web/components/mobile/MobileDeliveriesTab';
import { useAppStore } from '@web/store/useAppStore';

/**
 * Unified Responsive Mobile Command Center (`/mobile`):
 * Covers Write/Plan/Workflow/Delivery approvals, Live Steering, Quick Launch, and Schedule ops
 * while keeping strict 0px horizontal overflow across empty and populated viewports.
 */
export function MobileConsoleView() {
  const writes = useAppStore((s) => s.writes);
  const sessions = useAppStore((s) => s.sessions);
  const sseStatus = useAppStore((s) => s.sseStatus);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const setView = useAppStore((s) => s.setView);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<'writes' | 'deliveries' | 'control' | 'digests'>('writes');
  const [queue, setQueue] = useState<MobileDeliveryQueueEntry[]>([]);
  const [workflowGates, setWorkflowGates] = useState<PendingWorkflowGateItem[]>([]);
  const [loadingQueue, setLoadingQueue] = useState(false);
  const [govSummary, setGovSummary] = useState<{ usd: number; backups: number; failedHooks: number } | null>(null);
  const [schedList, setSchedList] = useState<
    Array<{ id: string; name: string; enabled: boolean; jobType: string; lastStatus: string | null }>
  >([]);
  const [schedSummary, setSchedSummary] = useState<{ enabled: number; pausedByBreaker: number }>({ enabled: 0, pausedByBreaker: 0 });
  const [schedExpanded, setSchedExpanded] = useState(false);

  const pendingWrites = useMemo(() => writes.filter((w) => w.status === 'pending' || w.status === 'failed'), [writes]);
  const planGateSessions = useMemo(() => sessions.filter((s) => s.status === 'awaiting_approval' && s.pendingPlan), [sessions]);
  const recentApplied = useMemo(
    () => writes.filter((w) => (w.status === 'approved' || w.status === 'auto_approved') && !w.rolledBackAt).slice(0, 10),
    [writes]
  );

  const loadDeliveryQueue = useCallback(async () => {
    setLoadingQueue(true);
    try {
      const [res, wfRuns, ca, dbh, deliv, sched] = await Promise.all([
        apiFetch<{ queue: MobileDeliveryQueueEntry[] }>('/api/control-plane/delivery-queue'),
        apiFetch<{
          runs?: Array<{
            run: { id: string; workflowName: string; status: string; inputPrompt: string; updatedAt: string };
            stages: Array<{ stageName: string; status: string }>;
          }>;
        }>('/api/workflows/runs?limit=20').catch(() => null),
        apiFetch<{ totalEstimatedUsd?: number }>('/api/benchmarks/cost-attribution').catch(() => null),
        apiFetch<{ backupCount?: number }>('/api/ops/db/health').catch(() => null),
        apiFetch<{ deliveries?: Array<{ ok: boolean; dryRun: boolean }> }>('/api/control-plane/outbound-webhooks/deliveries?limit=20').catch(() => null),
        apiFetch<{
          schedules?: Array<{ id: string; name: string; enabled: boolean; jobType: string; lastStatus: string | null }>;
          summary?: { enabled: number; pausedByBreaker: number };
        }>('/api/control-plane/schedules').catch(() => null),
      ]);
      setQueue(res.queue || []);
      const gates: PendingWorkflowGateItem[] = (wfRuns?.runs || [])
        .filter((r) => r.run.status === 'awaiting_gate')
        .map((r) => ({
          runId: r.run.id,
          workflowName: r.run.workflowName,
          stageTitle: r.stages.find((st) => st.status === 'awaiting_gate')?.stageName || '人工门禁',
          input: r.run.inputPrompt,
          updatedAt: r.run.updatedAt,
        }));
      setWorkflowGates(gates);
      setGovSummary({
        usd: Number(ca?.totalEstimatedUsd || 0),
        backups: Number(dbh?.backupCount || 0),
        failedHooks: (deliv?.deliveries || []).filter((d) => !d.ok && !d.dryRun).length,
      });
      if (sched) {
        setSchedList(sched.schedules || []);
        if (sched.summary) {
          setSchedSummary({ enabled: Number(sched.summary.enabled || 0), pausedByBreaker: Number(sched.summary.pausedByBreaker || 0) });
        }
      }
    } catch {
      // ignore transient network errors
    } finally {
      setLoadingQueue(false);
    }
  }, []);

  useEffect(() => {
    void loadDeliveryQueue();
  }, [loadDeliveryQueue, sessions.length]);

  const sseDot =
    sseStatus === 'connected'
      ? 'bg-success shadow-[0_0_0_3px_color-mix(in_oklab,var(--success)_22%,transparent)]'
      : sseStatus === 'reconnecting'
        ? 'bg-warning animate-pulse'
        : 'bg-danger';

  const approvalsCount = pendingWrites.length + planGateSessions.length + workflowGates.length;
  const activeCtrlCount = sessions.filter((s) => ['running', 'waiting_agent', 'verifying', 'paused'].includes(s.status)).length;

  const onUploadImage = async (file: File | undefined) => {
    if (!file) return;
    try {
      const fd = new FormData();
      fd.append('file', file, file.name || 'mobile-capture.png');
      const targetSess = sessions[0];
      if (targetSess) fd.append('sessionId', targetSess.id);
      const att = await apiFetch<{ id: string; fileName: string; mimeType: string; sizeBytes: number; url: string }>(
        '/api/attachments',
        { method: 'POST', body: fd }
      );
      if (targetSess) {
        await apiFetch('/api/messages', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: targetSess.id,
            channelId: targetSess.channelId,
            senderId: 'you',
            content: `[移动端上传截图] 请结合附图 ${att.fileName} 排查问题。`,
            payload: { attachments: [att] },
          }),
        });
        pushToast({ level: 'success', message: `已将截图发送至「${targetSess.title}」` });
      } else {
        pushToast({ level: 'success', message: `截图已上传 (${att.id})` });
      }
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '上传失败' });
    }
  };

  return (
    <div data-testid="mobile-console" className="min-h-screen flex flex-col bg-canvas text-fg">
      <header data-testid="mobile-header" className="sticky top-0 z-20 flex items-center justify-between px-4 h-13 border-b border-line bg-surface/85 backdrop-blur-xl">
        <div className="flex items-center gap-2.5 min-w-0">
          <img src="/logo.png" alt="AgentBridge" className="w-6 h-6 rounded-md ring-1 ring-inset ring-white/10 shrink-0" />
          <span className="text-sm font-semibold tracking-tight text-fg truncate">移动指挥台</span>
          <span data-testid="mobile-sse-dot" data-sse-status={sseStatus} className={`w-2 h-2 rounded-full shrink-0 ${sseDot}`} />
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <label data-testid="mobile-upload-image" title="上传截图到最新会话" className="btn btn-secondary btn-icon h-9 w-9 cursor-pointer">
            <ImagePlus className="w-4 h-4" />
            <input type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void onUploadImage(f); }} />
          </label>
          <button type="button" data-testid="mobile-theme-toggle" onClick={toggleTheme} aria-label="切换主题" className="btn btn-secondary btn-icon h-9 w-9">
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button type="button" data-testid="mobile-switch-desktop" onClick={() => { try { window.history.replaceState(null, '', '/'); } catch {} setView('chat'); }} className="btn btn-secondary h-9 px-3">
            <Monitor className="w-3.5 h-3.5" /> 完整版
          </button>
        </div>
      </header>

      {govSummary && (
        <div data-testid="mobile-governance-strip" className="px-3 py-2 border-b border-line bg-surface/40 text-2xs text-fg-muted space-y-2">
          <div className="max-w-2xl mx-auto flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums min-w-0">
            <span className="truncate min-w-0">FinOps ${govSummary.usd.toFixed(4)}</span>
            <span className="truncate min-w-0">快照 {govSummary.backups}</span>
            <span className={`truncate min-w-0 ${govSummary.failedHooks > 0 ? 'text-danger' : 'text-fg-muted'}`}>Hook 异常 {govSummary.failedHooks}</span>
            <button
              type="button"
              data-testid="mobile-schedules-pill"
              onClick={() => setSchedExpanded((v) => !v)}
              className={`chip min-w-0 max-w-full truncate cursor-pointer ${schedSummary.pausedByBreaker > 0 ? 'tone-danger' : 'tone-accent'}`}
            >
              <CalendarClock className="w-3 h-3 shrink-0" />
              <span className="truncate">活跃 {schedSummary.enabled} · 熔断 {schedSummary.pausedByBreaker}</span>
            </button>
          </div>
          {schedExpanded && (
            <div className="max-w-2xl mx-auto space-y-1.5 pt-1 border-t border-line">
              {schedList.length === 0 ? (
                <div className="text-2xs text-fg-muted text-center py-1">暂无定时任务</div>
              ) : (
                schedList.slice(0, 8).map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2 rounded-lg bg-elevated px-2.5 py-1.5 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-sans font-medium text-fg truncate">{s.name}</div>
                      <div className="text-2xs font-mono text-fg-faint truncate">{s.jobType} · {s.lastStatus || (s.enabled ? '就绪' : '已暂停')}</div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void apiFetch(`/api/control-plane/schedules/${s.id}/run`, { method: 'POST', body: '{}' }).then(() => { pushToast({ level: 'success', message: `已触发 ${s.name}` }); return loadDeliveryQueue(); })}
                        aria-label="立即运行"
                        className="btn btn-secondary btn-sm h-7 px-2"
                      >
                        <Play className="w-3 h-3 fill-current" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void apiFetch(`/api/control-plane/schedules/${s.id}/toggle`, { method: 'POST', body: '{}' }).then(loadDeliveryQueue)}
                        aria-label={s.enabled ? '暂停任务' : '恢复任务'}
                        className="btn btn-secondary btn-sm h-7 px-2"
                      >
                        {s.enabled ? <Pause className="w-3 h-3 text-warning" /> : <Play className="w-3 h-3 text-success" />}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      <div className="p-3 border-b border-line bg-surface/60">
        <div role="tablist" aria-label="移动审批台导航" data-testid="mobile-tablist" className="grid grid-cols-4 gap-1 rounded-xl bg-elevated p-1 max-w-2xl mx-auto">
          <button type="button" role="tab" aria-selected={tab === 'writes'} data-testid="mobile-tab-writes" onClick={() => setTab('writes')} className={`h-9 rounded-lg text-xs font-medium transition-all tabular-nums truncate px-1 ${tab === 'writes' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'}`}>
            审批 ({approvalsCount})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'deliveries'} data-testid="mobile-tab-deliveries" onClick={() => { setTab('deliveries'); void loadDeliveryQueue(); }} className={`h-9 rounded-lg text-xs font-medium transition-all tabular-nums truncate px-1 ${tab === 'deliveries' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'}`}>
            交付 ({queue.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'control'} data-testid="mobile-tab-control" onClick={() => setTab('control')} className={`h-9 rounded-lg text-xs font-medium transition-all tabular-nums truncate px-1 ${tab === 'control' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'}`}>
            控制 ({activeCtrlCount})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'digests'} data-testid="mobile-tab-digests" onClick={() => setTab('digests')} className={`h-9 rounded-lg text-xs font-medium transition-all tabular-nums truncate px-1 ${tab === 'digests' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'}`}>
            结论 ({sessions.filter((s) => s.digest).length})
          </button>
        </div>
      </div>

      <main data-testid="mobile-main" className="flex-1 p-3.5 space-y-3.5 max-w-2xl w-full mx-auto min-w-0">
        {tab === 'writes' && (
          <MobileApprovalsTab
            pendingWrites={pendingWrites}
            recentApplied={recentApplied}
            planGateSessions={planGateSessions}
            workflowGates={workflowGates}
            onReload={loadDeliveryQueue}
          />
        )}
        {tab === 'deliveries' && (
          <MobileDeliveriesTab queue={queue} loadingQueue={loadingQueue} onReload={loadDeliveryQueue} />
        )}
        {(tab === 'control' || tab === 'digests') && (
          <MobileControlSheet mode={tab} sessions={sessions} onReload={loadDeliveryQueue} />
        )}
      </main>
    </div>
  );
}

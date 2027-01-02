import { create } from 'zustand';
import type {
  ActiveTurn,
  Agent,
  BehaviorEvent,
  Channel,
  ControlPlaneEvent,
  DeliveryRecord,
  LedgerEntry,
  Message,
  PublicHubConfig,
  RegisteredWorkspace,
  Session,
  SessionTask,
  TraceEvent,
  TriggerRule,
  Watchdog,
  WriteProposal,
} from '@shared/schemas';
import { apiFetch, bootstrapLocalAuth } from '@web/api/client';
import {
  isDesktopNotifyEnabled,
  sendDesktopNotification,
  setDesktopNotifyEnabled,
  syncDocumentTitleBadge,
} from '@web/utils/desktop-notify';

export type AppView = 'chat' | 'writes' | 'arena' | 'watchdogs' | 'monitor' | 'history' | 'prompts' | 'mobile';
export type InspectorTab = 'traces' | 'blackboard' | 'agents';
export type SseStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export interface ToastItem {
  id: string;
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

export interface ConfirmOptions {
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
}

export interface ArenaBranchStats {
  status: string;
  rounds: number;
  maxRounds: number;
  agentReplies: number;
  totalDurationMs: number;
  verificationPassed: number;
  verificationTotal: number;
}

export interface ArenaComparisonItem {
  id: string;
  sourceSessionId: string;
  goal: string;
  branchASessionId: string;
  branchALabel: string;
  branchBSessionId: string;
  branchBLabel: string;
  winner: 'A' | 'B' | 'tie' | null;
  notes: string;
  createdAt: string;
  updatedAt: string;
  statsA: ArenaBranchStats | null;
  statsB: ArenaBranchStats | null;
}

interface AppState {
  initialized: boolean;
  authenticated: boolean;
  loopback: boolean;
  theme: 'dark' | 'light';
  view: AppView;
  sidebarOpen: boolean;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  commandPaletteOpen: boolean;
  settingsOpen: boolean;
  pairingModalOpen: boolean;
  sessionModalState: { open: boolean; editing: Session | null };
  htmlPreviewCode: string | null;
  sseStatus: SseStatus;
  bootId: string | null;

  config: PublicHubConfig | null;
  channels: Channel[];
  sessions: Session[];
  activeSessionId: string | null;
  workspaceFilter: string;
  agents: Agent[];
  messages: Message[];
  writes: WriteProposal[];
  ledger: LedgerEntry[];
  arenas: ArenaComparisonItem[];
  watchdogs: Watchdog[];
  registeredWorkspaces: RegisteredWorkspace[];
  triggerRules: TriggerRule[];
  controlPlaneEvents: ControlPlaneEvent[];
  deliveryRecords: DeliveryRecord[];
  traces: TraceEvent[];
  behaviors: BehaviorEvent[];
  activeTurns: ActiveTurn[];
  streamBuffers: Record<string, string>;
  verifyStreamLogs: Record<string, string>;
  sessionTasks: Record<string, SessionTask[]>;
  promptTemplates: Array<{ id: string; title: string; category: string; preset: string; prompt: string }>;

  toasts: ToastItem[];
  confirmDialog: ConfirmOptions | null;
  pendingApprovalsCount: number;
  desktopNotifyEnabled: boolean;

  // Actions
  init: () => Promise<void>;
  refreshState: () => Promise<void>;
  refreshApprovalsCount: () => Promise<void>;
  toggleDesktopNotify: () => Promise<void>;
  connectSse: () => void;
  setAuthenticated: (ok: boolean) => void;
  toggleTheme: () => void;
  setView: (v: AppView) => void;
  setSidebarOpen: (open: boolean) => void;
  setInspectorOpen: (open: boolean) => void;
  openInspectorTab: (tab: InspectorTab) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setPairingModalOpen: (open: boolean) => void;
  openSessionModal: (editing: Session | null) => void;
  closeSessionModal: () => void;
  setHtmlPreviewCode: (code: string | null) => void;
  setActiveSessionId: (id: string | null) => void;
  setWorkspaceFilter: (ws: string) => void;
  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
  dismissToast: (id: string) => void;
  askConfirm: (opts: ConfirmOptions) => void;
  closeConfirm: () => void;
}

let activeEventSource: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function detectInitialTheme(): 'dark' | 'light' {
  try {
    const saved = localStorage.getItem('agentbridge.theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {}
  return 'dark';
}

function detectInitialView(): AppView {
  if (typeof window !== 'undefined' && window.location.pathname.startsWith('/mobile')) {
    return 'mobile';
  }
  return 'chat';
}

function applyThemeToDom(theme: 'dark' | 'light') {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.classList.add('theme-switching');
    root.setAttribute('data-theme', theme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'dark' ? '#08090a' : '#f7f8fa');
    }
    // Force style flush then re-enable transitions on the next frame
    void window.getComputedStyle(root).color;
    requestAnimationFrame(() => {
      root.classList.remove('theme-switching');
    });
  }
  try {
    localStorage.setItem('agentbridge.theme', theme);
  } catch {}
}

export const useAppStore = create<AppState>((set, get) => ({
  initialized: false,
  authenticated: false,
  loopback: true,
  theme: detectInitialTheme(),
  view: detectInitialView(),
  sidebarOpen: typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  inspectorOpen: typeof window !== 'undefined' ? window.innerWidth >= 1280 : true,
  inspectorTab: 'traces',
  commandPaletteOpen: false,
  settingsOpen: false,
  pairingModalOpen: false,
  sessionModalState: { open: false, editing: null },
  htmlPreviewCode: null,
  sseStatus: 'connecting',
  bootId: null,

  config: null,
  channels: [],
  sessions: [],
  activeSessionId: null,
  workspaceFilter: '__all__',
  agents: [],
  messages: [],
  writes: [],
  ledger: [],
  arenas: [],
  watchdogs: [],
  registeredWorkspaces: [],
  triggerRules: [],
  controlPlaneEvents: [],
  deliveryRecords: [],
  traces: [],
  behaviors: [],
  activeTurns: [],
  streamBuffers: {},
  verifyStreamLogs: {},
  sessionTasks: {},
  promptTemplates: [],

  toasts: [],
  confirmDialog: null,
  pendingApprovalsCount: 0,
  desktopNotifyEnabled: isDesktopNotifyEnabled(),

  init: async () => {
    applyThemeToDom(get().theme);
    try {
      const auth = await bootstrapLocalAuth();
      set({ authenticated: auth.authenticated, loopback: auth.loopback, initialized: true });
      if (auth.authenticated) {
        await get().refreshState();
        get().connectSse();
      }
    } catch {
      set({ initialized: true, authenticated: false, sseStatus: 'offline' });
    }
  },

  refreshState: async () => {
    const data = await apiFetch<
      Partial<
        Pick<
          AppState,
          | 'bootId'
          | 'config'
          | 'channels'
          | 'sessions'
          | 'agents'
          | 'messages'
          | 'arenas'
          | 'watchdogs'
          | 'registeredWorkspaces'
          | 'triggerRules'
          | 'controlPlaneEvents'
          | 'deliveryRecords'
          | 'traces'
          | 'behaviors'
          | 'activeTurns'
          | 'promptTemplates'
        >
      > & {
        writeProposals?: WriteProposal[];
        pendingWrites?: WriteProposal[];
        decisionLedger?: LedgerEntry[];
      }
    >('/api/state');
    set((prev) => {
      const sessions: Session[] = Array.isArray(data.sessions) ? data.sessions : [];
      const activeStillExists = prev.activeSessionId && sessions.some((s) => s.id === prev.activeSessionId);
      const nextActive = activeStillExists ? prev.activeSessionId : sessions[0]?.id ?? null;
      return {
        bootId: data.bootId ?? prev.bootId,
        config: data.config ?? prev.config,
        channels: data.channels ?? [],
        sessions,
        activeSessionId: nextActive,
        agents: data.agents ?? [],
        messages: data.messages ?? [],
        writes: data.writeProposals ?? data.pendingWrites ?? [],
        ledger: data.decisionLedger ?? [],
        arenas: data.arenas ?? [],
        watchdogs: data.watchdogs ?? [],
        registeredWorkspaces: data.registeredWorkspaces ?? [],
        triggerRules: data.triggerRules ?? [],
        controlPlaneEvents: data.controlPlaneEvents ?? [],
        deliveryRecords: data.deliveryRecords ?? [],
        traces: data.traces ?? [],
        behaviors: data.behaviors ?? [],
        activeTurns: data.activeTurns ?? [],
        promptTemplates: data.promptTemplates ?? [],
      };
    });
    void get().refreshApprovalsCount();
  },

  refreshApprovalsCount: async () => {
    try {
      const res = await apiFetch<{ counts?: { total?: number } }>('/api/approvals/pending');
      const total = Number(res?.counts?.total || 0);
      set({ pendingApprovalsCount: total });
      syncDocumentTitleBadge(total);
    } catch {
      const fallback =
        get().writes.filter((w) => w.status === 'pending' || w.status === 'failed').length +
        get().sessions.filter((s) => s.status === 'awaiting_approval' && s.pendingPlan).length;
      set({ pendingApprovalsCount: fallback });
      syncDocumentTitleBadge(fallback);
    }
  },

  toggleDesktopNotify: async () => {
    const nextWant = !get().desktopNotifyEnabled;
    const res = await setDesktopNotifyEnabled(nextWant);
    set({ desktopNotifyEnabled: res.enabled });
    if (res.permission === 'unsupported') {
      get().pushToast({ level: 'warn', message: '当前浏览器环境不支持桌面通知' });
    } else if (nextWant && !res.enabled) {
      get().pushToast({ level: 'warn', message: '浏览器未授予桌面通知权限，请在地址栏权限中允许' });
    } else {
      get().pushToast({ level: 'success', message: res.enabled ? '已开启桌面实时通知（门禁/DLP/熔断提醒）' : '已关闭桌面通知' });
    }
  },

  connectSse: () => {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    set({ sseStatus: 'connecting' });
    const es = new EventSource('/api/events');
    activeEventSource = es;
    let hasConnectedOnce = false;

    const safeParse = (raw: string) => {
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    };

    es.addEventListener('connected', (ev) => {
      const payload = safeParse((ev as MessageEvent).data);
      const prevBoot = get().bootId;
      set({ sseStatus: 'connected', bootId: payload?.bootId ?? prevBoot });
      // Always resync state after any reconnect or server restart so zero events are ever missed!
      if (hasConnectedOnce || (prevBoot && payload?.bootId && prevBoot !== payload.bootId)) {
        void get().refreshState();
      }
      hasConnectedOnce = true;
    });

    es.onerror = () => {
      set({ sseStatus: es.readyState === EventSource.CLOSED ? 'offline' : 'reconnecting' });
    };

    es.addEventListener('session_created', (ev) => {
      const sess = safeParse((ev as MessageEvent).data) as Session | null;
      if (!sess?.id) return;
      set((s) => ({
        sessions: [sess, ...s.sessions.filter((x) => x.id !== sess.id)],
      }));
    });

    es.addEventListener('session_updated', (ev) => {
      const sess = safeParse((ev as MessageEvent).data) as Session | null;
      if (!sess?.id) return;
      set((s) => ({
        sessions: s.sessions.some((x) => x.id === sess.id)
          ? s.sessions.map((x) => (x.id === sess.id ? sess : x))
          : [sess, ...s.sessions],
      }));
    });

    es.addEventListener('session_deleted', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as { id?: string } | null;
      if (!payload?.id) return;
      set((s) => {
        const remaining = s.sessions.filter((x) => x.id !== payload.id);
        return {
          sessions: remaining,
          activeSessionId: s.activeSessionId === payload.id ? remaining[0]?.id ?? null : s.activeSessionId,
          messages: s.messages.filter((m) => m.sessionId !== payload.id),
        };
      });
    });

    es.addEventListener('message_created', (ev) => {
      const msg = safeParse((ev as MessageEvent).data) as Message | null;
      if (!msg?.id) return;
      set((s) => {
        if (s.messages.some((m) => m.id === msg.id)) return s;
        const next = [...s.messages, msg];
        return { messages: next.length > 1000 ? next.slice(-1000) : next };
      });
    });

    es.addEventListener('message_updated', (ev) => {
      const msg = safeParse((ev as MessageEvent).data) as Message | null;
      if (!msg?.id) return;
      set((s) => ({
        messages: s.messages.map((m) => (m.id === msg.id ? msg : m)),
      }));
    });

    es.addEventListener('agent_created', (ev) => {
      const ag = safeParse((ev as MessageEvent).data) as Agent | null;
      if (!ag?.id) return;
      set((s) => ({ agents: [...s.agents.filter((a) => a.id !== ag.id), ag] }));
    });

    es.addEventListener('agent_updated', (ev) => {
      const ag = safeParse((ev as MessageEvent).data) as Agent | null;
      if (!ag?.id) return;
      set((s) => ({ agents: s.agents.map((a) => (a.id === ag.id ? ag : a)) }));
    });

    es.addEventListener('config_updated', (ev) => {
      const cfg = safeParse((ev as MessageEvent).data) as PublicHubConfig | null;
      if (!cfg) return;
      set({ config: cfg });
    });

    es.addEventListener('write_proposal_created', (ev) => {
      const w = safeParse((ev as MessageEvent).data) as WriteProposal | null;
      if (!w?.id) return;
      set((s) => ({ writes: [w, ...s.writes.filter((x) => x.id !== w.id)].slice(0, 250) }));
      void get().refreshApprovalsCount();
      if (w.status === 'pending') {
        const fname = w.targetPath.split(/[\\/]/).pop() || w.targetPath;
        get().pushToast({
          level: 'warn',
          message: `新写入待审批: ${fname}`,
          actionLabel: '去审批',
          onAction: () => get().setView('writes'),
        });
        sendDesktopNotification('AgentBridge · 文件写入待审批', `@${w.requestedBy} 请求写入 ${fname}`, {
          tag: `write-${w.id}`,
          onClick: () => get().setView('writes'),
        });
      }
    });

    es.addEventListener('write_proposal_updated', (ev) => {
      const w = safeParse((ev as MessageEvent).data) as WriteProposal | null;
      if (!w?.id) return;
      set((s) => ({
        writes: s.writes.some((x) => x.id === w.id) ? s.writes.map((x) => (x.id === w.id ? w : x)) : [w, ...s.writes],
      }));
      void get().refreshApprovalsCount();
    });

    es.addEventListener('ledger_updated', (ev) => {
      const list = safeParse((ev as MessageEvent).data) as LedgerEntry[] | null;
      if (Array.isArray(list)) set({ ledger: list });
    });

    es.addEventListener('arena_updated', (ev) => {
      const arena = safeParse((ev as MessageEvent).data) as ArenaComparisonItem | null;
      if (!arena?.id) return;
      set((s) => ({
        arenas: s.arenas.some((a) => a.id === arena.id)
          ? s.arenas.map((a) => (a.id === arena.id ? arena : a))
          : [arena, ...s.arenas],
      }));
    });

    es.addEventListener('watchdog_updated', (ev) => {
      const wd = safeParse((ev as MessageEvent).data) as Watchdog | null;
      if (!wd?.id) return;
      set((s) => ({
        watchdogs: s.watchdogs.some((w) => w.id === wd.id)
          ? s.watchdogs.map((w) => (w.id === wd.id ? wd : w))
          : [wd, ...s.watchdogs],
      }));
    });

    es.addEventListener('trace', (ev) => {
      const tr = safeParse((ev as MessageEvent).data) as TraceEvent | null;
      if (!tr?.id) return;
      set((s) => ({ traces: [tr, ...s.traces].slice(0, 200) }));
    });

    es.addEventListener('behavior', (ev) => {
      const beh = safeParse((ev as MessageEvent).data) as BehaviorEvent | null;
      if (!beh?.id) return;
      set((s) => ({ behaviors: [beh, ...s.behaviors].slice(0, 200) }));
    });

    es.addEventListener('turn_started', (ev) => {
      const turn = safeParse((ev as MessageEvent).data) as ActiveTurn | null;
      if (!turn?.turnId) return;
      set((s) => ({
        activeTurns: [...s.activeTurns.filter((t) => t.turnId !== turn.turnId), turn],
        streamBuffers: { ...s.streamBuffers, [turn.turnId]: '' },
      }));
    });

    es.addEventListener('turn_stream_delta', (ev) => {
      const delta = safeParse((ev as MessageEvent).data) as {
        turnId: string;
        chunk: string;
        stream: string;
      } | null;
      if (!delta?.turnId || !delta.chunk) return;
      set((s) => {
        const nextBuf = ((s.streamBuffers[delta.turnId] || '') + delta.chunk).slice(-4000);
        const nextTurns = s.activeTurns.map((t) =>
          t.turnId === delta.turnId
            ? {
                ...t,
                statusText: delta.stream === 'status' ? delta.chunk : t.statusText,
                streamPreview: delta.stream === 'status' ? t.streamPreview : nextBuf.slice(-300),
              }
            : t
        );
        return {
          activeTurns: nextTurns,
          streamBuffers: { ...s.streamBuffers, [delta.turnId]: nextBuf },
        };
      });
    });

    es.addEventListener('turn_completed', (ev) => {
      const done = safeParse((ev as MessageEvent).data) as { turnId?: string } | null;
      if (!done?.turnId) return;
      set((s) => {
        const nextBuffers = { ...s.streamBuffers };
        delete nextBuffers[done.turnId!];
        return {
          activeTurns: s.activeTurns.filter((t) => t.turnId !== done.turnId),
          streamBuffers: nextBuffers,
        };
      });
    });

    es.addEventListener('verify_stream_chunk', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as { sessionId: string; chunk: string } | null;
      if (!payload?.sessionId || !payload.chunk) return;
      set((s) => ({
        verifyStreamLogs: {
          ...s.verifyStreamLogs,
          [payload.sessionId]: ((s.verifyStreamLogs[payload.sessionId] || '') + payload.chunk).slice(-8000),
        },
      }));
    });

    es.addEventListener('budget_exceeded', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as { exceededReasons?: string[] } | null;
      const reason = payload?.exceededReasons?.join('；') || '会话达到预算上限已暂停';
      get().pushToast({ level: 'warn', message: `预算硬熔断：${reason}` });
      sendDesktopNotification('AgentBridge · 预算硬熔断', reason, { tag: 'budget-exceeded' });
    });

    es.addEventListener('plan_approval_requested', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as { sessionId?: string } | null;
      void get().refreshApprovalsCount();
      if (payload?.sessionId) {
        get().pushToast({
          level: 'info',
          message: '第 1 轮实施方案已就绪，请审批后继续执行',
          actionLabel: '去审批',
          onAction: () => get().setView('writes'),
        });
        sendDesktopNotification('AgentBridge · 方案待审批', '第 1 轮实施方案已就绪，等待人工确认放行', {
          tag: `plan-${payload.sessionId}`,
          onClick: () => get().setView('writes'),
        });
      }
    });

    es.addEventListener('workflow_updated', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as { run?: { id?: string; status?: string; workflowName?: string } } | null;
      void get().refreshApprovalsCount();
      if (payload?.run?.status === 'awaiting_gate') {
        const name = payload.run.workflowName || 'Workflow';
        get().pushToast({
          level: 'warn',
          message: `Workflow「${name}」等待人工门禁放行`,
          actionLabel: '去审批',
          onAction: () => get().setView('writes'),
        });
        sendDesktopNotification('AgentBridge · Workflow 门禁', `${name} 等待人工审批放行`, {
          tag: `wf-${payload.run.id || 'gate'}`,
          onClick: () => get().setView('writes'),
        });
      }
    });

    es.addEventListener('dlp_alert', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as { ruleId?: string; action?: string; preview?: string } | null;
      const summary = `DLP 安全策略命中 (${payload?.action || 'redacted'}${payload?.ruleId ? ` · ${payload.ruleId}` : ''})`;
      get().pushToast({ level: 'warn', message: summary });
      sendDesktopNotification('AgentBridge · DLP 拦截告警', summary, { tag: 'dlp-alert' });
    });

    es.addEventListener('subsession_harvested', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as { childTitle?: string } | null;
      if (payload?.childTitle) {
        get().pushToast({ level: 'info', message: `子会话「${payload.childTitle}」结论已自动回注父会话黑板` });
      }
    });

    es.addEventListener('worktree_updated', () => {
      void get().refreshApprovalsCount();
    });

    es.addEventListener('tasks_updated', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as { sessionId?: string; tasks?: SessionTask[] } | null;
      if (!payload?.sessionId || !Array.isArray(payload.tasks)) return;
      set((s) => ({
        sessionTasks: { ...s.sessionTasks, [payload.sessionId!]: payload.tasks! },
      }));
    });

    es.addEventListener('provider_failover', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as {
        fromProvider?: string;
        toProvider?: string;
        agentId?: string;
      } | null;
      if (payload?.fromProvider && payload?.toProvider) {
        get().pushToast({
          level: 'warn',
          message: `降级接管 (@${payload.agentId || ''}): ${payload.fromProvider} → ${payload.toProvider}`,
        });
      }
    });

    es.addEventListener('delivery_updated', (ev) => {
      const rec = safeParse((ev as MessageEvent).data) as DeliveryRecord | null;
      if (!rec?.id) return;
      set((s) => ({
        deliveryRecords: [rec, ...s.deliveryRecords.filter((x) => x.id !== rec.id)].slice(0, 60),
      }));
      void get().refreshApprovalsCount();
    });

    es.addEventListener('control_plane_updated', (ev) => {
      const payload = safeParse((ev as MessageEvent).data) as {
        type?: string;
        workspace?: RegisteredWorkspace;
        rule?: TriggerRule;
        event?: ControlPlaneEvent;
        id?: string;
      } | null;
      if (!payload) return;
      set((s) => {
        let registeredWorkspaces = s.registeredWorkspaces;
        let triggerRules = s.triggerRules;
        let controlPlaneEvents = s.controlPlaneEvents;
        if (payload.workspace) {
          registeredWorkspaces = [
            payload.workspace,
            ...registeredWorkspaces.filter((w) => w.id !== payload.workspace!.id),
          ];
        } else if (payload.type === 'workspace_deleted' && payload.id) {
          registeredWorkspaces = registeredWorkspaces.filter((w) => w.id !== payload.id);
        }
        if (payload.rule) {
          triggerRules = [payload.rule, ...triggerRules.filter((r) => r.id !== payload.rule!.id)];
        } else if (payload.type === 'rule_deleted' && payload.id) {
          triggerRules = triggerRules.filter((r) => r.id !== payload.id);
        }
        if (payload.event) {
          controlPlaneEvents = [
            payload.event,
            ...controlPlaneEvents.filter((e) => e.id !== payload.event!.id),
          ].slice(0, 100);
        }
        return { registeredWorkspaces, triggerRules, controlPlaneEvents };
      });
    });
  },

  setAuthenticated: (ok) => {
    set({ authenticated: ok });
    if (ok) {
      void get().refreshState().then(() => get().connectSse());
    }
  },

  toggleTheme: () => {
    const next = get().theme === 'dark' ? 'light' : 'dark';
    applyThemeToDom(next);
    set({ theme: next });
  },

  setView: (v) => set({ view: v }),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  setInspectorOpen: (open) => set({ inspectorOpen: open }),
  openInspectorTab: (tab) => set({ inspectorOpen: true, inspectorTab: tab }),
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),
  setPairingModalOpen: (open) => set({ pairingModalOpen: open }),
  openSessionModal: (editing) => set({ sessionModalState: { open: true, editing } }),
  closeSessionModal: () => set({ sessionModalState: { open: false, editing: null } }),
  setHtmlPreviewCode: (code) => set({ htmlPreviewCode: code }),
  setActiveSessionId: (id) => set({ activeSessionId: id, view: get().view === 'mobile' ? 'mobile' : 'chat' }),
  setWorkspaceFilter: (ws) => set({ workspaceFilter: ws }),

  pushToast: (toast) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    set((s) => ({ toasts: [...s.toasts.slice(-4), { ...toast, id }] }));
    setTimeout(() => {
      get().dismissToast(id);
    }, 4500);
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  askConfirm: (opts) => set({ confirmDialog: opts }),
  closeConfirm: () => set({ confirmDialog: null }),
}));

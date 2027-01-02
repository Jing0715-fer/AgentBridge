import { Suspense, lazy, useEffect } from 'react';
import { Bell, BellOff, Command, Menu, Moon, Smartphone, Sun } from 'lucide-react';
import { ChatView } from './components/ChatView';
import { CommandPalette } from './components/CommandPalette';
import { ConfirmDialog } from './components/ConfirmDialog';
import { InspectorPanel } from './components/InspectorPanel';
import { PairingGate, RemotePairingModal } from './components/PairingGate';
import { Sidebar } from './components/Sidebar';
import { ToastHost } from './components/ToastHost';
import { useAppStore } from './store/useAppStore';

const ArenaView = lazy(() => import('./views/ArenaView').then((m) => ({ default: m.ArenaView })));
const HistoryView = lazy(() => import('./views/HistoryView').then((m) => ({ default: m.HistoryView })));
const MobileConsoleView = lazy(() =>
  import('./views/MobileConsoleView').then((m) => ({ default: m.MobileConsoleView }))
);
const MonitorView = lazy(() => import('./views/MonitorView').then((m) => ({ default: m.MonitorView })));
const PromptsView = lazy(() => import('./views/PromptsView').then((m) => ({ default: m.PromptsView })));
const WatchdogView = lazy(() => import('./views/WatchdogView').then((m) => ({ default: m.WatchdogView })));
const WritesView = lazy(() => import('./views/WritesView').then((m) => ({ default: m.WritesView })));
const SessionModal = lazy(() => import('./components/SessionModal').then((m) => ({ default: m.SessionModal })));
const SettingsModal = lazy(() => import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })));
const HtmlPreviewModal = lazy(() =>
  import('./components/HtmlPreviewModal').then((m) => ({ default: m.HtmlPreviewModal }))
);

function ViewFallback() {
  return (
    <div className="flex-1 flex items-center justify-center bg-canvas text-xs text-fg-muted">
      正在加载视图模块...
    </div>
  );
}

export function App() {
  const initialized = useAppStore((s) => s.initialized);
  const authenticated = useAppStore((s) => s.authenticated);
  const init = useAppStore((s) => s.init);
  const view = useAppStore((s) => s.view);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const setPairingModalOpen = useAppStore((s) => s.setPairingModalOpen);
  const desktopNotifyEnabled = useAppStore((s) => s.desktopNotifyEnabled);
  const toggleDesktopNotify = useAppStore((s) => s.toggleDesktopNotify);
  const sessionModalOpen = useAppStore((s) => s.sessionModalState.open);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const htmlPreviewOpen = useAppStore((s) => s.htmlPreviewCode !== null);
  const sseStatus = useAppStore((s) => s.sseStatus);
  const config = useAppStore((s) => s.config);

  useEffect(() => {
    void init();
  }, [init]);

  if (!initialized) {
    return (
      <div className="h-screen flex flex-col items-center justify-center gap-4 bg-canvas text-fg">
        <div className="relative">
          <div className="absolute -inset-5 rounded-full bg-accent/20 blur-2xl pointer-events-none" />
          <img
            src="/logo.png"
            alt="AgentBridge"
            className="relative w-11 h-11 rounded-xl ring-1 ring-inset ring-white/12 shadow-popover"
          />
        </div>
        <div className="w-32 h-[2px] rounded-full bg-line overflow-hidden">
          <div
            className="w-full h-full shimmer-bar"
            style={{
              backgroundImage: 'linear-gradient(90deg, transparent 0%, var(--accent) 50%, transparent 100%)',
            }}
          />
        </div>
        <span className="text-xs text-fg-muted tracking-wide">正在初始化 AgentBridge 工作台...</span>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <>
        <PairingGate />
        <ToastHost />
      </>
    );
  }

  if (view === 'mobile') {
    return (
      <>
        <Suspense fallback={<ViewFallback />}>
          <MobileConsoleView />
        </Suspense>
        <ConfirmDialog />
        <ToastHost />
      </>
    );
  }

  const sseBadge =
    sseStatus === 'connected'
      ? {
          dot: 'bg-success shadow-[0_0_0_3px_color-mix(in_oklab,var(--success)_20%,transparent)]',
          text: '实时已连',
        }
      : sseStatus === 'reconnecting' || sseStatus === 'connecting'
        ? { dot: 'bg-warning animate-pulse', text: '重连中' }
        : { dot: 'bg-danger', text: '已离线' };

  const policyTone =
    config?.writePolicy.mode === 'full_access'
      ? 'tone-warning'
      : config?.writePolicy.mode === 'read_only'
        ? 'tone-info'
        : 'tone-neutral';

  return (
    <div className="h-screen flex flex-col bg-canvas text-fg overflow-hidden">
      {/* Persistent Global Top Shell Bar */}
      <header className="h-12 shrink-0 flex items-center justify-between gap-3 px-3 border-b border-line bg-surface/80 backdrop-blur-xl">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => setSidebarOpen(!sidebarOpen)}
            aria-label={sidebarOpen ? '收起侧栏' : '展开侧栏'}
            title={sidebarOpen ? '收起侧栏' : '展开侧栏'}
            className="btn btn-ghost btn-icon"
          >
            <Menu className="w-4 h-4" />
          </button>
          <div className="flex items-center gap-2 min-w-0">
            <img
              src="/logo.png"
              alt="AgentBridge"
              className="w-6 h-6 rounded-md ring-1 ring-inset ring-white/10 shrink-0"
            />
            <span className="text-sm font-semibold tracking-tight text-fg">AgentBridge</span>
            <span className="chip tone-neutral font-mono">v4.5</span>
          </div>
          {config && (
            <span
              className={`hidden sm:inline-flex chip font-mono ${policyTone}`}
              title={`写盘策略: ${config.writePolicy.mode}`}
            >
              {config.writePolicy.mode}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            className="hidden sm:inline-flex items-center gap-2.5 h-8 rounded-lg border border-line-strong bg-canvas/80 px-2.5 text-xs text-fg-muted hover:bg-hover/70 hover:text-fg-2 transition-colors cursor-pointer"
          >
            <Command className="w-3.5 h-3.5 text-fg-faint" />
            <span>搜索命令或会话...</span>
            <kbd className="kbd ml-1">Ctrl K</kbd>
          </button>

          <span
            className="inline-flex items-center gap-2 h-8 rounded-lg border border-line bg-elevated/60 px-2.5 text-xs text-fg-2"
            title={`SSE 状态: ${sseStatus}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${sseBadge.dot}`} />
            <span className="hidden md:inline">{sseBadge.text}</span>
          </span>

          <button
            type="button"
            data-testid="desktop-notify-toggle"
            onClick={() => void toggleDesktopNotify()}
            title={desktopNotifyEnabled ? '桌面实时通知已开启（点击关闭）' : '开启桌面实时通知（门禁/DLP/熔断提醒）'}
            aria-label="切换桌面通知"
            className={`btn btn-ghost btn-icon ${desktopNotifyEnabled ? 'text-accent-text' : ''}`}
          >
            {desktopNotifyEnabled ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={() => setPairingModalOpen(true)}
            title="手机 / 远程安全配对"
            aria-label="远程安全配对"
            className="btn btn-ghost btn-icon"
          >
            <Smartphone className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            aria-label="切换明暗主题"
            className="btn btn-ghost btn-icon"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Main 3-Pane Responsive Body */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <Sidebar />
        <main className="flex-1 flex min-w-0 min-h-0 overflow-hidden">
          {view === 'chat' && (
            <>
              <ChatView />
              <InspectorPanel />
            </>
          )}
          <Suspense fallback={<ViewFallback />}>
            {view === 'writes' && <WritesView />}
            {view === 'arena' && <ArenaView />}
            {view === 'watchdogs' && <WatchdogView />}
            {view === 'monitor' && <MonitorView />}
            {view === 'history' && <HistoryView />}
            {view === 'prompts' && <PromptsView />}
          </Suspense>
        </main>
      </div>

      {/* Global Overlays */}
      <CommandPalette />
      {sessionModalOpen && (
        <Suspense fallback={null}>
          <SessionModal />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal />
        </Suspense>
      )}
      {htmlPreviewOpen && (
        <Suspense fallback={null}>
          <HtmlPreviewModal />
        </Suspense>
      )}
      <RemotePairingModal />
      <ConfirmDialog />
      <ToastHost />
    </div>
  );
}

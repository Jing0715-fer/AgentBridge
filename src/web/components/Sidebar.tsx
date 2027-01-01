import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  FileDiff,
  FolderGit2,
  GitFork,
  History,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  Settings,
  Shield,
  Sparkles,
  Swords,
  Trash2,
} from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore, type AppView } from '@web/store/useAppStore';

function shortWorkspaceLabel(dir: string): string {
  if (!dir) return '默认工作区';
  const clean = dir.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function Sidebar() {
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const view = useAppStore((s) => s.view);
  const setView = useAppStore((s) => s.setView);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const workspaceFilter = useAppStore((s) => s.workspaceFilter);
  const setWorkspaceFilter = useAppStore((s) => s.setWorkspaceFilter);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const writes = useAppStore((s) => s.writes);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const [search, setSearch] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Quick `/` shortcut to focus session search when not typing in an input
  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidebarOpen]);

  const pendingWriteCount = useMemo(() => writes.filter((w) => w.status === 'pending').length, [writes]);

  const workspaces = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of sessions) {
      const key = (s.workspaceDir || '').trim() || '__default__';
      map.set(key, (map.get(key) || 0) + 1);
    }
    return Array.from(map.entries());
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (workspaceFilter !== '__all__') {
        const key = (s.workspaceDir || '').trim() || '__default__';
        if (key !== workspaceFilter) return false;
      }
      if (!q) return true;
      return `${s.title} ${s.goal} ${s.participants.join(' ')}`.toLowerCase().includes(q);
    });
  }, [sessions, workspaceFilter, search]);

  const navItems: Array<{ id: AppView; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'chat', label: '协作工作台', icon: <MessageSquare className="w-4 h-4" /> },
    { id: 'writes', label: '写入审批', icon: <FileDiff className="w-4 h-4" />, badge: pendingWriteCount },
    { id: 'arena', label: 'A/B 竞技场', icon: <Swords className="w-4 h-4" /> },
    { id: 'watchdogs', label: '定时巡检', icon: <Shield className="w-4 h-4" /> },
    { id: 'monitor', label: '监控遥测', icon: <Activity className="w-4 h-4" /> },
    { id: 'history', label: '历史检索', icon: <History className="w-4 h-4" /> },
    { id: 'prompts', label: '模板库', icon: <Sparkles className="w-4 h-4" /> },
  ];

  const handleFork = async (sessionId: string) => {
    try {
      const res = await apiFetch<{ session: { id: string; title: string } }>(`/api/sessions/${sessionId}/fork`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setActiveSessionId(res.session.id);
      pushToast({ level: 'success', message: `已分叉会话「${res.session.title}」` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '分叉失败' });
    }
  };

  const handleDelete = (sessionId: string, title: string) => {
    askConfirm({
      title: '删除协作会话',
      description: `确认永久删除会话「${title}」及其消息与黑板记录？此操作不可撤销。`,
      confirmLabel: '确认删除',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/sessions/${sessionId}`, { method: 'DELETE' });
        pushToast({ level: 'info', message: `已删除会话「${title}」` });
      },
    });
  };

  if (!sidebarOpen) return null;

  return (
    <>
      {/* Mobile slide-over backdrop */}
      <div
        className="fixed inset-0 z-30 bg-black/55 backdrop-blur-xs lg:hidden animate-[fade-in_.15s_ease-out]"
        onClick={() => setSidebarOpen(false)}
        aria-hidden="true"
      />
      <aside className="fixed lg:static inset-y-0 left-0 z-40 w-[276px] shrink-0 flex flex-col border-r border-line bg-surface max-lg:animate-[slide-in-left_.18s_cubic-bezier(.16,1,.3,1)]">
        {/* New Session + Search + Workspace Filter */}
        <div className="p-3 space-y-2.5 border-b border-line">
          <button
            type="button"
            onClick={() => openSessionModal(null)}
            className="w-full btn btn-primary"
          >
            <Plus className="w-4 h-4" /> 新建协作会话
          </button>

          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-faint pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索会话..."
              className="input pl-8 pr-7"
            />
            {!search && (
              <kbd className="kbd absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none">/</kbd>
            )}
          </div>

          {/* Working Project Spaces Filter Pills */}
          {workspaces.length > 0 && (
            <div className="space-y-1.5 pt-0.5">
              <div className="section-label px-0.5">工作区</div>
              <div className="flex flex-wrap gap-1" role="group" aria-label="工作区项目空间筛选">
                <button
                  type="button"
                  onClick={() => setWorkspaceFilter('__all__')}
                  className={`inline-flex items-center gap-1 rounded-md px-2 h-6 text-xs font-medium transition-colors cursor-pointer ${
                    workspaceFilter === '__all__'
                      ? 'bg-elevated text-fg shadow-card'
                      : 'text-fg-muted hover:bg-hover/70 hover:text-fg-2'
                  }`}
                >
                  <span>全部</span>
                  <span className="font-mono text-2xs tabular-nums text-fg-faint">{sessions.length}</span>
                </button>
                {workspaces.map(([wsKey, count]) => (
                  <button
                    key={wsKey}
                    type="button"
                    onClick={() => setWorkspaceFilter(wsKey)}
                    title={wsKey === '__default__' ? '默认工作区' : wsKey}
                    className={`inline-flex items-center gap-1 rounded-md px-2 h-6 text-xs font-medium transition-colors max-w-[148px] truncate cursor-pointer ${
                      workspaceFilter === wsKey
                        ? 'bg-elevated text-fg shadow-card'
                        : 'text-fg-muted hover:bg-hover/70 hover:text-fg-2'
                    }`}
                  >
                    <FolderGit2 className="w-3 h-3 shrink-0 text-fg-faint" />
                    <span className="truncate">{wsKey === '__default__' ? '默认' : shortWorkspaceLabel(wsKey)}</span>
                    <span className="font-mono text-2xs tabular-nums text-fg-faint">{count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Session List */}
        <div className="flex-1 overflow-y-auto px-2 py-2.5 space-y-0.5">
          <div className="section-label px-2 pb-1.5">会话</div>
          {filteredSessions.length === 0 ? (
            <div className="py-10 px-3 text-center text-xs text-fg-muted leading-relaxed">
              {sessions.length === 0 ? '暂无会话，点击上方按钮新建协作会话' : '当前筛选无匹配会话'}
            </div>
          ) : (
            filteredSessions.map((s) => {
              const active = view === 'chat' && activeSessionId === s.id;
              const statusDot =
                s.status === 'running' || s.status === 'waiting_agent' || s.status === 'verifying'
                  ? 'bg-success shadow-[0_0_0_3px_color-mix(in_oklab,var(--success)_22%,transparent)] animate-pulse'
                  : s.status === 'completed'
                    ? 'bg-accent'
                    : s.status === 'paused'
                      ? 'bg-warning'
                      : 'bg-fg-faint/60';
              return (
                <div
                  key={s.id}
                  data-session-id={s.id}
                  className={`group relative rounded-lg px-2.5 py-2 transition-colors cursor-pointer ${
                    active ? 'bg-hover text-fg' : 'hover:bg-hover/55'
                  }`}
                  onClick={() => {
                    setActiveSessionId(s.id);
                    if (window.innerWidth < 1024) setSidebarOpen(false);
                  }}
                >
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r-full bg-accent"
                    />
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDot}`} />
                      <span className={`truncate text-ui font-medium ${active ? 'text-fg' : 'text-fg-2 group-hover:text-fg'}`}>
                        {s.title}
                      </span>
                    </div>
                    <span className="text-2xs font-mono tabular-nums text-fg-faint shrink-0">
                      {s.currentRound}/{s.maxRounds}
                    </span>
                  </div>

                  <div className="mt-1 pl-3.5 flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-fg-muted">
                      {s.participants.map((p) => `@${p}`).join(' · ')}
                    </span>
                    <div
                      className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() => openSessionModal(s)}
                        aria-label="编辑会话"
                        title="编辑会话"
                        className="p-1 rounded-md hover:bg-elevated text-fg-muted hover:text-fg transition-colors"
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleFork(s.id)}
                        aria-label="分叉会话"
                        title="分叉会话"
                        className="p-1 rounded-md hover:bg-elevated text-fg-muted hover:text-fg transition-colors"
                      >
                        <GitFork className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(s.id, s.title)}
                        aria-label="删除会话"
                        title="删除会话"
                        className="p-1 rounded-md hover:bg-danger/15 text-fg-muted hover:text-danger transition-colors"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Navigation Dock */}
        <nav className="p-2 border-t border-line space-y-0.5" aria-label="主导航">
          <div className="section-label px-2.5 pt-1 pb-1">导航</div>
          {navItems.map((it) => {
            const active = view === it.id;
            return (
              <button
                key={it.id}
                type="button"
                onClick={() => {
                  setView(it.id);
                  if (window.innerWidth < 1024) setSidebarOpen(false);
                }}
                className={`w-full flex items-center justify-between rounded-lg px-2.5 h-8 text-ui font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-elevated text-fg shadow-card'
                    : 'text-fg-muted hover:bg-hover/60 hover:text-fg-2'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <span className={active ? 'text-accent-text' : 'text-fg-faint'}>{it.icon}</span>
                  {it.label}
                </span>
                {it.badge && it.badge > 0 ? (
                  <span className="chip tone-warning font-mono tabular-nums">{it.badge}</span>
                ) : null}
              </button>
            );
          })}
          <div className="pt-1 mt-1 border-t border-line">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="w-full flex items-center gap-2.5 rounded-lg px-2.5 h-8 text-ui font-medium text-fg-muted hover:bg-hover/60 hover:text-fg-2 transition-colors cursor-pointer"
            >
              <Settings className="w-4 h-4 text-fg-faint" />
              <span>系统与安全设置</span>
            </button>
          </div>
        </nav>
      </aside>
    </>
  );
}

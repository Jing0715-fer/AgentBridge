import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bot,
  CalendarClock,
  FileDiff,
  FlaskConical,
  History,
  KeyRound,
  Layers,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Shield,
  Smartphone,
  Sparkles,
  Sun,
  Swords,
  Workflow,
} from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

interface CommandItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette() {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const sessions = useAppStore((s) => s.sessions);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const setView = useAppStore((s) => s.setView);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const setPairingModalOpen = useAppStore((s) => s.setPairingModalOpen);

  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [dynSkills, setDynSkills] = useState<Array<{ id: string; name: string }>>([]);
  const [dynWorkflows, setDynWorkflows] = useState<Array<{ id: string; name: string }>>([]);
  const [dynEvals, setDynEvals] = useState<Array<{ id: string; name: string }>>([]);
  const [dynSchedules, setDynSchedules] = useState<Array<{ id: string; name: string; jobType: string }>>([]);

  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(!open);
      } else if (e.key === 'Escape' && open) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [open, setOpen]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIdx(0);
    Promise.all([
      apiFetch<{ skills?: Array<{ id: string; name: string }> }>('/api/skills').catch(() => null),
      apiFetch<{ workflows?: Array<{ id: string; name: string }> }>('/api/workflows').catch(() => null),
      apiFetch<{ suites?: Array<{ id: string; name: string }> }>('/api/evals/suites').catch(() => null),
      apiFetch<{ schedules?: Array<{ id: string; name: string; jobType: string }> }>('/api/control-plane/schedules').catch(() => null),
    ]).then(([sk, wf, ev, sc]) => {
      if (sk?.skills) setDynSkills(sk.skills.slice(0, 12));
      if (wf?.workflows) setDynWorkflows(wf.workflows.slice(0, 10));
      if (ev?.suites) setDynEvals(ev.suites.slice(0, 8));
      if (sc?.schedules) setDynSchedules(sc.schedules.slice(0, 8));
    });
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const actions: CommandItem[] = [
      {
        id: 'act-new-session',
        group: '快捷操作',
        label: '新建多 Agent 协作会话',
        hint: '配置阵型 / 轮数 / 验证门禁',
        icon: <Plus className="w-4 h-4" />,
        run: () => openSessionModal(null),
      },
      {
        id: 'act-theme',
        group: '快捷操作',
        label: theme === 'dark' ? '切换为浅色主题' : '切换为深色主题',
        icon: theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />,
        run: () => toggleTheme(),
      },
      {
        id: 'act-settings',
        group: '快捷操作',
        label: '打开系统与安全设置',
        hint: '权限 / 模型池 / DLP / API Keys',
        icon: <Settings className="w-4 h-4" />,
        run: () => setSettingsOpen(true),
      },
      {
        id: 'act-model-pool',
        group: '快捷操作',
        label: '多模型路由池与虚拟 @agent 配置',
        hint: 'Ollama / DeepSeek / Vision',
        icon: <Layers className="w-4 h-4" />,
        run: () => setSettingsOpen(true),
      },
      {
        id: 'act-security-dlp',
        group: '快捷操作',
        label: 'DLP 防泄密脱敏与 Scoped API Keys',
        hint: '安全策略与令牌管理',
        icon: <KeyRound className="w-4 h-4" />,
        run: () => setSettingsOpen(true),
      },
      {
        id: 'act-pair',
        group: '快捷操作',
        label: '生成手机/远程安全配对码',
        icon: <Smartphone className="w-4 h-4" />,
        run: () => setPairingModalOpen(true),
      },
      {
        id: 'nav-chat',
        group: '视图导航',
        label: '协作聊天工作台',
        icon: <MessageSquare className="w-4 h-4" />,
        run: () => setView('chat'),
      },
      {
        id: 'nav-writes',
        group: '视图导航',
        label: '本地写入与 Patch 审批队列',
        icon: <FileDiff className="w-4 h-4" />,
        run: () => setView('writes'),
      },
      {
        id: 'nav-arena',
        group: '视图导航',
        label: 'A/B 分叉竞技场对比',
        icon: <Swords className="w-4 h-4" />,
        run: () => setView('arena'),
      },
      {
        id: 'nav-watchdogs',
        group: '视图导航',
        label: 'Watchdog 定时巡检与 Webhook',
        icon: <Shield className="w-4 h-4" />,
        run: () => setView('watchdogs'),
      },
      {
        id: 'nav-monitor',
        group: '视图导航',
        label: '行为监控与结构化遥测指标',
        icon: <Activity className="w-4 h-4" />,
        run: () => setView('monitor'),
      },
      {
        id: 'nav-history',
        group: '视图导航',
        label: 'FTS5 历史全文检索与导出',
        icon: <History className="w-4 h-4" />,
        run: () => setView('history'),
      },
      {
        id: 'nav-prompts',
        group: '视图导航',
        label: '协作提示词模板库',
        icon: <Sparkles className="w-4 h-4" />,
        run: () => setView('prompts'),
      },
    ];

    const sessItems: CommandItem[] = sessions.slice(0, 20).map((s) => ({
      id: `sess-${s.id}`,
      group: '切换会话',
      label: s.title,
      hint: `${s.currentRound}/${s.maxRounds} 轮 · ${s.status}`,
      icon: <Bot className="w-4 h-4" />,
      run: () => setActiveSessionId(s.id),
    }));

    const skillItems: CommandItem[] = dynSkills.map((sk) => ({
      id: `skill-${sk.id}`,
      group: '项目 Skills',
      label: `/${sk.id} · ${sk.name}`,
      hint: 'Skill 规范',
      icon: <Sparkles className="w-4 h-4" />,
      run: () => setView('prompts'),
    }));

    const wfItems: CommandItem[] = dynWorkflows.map((wf) => ({
      id: `wf-${wf.id}`,
      group: 'Workflow Playbooks',
      label: wf.name,
      hint: wf.id,
      icon: <Workflow className="w-4 h-4" />,
      run: () => setView('prompts'),
    }));

    const evalItems: CommandItem[] = dynEvals.map((ev) => ({
      id: `eval-${ev.id}`,
      group: 'Eval 实验室',
      label: ev.name,
      hint: ev.id,
      icon: <FlaskConical className="w-4 h-4" />,
      run: () => setView('arena'),
    }));

    const schedItems: CommandItem[] = dynSchedules.map((sc) => ({
      id: `sched-${sc.id}`,
      group: '定时调度任务',
      label: sc.name,
      hint: sc.jobType,
      icon: <CalendarClock className="w-4 h-4" />,
      run: () => setView('monitor'),
    }));

    const all = [...actions, ...sessItems, ...skillItems, ...wfItems, ...evalItems, ...schedItems];
    const q = query.trim().toLowerCase();
    if (!q) return all;
    return all.filter((it) => `${it.label} ${it.hint || ''} ${it.group}`.toLowerCase().includes(q));
  }, [
    sessions,
    dynSkills,
    dynWorkflows,
    dynEvals,
    dynSchedules,
    query,
    theme,
    openSessionModal,
    toggleTheme,
    setSettingsOpen,
    setPairingModalOpen,
    setView,
    setActiveSessionId,
  ]);

  const grouped = useMemo(() => {
    const groups: Array<{ name: string; entries: Array<{ item: CommandItem; flatIdx: number }> }> = [];
    const byName = new Map<string, Array<{ item: CommandItem; flatIdx: number }>>();
    items.forEach((item, flatIdx) => {
      let arr = byName.get(item.group);
      if (!arr) {
        arr = [];
        byName.set(item.group, arr);
        groups.push({ name: item.group, entries: arr });
      }
      arr.push({ item, flatIdx });
    });
    return groups;
  }, [items]);

  if (!open) return null;

  const exec = (item: CommandItem | undefined) => {
    if (!item) return;
    setOpen(false);
    item.run();
  };

  return (
    <div
      className="overlay items-start pt-[12vh]"
      role="dialog"
      aria-modal="true"
      aria-label="全局命令面板"
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="panel w-full max-w-xl">
        <div className="flex items-center gap-2.5 px-4 h-12 border-b border-line">
          <Search className="w-4 h-4 text-fg-faint shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(items.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                exec(items[selectedIdx]);
              }
            }}
            placeholder="搜索会话、视图或快捷命令..."
            className="flex-1 bg-transparent text-sm text-fg outline-none focus-visible:shadow-none placeholder:text-fg-faint"
            autoFocus
          />
          <kbd className="kbd">ESC</kbd>
        </div>

        <div className="max-h-80 overflow-y-auto p-2 space-y-2">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs text-fg-muted">未匹配到相关命令或会话</div>
          ) : (
            grouped.map((g) => (
              <div key={g.name} className="space-y-0.5">
                <div className="section-label px-2.5 py-1">{g.name}</div>
                {g.entries.map(({ item: it, flatIdx }) => {
                  const selected = flatIdx === selectedIdx;
                  return (
                    <button
                      key={it.id}
                      type="button"
                      onClick={() => exec(it)}
                      onMouseEnter={() => setSelectedIdx(flatIdx)}
                      className={`relative w-full flex items-center justify-between gap-3 rounded-lg px-3 h-9 text-left text-ui transition-colors cursor-pointer ${
                        selected ? 'bg-hover text-fg' : 'text-fg-2 hover:bg-hover/60'
                      }`}
                    >
                      {selected && (
                        <span
                          aria-hidden="true"
                          className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r-full bg-accent"
                        />
                      )}
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className={selected ? 'text-accent-text' : 'text-fg-faint'}>{it.icon}</span>
                        <span className="truncate font-medium">{it.label}</span>
                      </div>
                      {it.hint && (
                        <span className="text-xs text-fg-faint shrink-0 font-mono tabular-nums">{it.hint}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between px-4 py-2 border-t border-line bg-elevated/60 text-2xs text-fg-faint">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd">↑</kbd>
              <kbd className="kbd">↓</kbd>
              <span>选择</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd">↵</kbd>
              <span>执行</span>
            </span>
          </div>
          <span className="inline-flex items-center gap-1">
            <kbd className="kbd">ESC</kbd>
            <span>关闭</span>
          </span>
        </div>
      </div>
    </div>
  );
}

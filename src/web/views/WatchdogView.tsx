import { useState } from 'react';
import {
  CheckCircle2,
  FolderGit2,
  Play,
  Plus,
  Power,
  Shield,
  Terminal,
  Trash2,
  Webhook,
  XCircle,
} from 'lucide-react';
import type { DebatePresetId, TriggerKind, Watchdog } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { formatTimeShort } from '@web/utils/markdown';

export function WatchdogView() {
  const watchdogs = useAppStore((s) => s.watchdogs);
  const registeredWorkspaces = useAppStore((s) => s.registeredWorkspaces);
  const triggerRules = useAppStore((s) => s.triggerRules);
  const controlPlaneEvents = useAppStore((s) => s.controlPlaneEvents);
  const config = useAppStore((s) => s.config);
  const refreshState = useAppStore((s) => s.refreshState);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<'watchdogs' | 'control_plane'>('watchdogs');

  // Watchdog form state
  const [name, setName] = useState('');
  const [command, setCommand] = useState('npm test');
  const [workspaceDir, setWorkspaceDir] = useState(config?.writePolicy.defaultWorkspace || '');
  const [intervalSec, setIntervalSec] = useState(300);
  const [runningId, setRunningId] = useState<string | null>(null);

  // Control Plane workspace form state
  const [wsName, setWsName] = useState('');
  const [wsRepoDir, setWsRepoDir] = useState(config?.writePolicy.defaultWorkspace || '');
  const [wsVerifyCmd, setWsVerifyCmd] = useState('npm test');

  // Control Plane rule form state
  const [ruleName, setRuleName] = useState('');
  const [ruleWsId, setRuleWsId] = useState('');
  const [ruleKind, setRuleKind] = useState<TriggerKind>('git_hook');
  const [rulePreset, setRulePreset] = useState<DebatePresetId>('code_review');
  const [ruleCooldown, setRuleCooldown] = useState(600);
  const [ruleAutoStart, setRuleAutoStart] = useState(false);

  const [hookPreview, setHookPreview] = useState<{ wsName: string; hookPath: string; script: string } | null>(null);

  const handleCreateWatchdog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!command.trim()) return;
    try {
      await apiFetch('/api/watchdogs', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim() || command.trim().slice(0, 32),
          command: command.trim(),
          workspaceDir: workspaceDir.trim() || undefined,
          intervalSec,
          confirmed: true,
        }),
      });
      setName('');
      await refreshState();
      pushToast({ level: 'success', message: '已创建后台巡检任务' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建巡检失败' });
    }
  };

  const toggleEnabled = async (wd: Watchdog) => {
    await apiFetch(`/api/watchdogs/${wd.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !wd.enabled }),
    });
    pushToast({ level: 'info', message: wd.enabled ? `已暂停巡检「${wd.name}」` : `已启用巡检「${wd.name}」` });
  };

  const runNow = async (wd: Watchdog) => {
    setRunningId(wd.id);
    try {
      const res = await apiFetch<{ ok: boolean }>(`/api/watchdogs/${wd.id}/run`, { method: 'POST' });
      pushToast({
        level: res.ok ? 'success' : 'error',
        message: `巡检「${wd.name}」${res.ok ? '通过' : '失败（已关联修复会话）'}`,
      });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '执行失败' });
    } finally {
      setRunningId(null);
    }
  };

  const removeOne = (wd: Watchdog) => {
    askConfirm({
      title: '删除巡检任务',
      description: `确认停止并删除定时巡检「${wd.name}」？`,
      confirmLabel: '删除',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/watchdogs/${wd.id}`, { method: 'DELETE' });
        await refreshState();
      },
    });
  };

  const registerWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wsName.trim() || !wsRepoDir.trim()) return;
    try {
      await apiFetch('/api/control-plane/workspaces', {
        method: 'POST',
        body: JSON.stringify({
          name: wsName.trim(),
          repoDir: wsRepoDir.trim(),
          defaultVerifyCmd: wsVerifyCmd.trim() || 'npm test',
          defaultPreset: 'dev_pipeline',
          defaultIsolation: 'git_worktree',
        }),
      });
      setWsName('');
      await refreshState();
      pushToast({ level: 'success', message: '已注册项目工作区到研发控制面' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '注册失败' });
    }
  };

  const createTriggerRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetWsId = ruleWsId || registeredWorkspaces[0]?.id;
    if (!ruleName.trim() || !targetWsId) {
      pushToast({ level: 'warn', message: '请先注册项目并填写规则名称' });
      return;
    }
    try {
      await apiFetch('/api/control-plane/rules', {
        method: 'POST',
        body: JSON.stringify({
          name: ruleName.trim(),
          workspaceId: targetWsId,
          kind: ruleKind,
          preset: rulePreset,
          cooldownSec: ruleCooldown,
          autoStart: ruleAutoStart,
        }),
      });
      setRuleName('');
      await refreshState();
      pushToast({ level: 'success', message: '已创建事件驱动触发规则' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建规则失败' });
    }
  };

  const previewOrInstallHook = async (wsId: string, wsTitle: string, apply: boolean) => {
    try {
      const res = await apiFetch<{ hookPath: string; script: string; installed: boolean }>(
        `/api/control-plane/workspaces/${wsId}/install-hook`,
        {
          method: 'POST',
          body: JSON.stringify({ hookType: 'post-commit', apply }),
        }
      );
      setHookPreview({ wsName: wsTitle, hookPath: res.hookPath, script: res.script });
      if (res.installed) {
        pushToast({ level: 'success', message: `已安装防递归 post-commit Hook 到 ${res.hookPath}` });
      }
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Hook 操作失败' });
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-line bg-surface/70 shrink-0">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <Shield className="w-4 h-4 text-accent-text" />
            <span>Watchdog 定时巡检与跨项目研发控制面</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5">
            多仓库注册、巡检失败自动修复、防递归 Git Hook 与 Webhook 触发（强制隔离 Worktree + 并发与预算护栏）。
          </p>
        </div>
        <div className="inline-flex items-center gap-1 rounded-lg bg-elevated p-1">
          <button
            type="button"
            onClick={() => setTab('watchdogs')}
            className={`rounded-md px-3 h-7 text-xs font-medium transition-all cursor-pointer ${
              tab === 'watchdogs' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
            }`}
          >
            定时巡检 ({watchdogs.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('control_plane')}
            className={`rounded-md px-3 h-7 text-xs font-medium transition-all cursor-pointer ${
              tab === 'control_plane' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
            }`}
          >
            跨项目控制面 ({registeredWorkspaces.length})
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-5">
        {tab === 'watchdogs' ? (
          <>
            <form onSubmit={(e) => void handleCreateWatchdog(e)} className="card p-4 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
              <label className="space-y-1.5">
                <span className="text-xs text-fg-muted font-medium">任务名称</span>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="回归测试巡检" className="input" />
              </label>
              <label className="md:col-span-2 space-y-1.5">
                <span className="text-xs text-fg-muted font-medium">验证命令</span>
                <input value={command} onChange={(e) => setCommand(e.target.value)} className="input font-mono text-xs" />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs text-fg-muted font-medium">工作区路径</span>
                <input
                  value={workspaceDir}
                  onChange={(e) => setWorkspaceDir(e.target.value)}
                  placeholder="默认工作区"
                  className="input font-mono text-xs"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs text-fg-muted font-medium">间隔 (秒)</span>
                <input
                  type="number"
                  min={60}
                  max={86400}
                  value={intervalSec}
                  onChange={(e) => setIntervalSec(Number(e.target.value) || 300)}
                  className="input font-mono tabular-nums"
                />
              </label>
              <button type="submit" className="btn btn-primary">
                <Plus className="w-4 h-4" /> 添加巡检
              </button>
            </form>

            {watchdogs.length === 0 ? (
              <div className="py-16 text-center text-xs text-fg-muted">暂无 Watchdog 巡检任务</div>
            ) : (
              <div className="space-y-3">
                {watchdogs.map((wd) => (
                  <div key={wd.id} className="card p-4 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        {wd.lastOk === true ? (
                          <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
                        ) : wd.lastOk === false ? (
                          <XCircle className="w-4 h-4 text-danger shrink-0" />
                        ) : (
                          <Shield className="w-4 h-4 text-fg-faint shrink-0" />
                        )}
                        <span className="text-ui font-semibold text-fg">{wd.name}</span>
                        <code className="chip tone-neutral font-mono text-fg-2">{wd.command}</code>
                        <span className={`chip font-mono tabular-nums ${wd.enabled ? 'tone-success' : 'tone-neutral'}`}>
                          {wd.enabled ? `每 ${wd.intervalSec}s` : '已暂停'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={runningId === wd.id}
                          onClick={() => void runNow(wd)}
                          className="btn btn-primary btn-sm"
                        >
                          <Play className="w-3 h-3 fill-current" /> {runningId === wd.id ? '运行中' : '立即执行'}
                        </button>
                        <button type="button" onClick={() => void toggleEnabled(wd)} className="btn btn-secondary btn-sm">
                          <Power className="w-3 h-3" /> {wd.enabled ? '暂停' : '启用'}
                        </button>
                        <button
                          type="button"
                          onClick={() => removeOne(wd)}
                          aria-label="删除"
                          className="btn btn-ghost btn-icon-sm hover:text-danger"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    <div className="text-xs text-fg-muted font-mono tabular-nums">
                      目录: {wd.workspaceDir} · 运行 {wd.runCount} 次 (失败 {wd.failCount} 次)
                      {wd.lastRunAt ? ` · 上次: ${formatTimeShort(wd.lastRunAt)} (${wd.lastDurationMs ?? 0}ms)` : ''}
                    </div>
                    {wd.lastOutput && (
                      <pre className="max-h-32 overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-xs text-fg-2">
                        {wd.lastOutput}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="space-y-5">
            {/* Workspace Registry */}
            <section className="space-y-3">
              <div className="section-label px-0.5">1. 多项目仓库注册表（Workspaces）</div>
              <form onSubmit={(e) => void registerWorkspace(e)} className="card p-4 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
                <label className="space-y-1.5">
                  <span className="text-xs text-fg-muted font-medium">项目名称</span>
                  <input value={wsName} onChange={(e) => setWsName(e.target.value)} placeholder="web-dashboard-v3" className="input" />
                </label>
                <label className="md:col-span-2 space-y-1.5">
                  <span className="text-xs text-fg-muted font-medium">本地 Git 仓库目录</span>
                  <input value={wsRepoDir} onChange={(e) => setWsRepoDir(e.target.value)} className="input font-mono text-xs" />
                </label>
                <label className="md:col-span-2 space-y-1.5">
                  <span className="text-xs text-fg-muted font-medium">默认验证命令</span>
                  <input value={wsVerifyCmd} onChange={(e) => setWsVerifyCmd(e.target.value)} className="input font-mono text-xs" />
                </label>
                <button type="submit" className="btn btn-primary">
                  <FolderGit2 className="w-4 h-4" /> 注册项目
                </button>
              </form>

              {registeredWorkspaces.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {registeredWorkspaces.map((ws) => (
                    <div key={ws.id} className="card p-4 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <FolderGit2 className="w-4 h-4 text-accent-text shrink-0" />
                          <span className="text-ui font-semibold text-fg truncate">{ws.name}</span>
                          <span className="chip tone-success font-mono">{ws.defaultIsolation}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            askConfirm({
                              title: '移除项目注册',
                              description: `确认从控制面移除项目「${ws.name}」及其关联触发规则？不会影响本地磁盘文件。`,
                              confirmLabel: '移除',
                              danger: true,
                              onConfirm: async () => {
                                await apiFetch(`/api/control-plane/workspaces/${ws.id}`, { method: 'DELETE' });
                                await refreshState();
                              },
                            })
                          }
                          aria-label="删除项目"
                          className="btn btn-ghost btn-icon-sm hover:text-danger"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="text-xs font-mono text-fg-muted truncate">{ws.repoDir}</div>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <code className="chip tone-neutral font-mono">{ws.defaultVerifyCmd}</code>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void previewOrInstallHook(ws.id, ws.name, false)}
                            className="btn btn-secondary btn-sm"
                          >
                            <Terminal className="w-3 h-3" /> 预览 Hook
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              askConfirm({
                                title: '安装防递归 post-commit Hook',
                                description: `将向 ${ws.repoDir} 的 .git/hooks/post-commit 写入带 AGENTBRIDGE_INTERNAL 防递归保护的脚本。`,
                                confirmLabel: '确认安装',
                                onConfirm: () => previewOrInstallHook(ws.id, ws.name, true),
                              })
                            }
                            className="btn btn-primary btn-sm"
                          >
                            安装 Hook
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {hookPreview && (
                <div className="card p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-fg">
                      Git Hook 脚本预览 · {hookPreview.wsName} ({hookPreview.hookPath})
                    </span>
                    <button type="button" onClick={() => setHookPreview(null)} className="btn btn-ghost btn-sm">
                      收起
                    </button>
                  </div>
                  <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-2xs text-fg-2">
                    {hookPreview.script}
                  </pre>
                </div>
              )}
            </section>

            {/* Trigger Rules */}
            <section className="space-y-3">
              <div className="section-label px-0.5">2. 事件驱动触发规则（Cron / Git Hook / Webhook）</div>
              <form onSubmit={(e) => void createTriggerRule(e)} className="card p-4 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
                <label className="space-y-1.5">
                  <span className="text-xs text-fg-muted font-medium">规则名称</span>
                  <input value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder="提交后异步审查" className="input" />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs text-fg-muted font-medium">目标项目</span>
                  <select
                    value={ruleWsId || registeredWorkspaces[0]?.id || ''}
                    onChange={(e) => setRuleWsId(e.target.value)}
                    className="select w-full"
                  >
                    {registeredWorkspaces.map((w) => (
                      <option key={w.id} value={w.id}>{w.name}</option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs text-fg-muted font-medium">触发类型</span>
                  <select value={ruleKind} onChange={(e) => setRuleKind(e.target.value as TriggerKind)} className="select w-full">
                    <option value="git_hook">Git Hook (post-commit)</option>
                    <option value="cron_verify">巡检失败触发 (cron_verify)</option>
                    <option value="webhook">入站 Webhook (CI 告警)</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs text-fg-muted font-medium">协作阵型</span>
                  <select value={rulePreset} onChange={(e) => setRulePreset(e.target.value as DebatePresetId)} className="select w-full">
                    <option value="code_review">代码审查</option>
                    <option value="dev_pipeline">研发流水线</option>
                    <option value="balanced">均衡协作</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs text-fg-muted font-medium">冷却期 (秒)</span>
                  <input
                    type="number"
                    min={60}
                    max={86400}
                    value={ruleCooldown}
                    onChange={(e) => setRuleCooldown(Number(e.target.value) || 600)}
                    className="input font-mono tabular-nums"
                  />
                </label>
                <button type="submit" disabled={registeredWorkspaces.length === 0} className="btn btn-primary">
                  <Webhook className="w-4 h-4" /> 添加规则
                </button>
                <label className="md:col-span-6 flex items-center gap-2 text-xs text-fg-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={ruleAutoStart}
                    onChange={(e) => setRuleAutoStart(e.target.checked)}
                    className="rounded accent-[var(--accent)]"
                  />
                  <span>事件命中后立即自动启动 Worktree 隔离会话（受全局最多 2 并发与预算硬熔断护栏约束）</span>
                </label>
              </form>

              {triggerRules.length > 0 && (
                <div className="space-y-2">
                  {triggerRules.map((r) => {
                    const ws = registeredWorkspaces.find((w) => w.id === r.workspaceId);
                    return (
                      <div key={r.id} className="card p-3.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-wrap min-w-0">
                          <span className="text-ui font-semibold text-fg">{r.name}</span>
                          <span className="chip tone-accent font-mono">{r.kind}</span>
                          <span className="chip tone-neutral">{ws?.name || r.workspaceId}</span>
                          <span className="chip tone-neutral font-mono tabular-nums">
                            冷却 {r.cooldownSec}s · 已触发 {r.triggerCount} 次
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/control-plane/rules/${r.id}`, { method: 'DELETE' });
                            await refreshState();
                          }}
                          aria-label="删除规则"
                          className="btn btn-ghost btn-icon-sm hover:text-danger"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Control Plane Event Stream */}
            <section className="card overflow-hidden">
              <div className="px-4 py-3 border-b border-line flex items-center justify-between">
                <span className="text-ui font-semibold text-fg">控制面事件与防递归审计流</span>
                <span className="chip tone-neutral font-mono tabular-nums">{controlPlaneEvents.length}</span>
              </div>
              {controlPlaneEvents.length === 0 ? (
                <div className="py-10 text-center text-xs text-fg-muted">暂无控制面入站事件</div>
              ) : (
                <div className="divide-y divide-line max-h-72 overflow-y-auto">
                  {controlPlaneEvents.map((ev) => {
                    const tone =
                      ev.status === 'triggered'
                        ? 'tone-success'
                        : ev.status === 'ignored_loop_guard'
                          ? 'tone-warning'
                          : 'tone-neutral';
                    return (
                      <div key={ev.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className={`chip font-mono ${tone}`}>{ev.status}</span>
                          <span className="chip tone-neutral font-mono">{ev.kind}</span>
                          <span className="truncate text-fg-2">{ev.summary}</span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {ev.sessionId && (
                            <button
                              type="button"
                              onClick={() => setActiveSessionId(ev.sessionId!)}
                              className="text-xs font-medium text-accent-text hover:underline cursor-pointer"
                            >
                              查看会话
                            </button>
                          )}
                          <span className="font-mono text-2xs tabular-nums text-fg-faint">{formatTimeShort(ev.createdAt)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

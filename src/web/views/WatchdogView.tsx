import { useState } from 'react';
import { CheckCircle2, Play, Plus, Power, Shield, Trash2, XCircle } from 'lucide-react';
import type { Watchdog } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { ControlPlanePanel } from '@web/components/ControlPlanePanel';
import { useAppStore } from '@web/store/useAppStore';
import { formatTimeShort } from '@web/utils/markdown';

export function WatchdogView() {
  const watchdogs = useAppStore((s) => s.watchdogs);
  const registeredWorkspaces = useAppStore((s) => s.registeredWorkspaces);
  const config = useAppStore((s) => s.config);
  const refreshState = useAppStore((s) => s.refreshState);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<'watchdogs' | 'control_plane'>('watchdogs');
  const [name, setName] = useState('');
  const [command, setCommand] = useState('npm test');
  const [workspaceDir, setWorkspaceDir] = useState(config?.writePolicy.defaultWorkspace || '');
  const [intervalSec, setIntervalSec] = useState(300);
  const [runningId, setRunningId] = useState<string | null>(null);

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
    await apiFetch(`/api/watchdogs/${wd.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !wd.enabled }) });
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

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-line bg-surface/70 shrink-0">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <Shield className="w-4 h-4 text-accent-text" />
            <span>Watchdog 定时巡检与跨项目研发控制面</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5">
            多仓库注册、Issue-to-PR Autopilot、巡检失败自动修复、防递归 Git Hook 与 Webhook 触发。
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
            跨项目控制面 & Autopilot ({registeredWorkspaces.length})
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
                <input value={workspaceDir} onChange={(e) => setWorkspaceDir(e.target.value)} placeholder="默认工作区" className="input font-mono text-xs" />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs text-fg-muted font-medium">间隔 (秒)</span>
                <input type="number" min={60} max={86400} value={intervalSec} onChange={(e) => setIntervalSec(Number(e.target.value) || 300)} className="input font-mono tabular-nums" />
              </label>
              <button type="submit" className="btn btn-primary"><Plus className="w-4 h-4" /> 添加巡检</button>
            </form>

            {watchdogs.length === 0 ? (
              <div className="py-16 text-center text-xs text-fg-muted">暂无 Watchdog 巡检任务</div>
            ) : (
              <div className="space-y-3">
                {watchdogs.map((wd) => (
                  <div key={wd.id} className="card p-4 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        {wd.lastOk === true ? <CheckCircle2 className="w-4 h-4 text-success shrink-0" /> : wd.lastOk === false ? <XCircle className="w-4 h-4 text-danger shrink-0" /> : <Shield className="w-4 h-4 text-fg-faint shrink-0" />}
                        <span className="text-ui font-semibold text-fg">{wd.name}</span>
                        <code className="chip tone-neutral font-mono text-fg-2">{wd.command}</code>
                        <span className={`chip font-mono tabular-nums ${wd.enabled ? 'tone-success' : 'tone-neutral'}`}>
                          {wd.enabled ? `每 ${wd.intervalSec}s` : '已暂停'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button type="button" disabled={runningId === wd.id} onClick={() => void runNow(wd)} className="btn btn-primary btn-sm">
                          <Play className="w-3 h-3 fill-current" /> {runningId === wd.id ? '运行中' : '立即执行'}
                        </button>
                        <button type="button" onClick={() => void toggleEnabled(wd)} className="btn btn-secondary btn-sm">
                          <Power className="w-3 h-3" /> {wd.enabled ? '暂停' : '启用'}
                        </button>
                        <button type="button" onClick={() => removeOne(wd)} aria-label="删除" className="btn btn-ghost btn-icon-sm hover:text-danger">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    <div className="text-xs text-fg-muted font-mono tabular-nums">
                      目录: {wd.workspaceDir} · 运行 {wd.runCount} 次 (失败 {wd.failCount} 次)
                      {wd.lastRunAt ? ` · 上次: ${formatTimeShort(wd.lastRunAt)} (${wd.lastDurationMs ?? 0}ms)` : ''}
                    </div>
                    {wd.lastOutput && (
                      <pre className="max-h-32 overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-xs text-fg-2">{wd.lastOutput}</pre>
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <ControlPlanePanel />
        )}
      </div>
    </div>
  );
}

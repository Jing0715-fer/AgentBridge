import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, History, Pause, Play, Plus, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { formatTimeShort } from '@web/utils/markdown';

interface ScheduleItem {
  id: string; name: string; enabled: boolean; source: 'manual' | 'repo_config';
  jobType: string; scheduleKind: 'cron' | 'interval'; cronExpr: string | null; intervalMs: number | null;
  onlyWhenRepoChanged: boolean; maxDailyUsd: number | null;
  maxConsecutiveFailures: number; consecutiveFailures: number;
  nextRunAt: string | null; lastRunAt: string | null; lastStatus: string | null;
}

interface PresetItem {
  id: string; name: string; jobType: string; cronExpr: string;
  misfirePolicy: 'skip' | 'run_once'; description: string; payload: Record<string, unknown>;
}

interface RunItem {
  id: string; triggerSource: string; status: string; startedAt: string;
  durationMs: number | null; estimatedUsd: number; summary: string | null; error: string | null;
}

const JOB_TYPES = [
  ['ops.backup_verify', '备份校验'],
  ['ops.db_vacuum', 'WAL 清理'],
  ['ops.webhook_replay_failed', '死信重放'],
  ['ops.doctor_digest', '体检日报'],
  ['session.run', '自治会话'],
] as const;

const toneOf = (st: string | null) =>
  st === 'succeeded' ? 'tone-success' : st === 'failed' ? 'tone-danger' : st?.startsWith('skipped_') ? 'tone-warning' : 'tone-neutral';

export function SchedulesPanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [summary, setSummary] = useState({ total: 0, enabled: 0, pausedByBreaker: 0, runningCount: 0 });
  const [presets, setPresets] = useState<PresetItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [historyJobId, setHistoryJobId] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunItem[]>([]);

  const [form, setForm] = useState({
    name: '', jobType: 'ops.backup_verify', kind: 'cron' as 'cron' | 'interval',
    cronExpr: '0 3 * * *', intervalSec: '300', onlyChanged: false, maxUsd: '', prompt: '',
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [l, p] = await Promise.all([
        apiFetch<{ schedules: ScheduleItem[]; summary: typeof summary }>('/api/control-plane/schedules'),
        apiFetch<{ presets: PresetItem[] }>('/api/control-plane/schedules/presets'),
      ]);
      setSchedules(l.schedules || []);
      if (l.summary) setSummary(l.summary);
      setPresets(p.presets || []);
    } catch { /* ignore */ } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<void>, fallback: string) => {
    try { await fn(); } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : fallback });
    }
  };

  const openHistory = async (jobId: string, force = false) => {
    if (!force && historyJobId === jobId) { setHistoryJobId(null); return; }
    setHistoryJobId(jobId);
    try {
      const res = await apiFetch<{ runs: RunItem[] }>(`/api/control-plane/schedules/${jobId}/runs?limit=20`);
      setRuns(res.runs || []);
    } catch { setRuns([]); }
  };

  const createJob = () => act(async () => {
    if (!form.name.trim()) { pushToast({ level: 'warn', message: '请输入定时任务名称' }); return; }
    await apiFetch('/api/control-plane/schedules', {
      method: 'POST',
      body: JSON.stringify({
        name: form.name.trim(),
        jobType: form.jobType,
        scheduleKind: form.kind,
        cronExpr: form.kind === 'cron' ? form.cronExpr.trim() : null,
        intervalMs: form.kind === 'interval' ? Math.max(10_000, (Number(form.intervalSec) || 300) * 1000) : null,
        onlyWhenRepoChanged: form.onlyChanged,
        maxDailyUsd: form.maxUsd.trim() ? Number(form.maxUsd) : null,
        payload: form.jobType === 'session.run' ? { title: form.name.trim(), prompt: form.prompt.trim() } : {},
      }),
    });
    setForm((f) => ({ ...f, name: '', prompt: '', maxUsd: '' }));
    setShowForm(false);
    pushToast({ level: 'success', message: '定时任务已创建' });
    await load();
  }, '创建失败');

  const runNow = async (j: ScheduleItem) => {
    setRunningId(j.id);
    await act(async () => {
      const res = await apiFetch<{ ok: boolean; skipped?: boolean; run?: RunItem }>(
        `/api/control-plane/schedules/${j.id}/run`, { method: 'POST', body: '{}' }
      );
      pushToast({ level: res.ok ? 'success' : res.skipped ? 'info' : 'warn', message: res.run?.summary || `已触发 ${j.name}` });
      await load();
      if (historyJobId === j.id) await openHistory(j.id, true);
    }, '触发失败');
    setRunningId(null);
  };

  return (
    <section className="card overflow-hidden">
      <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <CalendarClock className="w-4 h-4 text-accent-text shrink-0" />
          <span className="text-ui font-semibold text-fg">定时任务与周期性自治调度</span>
          <span className="chip tone-neutral font-mono tabular-nums">活跃 {summary.enabled}/{summary.total}</span>
          {summary.pausedByBreaker > 0 && <span className="chip tone-danger font-mono tabular-nums">熔断 {summary.pausedByBreaker}</span>}
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={() => setShowForm((v) => !v)} className="btn btn-primary btn-sm">
            <Plus className="w-3.5 h-3.5" /> 新建任务
          </button>
          <button type="button" onClick={() => void load()} disabled={loading} className="btn btn-secondary btn-sm">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {presets.length > 0 && (
        <div className="px-4 py-2.5 border-b border-line bg-elevated/40 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-2xs text-fg-muted mr-1">
            <Sparkles className="w-3 h-3 text-accent-text" /> 一键预设:
          </span>
          {presets.map((p) => (
            <button key={p.id} type="button" title={`${p.cronExpr} · ${p.description}`}
              onClick={() => void act(async () => {
                await apiFetch('/api/control-plane/schedules', {
                  method: 'POST',
                  body: JSON.stringify({ name: p.name, jobType: p.jobType, scheduleKind: 'cron', cronExpr: p.cronExpr, misfirePolicy: p.misfirePolicy, payload: p.payload }),
                });
                pushToast({ level: 'success', message: `已安装预设「${p.name}」` });
                await load();
              }, '安装失败')}
              className="btn btn-secondary btn-sm h-6 px-2 text-2xs">+ {p.name}</button>
          ))}
        </div>
      )}

      {showForm && (
        <div className="p-4 border-b border-line bg-canvas/70 space-y-2.5 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="任务名称" className="input h-8 text-xs" />
            <select value={form.jobType} onChange={(e) => setForm({ ...form, jobType: e.target.value })} className="select h-8 text-xs">
              {JOB_TYPES.map(([val, lbl]) => <option key={val} value={val}>{val} ({lbl})</option>)}
            </select>
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as 'cron' | 'interval' })} className="select h-8 text-xs">
              <option value="cron">Cron 表达式</option>
              <option value="interval">固定间隔 (秒)</option>
            </select>
            {form.kind === 'cron'
              ? <input value={form.cronExpr} onChange={(e) => setForm({ ...form, cronExpr: e.target.value })} placeholder="0 3 * * *" className="input h-8 text-xs font-mono" />
              : <input type="number" min={10} value={form.intervalSec} onChange={(e) => setForm({ ...form, intervalSec: e.target.value })} className="input h-8 text-xs font-mono tabular-nums" />}
          </div>
          {form.jobType === 'session.run' && (
            <input value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} placeholder="自治会话提示词（必填）" className="input h-8 text-xs" />
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5 text-fg-2 cursor-pointer">
                <input type="checkbox" checked={form.onlyChanged} onChange={(e) => setForm({ ...form, onlyChanged: e.target.checked })} className="rounded accent-[var(--accent)]" />
                <span>仅仓库变更时触发</span>
              </label>
              <label className="flex items-center gap-1.5 text-fg-2">
                <span>日预算 USD</span>
                <input type="number" step="0.1" min={0.01} value={form.maxUsd} onChange={(e) => setForm({ ...form, maxUsd: e.target.value })} placeholder="不限" className="input h-7 w-20 text-xs font-mono tabular-nums" />
              </label>
            </div>
            <div className="flex gap-1.5">
              <button type="button" onClick={() => setShowForm(false)} className="btn btn-secondary btn-sm">取消</button>
              <button type="button" onClick={() => void createJob()} className="btn btn-primary btn-sm">创建</button>
            </div>
          </div>
        </div>
      )}

      {schedules.length === 0 ? (
        <div className="py-8 text-center text-xs text-fg-muted">暂无定时任务，可一键安装上方预设或新建</div>
      ) : (
        <div className="divide-y divide-line">
          {schedules.map((j) => (
            <div key={j.id} className="px-4 py-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-ui font-semibold text-fg truncate">{j.name}</span>
                    <span className="chip tone-accent font-mono">{j.jobType}</span>
                    <span className="chip tone-neutral font-mono">
                      {j.scheduleKind === 'cron' ? j.cronExpr : `每 ${Math.round((j.intervalMs || 0) / 1000)}s`}
                    </span>
                    {j.source === 'repo_config' && <span className="chip tone-info">Repo</span>}
                    {j.lastStatus && <span className={`chip ${toneOf(j.lastStatus)}`}>{j.lastStatus}</span>}
                    {j.consecutiveFailures > 0 && (
                      <span className="chip tone-danger font-mono tabular-nums">失败 {j.consecutiveFailures}/{j.maxConsecutiveFailures}</span>
                    )}
                  </div>
                  <div className="text-2xs font-mono tabular-nums text-fg-faint flex flex-wrap gap-3">
                    <span>下次: {j.nextRunAt ? formatTimeShort(j.nextRunAt) : '已暂停'}</span>
                    {j.lastRunAt && <span>上次: {formatTimeShort(j.lastRunAt)}</span>}
                    {j.maxDailyUsd ? <span>日限 ${j.maxDailyUsd}</span> : null}
                    {j.onlyWhenRepoChanged ? <span>仅变更</span> : null}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button type="button" disabled={runningId === j.id} onClick={() => void runNow(j)} className="btn btn-secondary btn-sm h-7 px-2" title="立即执行">
                    <Play className="w-3 h-3 fill-current" /> Run
                  </button>
                  <button type="button" onClick={() => void act(async () => { await apiFetch(`/api/control-plane/schedules/${j.id}/toggle`, { method: 'POST', body: '{}' }); await load(); }, '切换失败')}
                    className="btn btn-secondary btn-sm h-7 px-2" title={j.enabled ? '暂停' : '恢复（清零失败计数）'}>
                    {j.enabled ? <Pause className="w-3 h-3 text-warning" /> : <Play className="w-3 h-3 text-success" />}
                  </button>
                  <button type="button" onClick={() => void openHistory(j.id)} className="btn btn-ghost btn-icon-sm" title="执行账本">
                    <History className="w-3.5 h-3.5" />
                  </button>
                  <button type="button" onClick={() => void act(async () => { await apiFetch(`/api/control-plane/schedules/${j.id}`, { method: 'DELETE' }); if (historyJobId === j.id) setHistoryJobId(null); await load(); }, '删除失败')}
                    className="btn btn-ghost btn-icon-sm text-fg-faint hover:text-danger" title="删除">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {historyJobId === j.id && (
                <div className="rounded-lg border border-line bg-canvas p-2.5 space-y-1">
                  <div className="section-label">执行账本 ({runs.length})</div>
                  {runs.length === 0 ? <div className="text-2xs text-fg-muted">暂无运行记录</div> : (
                    <div className="space-y-1 max-h-44 overflow-y-auto">
                      {runs.map((r) => (
                        <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 text-2xs font-mono tabular-nums rounded bg-elevated/70 px-2 py-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className={`chip ${toneOf(r.status)}`}>{r.status}</span>
                            <span className="text-fg-faint">{r.triggerSource}</span>
                            <span className="text-fg-2 font-sans truncate max-w-[300px]">{r.error || r.summary || '-'}</span>
                          </div>
                          <div className="flex items-center gap-2 text-fg-faint shrink-0">
                            {r.durationMs != null && <span>{r.durationMs}ms</span>}
                            {r.estimatedUsd > 0 && <span>${r.estimatedUsd.toFixed(4)}</span>}
                            <span>{formatTimeShort(r.startedAt)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

import { useEffect, useState } from 'react';
import { Compass, Pause, Play, Rocket, Square, Zap } from 'lucide-react';
import type { Session } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

interface WorkflowSummary {
  id: string;
  name: string;
  description: string;
}

export function MobileControlSheet({
  mode,
  sessions,
  onReload,
}: {
  mode: 'control' | 'digests';
  sessions: Session[];
  onReload: () => Promise<void>;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const [steerMap, setSteerMap] = useState<Record<string, string>>({});
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [selectedWf, setSelectedWf] = useState('');
  const [quickPrompt, setQuickPrompt] = useState('');
  const [launching, setLaunching] = useState(false);

  useEffect(() => {
    if (mode !== 'control') return;
    apiFetch<{ workflows?: WorkflowSummary[] }>('/api/workflows')
      .then((res) => {
        const list = res.workflows || [];
        setWorkflows(list);
        if (list[0] && !selectedWf) setSelectedWf(list[0].id);
      })
      .catch(() => {});
  }, [mode]);

  if (mode === 'digests') {
    const digested = sessions.filter((s) => s.digest);
    return (
      <div className="space-y-3">
        {digested.length === 0 ? (
          <div data-testid="mobile-digests-empty" className="py-12 text-center text-xs text-fg-muted">
            暂无已生成的会话终局摘要
          </div>
        ) : (
          digested.map((s) => (
            <div key={s.id} data-testid="mobile-digest-card" className="card p-4 space-y-2.5 text-ui">
              <div className="font-semibold text-sm text-fg break-words">{s.title}</div>
              <div className="text-xs font-mono tabular-nums text-fg-muted">
                {s.currentRound}/{s.maxRounds} 轮 · {s.status}
              </div>
              {s.digest!.consensus.length > 0 && (
                <div>
                  <div className="text-xs font-semibold text-success mb-1">达成共识</div>
                  <ul className="list-disc pl-4 space-y-1 text-fg-2">
                    {s.digest!.consensus.map((c, i) => <li key={i} className="break-words">{c}</li>)}
                  </ul>
                </div>
              )}
              {s.digest!.openDivergences.length > 0 && (
                <div>
                  <div className="text-xs font-semibold text-warning mb-1">关键分歧 / 风险</div>
                  <ul className="list-disc pl-4 space-y-1 text-fg-2">
                    {s.digest!.openDivergences.map((d, i) => <li key={i} className="break-words">{d}</li>)}
                  </ul>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    );
  }

  const activeSessions = sessions.filter((s) => ['running', 'waiting_agent', 'verifying', 'paused'].includes(s.status));

  const sendSteer = async (sessId: string, steerMode: 'queue_next' | 'interrupt_now') => {
    const instruction = (steerMap[sessId] || '').trim();
    if (!instruction) return;
    try {
      await apiFetch(`/api/sessions/${sessId}/steer`, {
        method: 'POST',
        body: JSON.stringify({ mode: steerMode, instruction }),
      });
      setSteerMap((p) => ({ ...p, [sessId]: '' }));
      pushToast({ level: 'success', message: steerMode === 'interrupt_now' ? '已发送紧急打断纠偏' : '已排队下一轮纠偏' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '发送纠偏失败' });
    }
  };

  const launchWorkflowOrSession = async (asWorkflow: boolean) => {
    const text = quickPrompt.trim();
    if (!text || launching) return;
    setLaunching(true);
    try {
      if (asWorkflow && selectedWf) {
        await apiFetch(`/api/workflows/${encodeURIComponent(selectedWf)}/run`, {
          method: 'POST',
          body: JSON.stringify({ input: text, sync: false }),
        });
        pushToast({ level: 'success', message: `已启动 Workflow: ${selectedWf}` });
      } else {
        await apiFetch('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({
            title: text.slice(0, 32),
            goal: text,
            participants: ['gemini', 'codex'],
            autoStart: true,
          }),
        });
        pushToast({ level: 'success', message: '已发起并启动新协作会话' });
      }
      setQuickPrompt('');
      await onReload();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '发起失败' });
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="space-y-4">
      <section data-testid="mobile-live-steering" className="space-y-2.5">
        <div className="section-label px-0.5 flex items-center gap-1.5">
          <Compass className="w-3.5 h-3.5 text-accent-text" /> 在途会话实时纠偏（Live Steering）
        </div>
        {activeSessions.length === 0 ? (
          <div className="card p-4 text-center text-xs text-fg-muted">当前无运行中或暂停会话</div>
        ) : (
          activeSessions.map((s) => (
            <div key={s.id} className="card p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-fg truncate">{s.title}</div>
                  <div className="text-2xs font-mono text-fg-muted truncate">
                    R{s.currentRound}/{s.maxRounds} · {s.status} {s.currentSpeaker ? `· @${s.currentSpeaker}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {s.status === 'paused' ? (
                    <button type="button" onClick={() => void apiFetch(`/api/sessions/${s.id}/resume`, { method: 'POST', body: '{}' }).then(onReload)} className="btn btn-secondary btn-sm h-7 px-2" aria-label="恢复">
                      <Play className="w-3 h-3 text-success" />
                    </button>
                  ) : (
                    <button type="button" onClick={() => void apiFetch(`/api/sessions/${s.id}/pause`, { method: 'POST', body: '{}' }).then(onReload)} className="btn btn-secondary btn-sm h-7 px-2" aria-label="暂停">
                      <Pause className="w-3 h-3 text-warning" />
                    </button>
                  )}
                  <button type="button" onClick={() => void apiFetch(`/api/sessions/${s.id}/stop`, { method: 'POST', body: '{}' }).then(onReload)} className="btn btn-secondary btn-sm h-7 px-2" aria-label="停止">
                    <Square className="w-3 h-3 text-danger" />
                  </button>
                </div>
              </div>
              <input
                value={steerMap[s.id] || ''}
                onChange={(e) => setSteerMap((p) => ({ ...p, [s.id]: e.target.value }))}
                placeholder="输入纠偏方向（如：改用最小改动并补单测）..."
                className="input text-xs h-8"
              />
              <div className="grid grid-cols-2 gap-2">
                <button type="button" disabled={!(steerMap[s.id] || '').trim()} onClick={() => void sendSteer(s.id, 'queue_next')} className="btn btn-secondary h-8 text-xs">
                  柔和插队
                </button>
                <button type="button" disabled={!(steerMap[s.id] || '').trim()} onClick={() => void sendSteer(s.id, 'interrupt_now')} className="btn btn-primary h-8 text-xs">
                  <Zap className="w-3 h-3" /> 紧急打断
                </button>
              </div>
            </div>
          ))
        )}
      </section>

      <section data-testid="mobile-quick-launch" className="card p-3.5 space-y-2.5">
        <div className="section-label flex items-center gap-1.5">
          <Rocket className="w-3.5 h-3.5 text-accent-text" /> 移动端快捷发起任务 / Workflow
        </div>
        {workflows.length > 0 && (
          <select value={selectedWf} onChange={(e) => setSelectedWf(e.target.value)} className="select w-full text-xs h-8">
            {workflows.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        )}
        <textarea
          rows={3}
          value={quickPrompt}
          onChange={(e) => setQuickPrompt(e.target.value)}
          placeholder="输入目标任务描述（如：排查登录接口 500 报错并补全回归测试）..."
          className="input text-xs h-auto py-2"
        />
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={!quickPrompt.trim() || launching} onClick={() => void launchWorkflowOrSession(false)} className="btn btn-secondary h-9 text-xs">
            启动多 Agent 会话
          </button>
          <button type="button" disabled={!quickPrompt.trim() || !selectedWf || launching} onClick={() => void launchWorkflowOrSession(true)} className="btn btn-primary h-9 text-xs">
            运行所选 Workflow
          </button>
        </div>
      </section>
    </div>
  );
}

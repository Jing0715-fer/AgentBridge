import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';
import type { Agent, ProviderCircuitStatus, Session } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export function InspectorAgentsTab({
  activeSession,
  agents,
}: {
  activeSession: Session | null;
  agents: Agent[];
}) {
  const pushToast = useAppStore((s) => s.pushToast);

  const [healthMap, setHealthMap] = useState<
    Record<string, { online: boolean; version?: string | null; error?: string | null }>
  >({});
  const [circuitMap, setCircuitMap] = useState<Record<string, ProviderCircuitStatus>>({});
  const [checkingHealth, setCheckingHealth] = useState(false);

  const loadCircuits = useCallback(async () => {
    try {
      const res = await apiFetch<{ providers: Array<{ id: string; circuit?: ProviderCircuitStatus }> }>(
        '/api/providers'
      );
      const map: Record<string, ProviderCircuitStatus> = {};
      for (const p of res.providers || []) {
        if (p.circuit) map[p.id] = p.circuit;
      }
      setCircuitMap(map);
    } catch {}
  }, []);

  const checkAllProviders = useCallback(async () => {
    setCheckingHealth(true);
    try {
      const ids = ['gemini-web', 'codex', 'workbuddy', 'claude-code', 'gemini-cli', 'openai-compat'];
      const [results] = await Promise.all([
        Promise.all(
          ids.map(async (id) => {
            try {
              const h = await apiFetch<{ online?: boolean; version?: string; error?: string }>(`/api/providers/${id}/health`);
              return [id, { online: Boolean(h.online), version: h.version, error: h.error }] as const;
            } catch {
              return [id, { online: false, error: '探测失败' }] as const;
            }
          })
        ),
        loadCircuits(),
      ]);
      setHealthMap(Object.fromEntries(results));
    } finally {
      setCheckingHealth(false);
    }
  }, [loadCircuits]);

  useEffect(() => {
    void checkAllProviders();
  }, [checkAllProviders]);

  const resetCircuit = async (providerId: string) => {
    try {
      await apiFetch(`/api/providers/${encodeURIComponent(providerId)}/reset-circuit`, { method: 'POST' });
      pushToast({ level: 'success', message: `已重置 ${providerId} 熔断器` });
      await loadCircuits();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '重置失败' });
    }
  };

  const switchGeminiControl = async (patch: { model?: string; mode?: 'task' | 'chat' }) => {
    try {
      await apiFetch('/api/gemini-web/control', {
        method: 'POST',
        body: JSON.stringify({ sessionId: activeSession?.id ?? null, ...patch }),
      });
      pushToast({ level: 'success', message: '已同步 Gemini 控制参数' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '切换失败' });
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between px-0.5">
        <span className="section-label">Provider 健康与熔断器</span>
        <button
          type="button"
          onClick={() => void checkAllProviders()}
          disabled={checkingHealth}
          className="btn btn-secondary btn-sm h-7"
        >
          <RefreshCw className={`w-3 h-3 ${checkingHealth ? 'animate-spin' : ''}`} /> 探测
        </button>
      </div>

      {activeSession && (
        <div className="card p-3 space-y-2">
          <div className="section-label">Gemini Web 快捷切换</div>
          <div className="grid grid-cols-2 gap-1.5">
            <select
              value={activeSession.geminiModel}
              onChange={(e) => void switchGeminiControl({ model: e.target.value })}
              className="select h-7 text-xs"
            >
              <option value="Helium">Helium</option>
              <option value="Neon">Neon</option>
              <option value="Carbon">Carbon</option>
              <option value="auto">auto</option>
            </select>
            <select
              value={activeSession.geminiMode}
              onChange={(e) => void switchGeminiControl({ mode: e.target.value as 'task' | 'chat' })}
              className="select h-7 text-xs"
            >
              <option value="task">Task 模式</option>
              <option value="chat">Chat 模式</option>
            </select>
          </div>
        </div>
      )}

      {agents
        .filter((a) => a.id !== 'you')
        .map((ag) => {
          const health = healthMap[ag.providerId];
          const circuit = circuitMap[ag.providerId];
          const tone = health?.online ? 'tone-success' : ag.status === 'busy' ? 'tone-warning' : 'tone-neutral';
          const circuitTone =
            circuit?.state === 'open'
              ? 'tone-danger'
              : circuit?.state === 'half_open'
                ? 'tone-warning'
                : 'tone-success';
          const circuitLabel =
            circuit?.state === 'open'
              ? '熔断 OPEN'
              : circuit?.state === 'half_open'
                ? '半开探测'
                : '熔断正常';
          return (
            <div key={ag.id} className="card p-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span
                    className="w-7 h-7 rounded-lg flex items-center justify-center text-2xs font-semibold text-white shrink-0 ring-1 ring-inset ring-white/12"
                    style={{ backgroundColor: ag.color }}
                  >
                    {ag.avatar}
                  </span>
                  <div className="min-w-0">
                    <div className="text-ui font-semibold text-fg truncate">{ag.name}</div>
                    <div className="text-2xs font-mono text-fg-faint truncate">{ag.providerId}</div>
                  </div>
                </div>
                <span className={`chip ${tone}`}>{health ? (health.online ? '在线' : '离线') : ag.status}</span>
              </div>
              <div className="text-xs text-fg-muted leading-relaxed">{ag.role}</div>
              {circuit && (
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-line">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className={`chip ${circuitTone}`}>{circuitLabel}</span>
                    {circuit.totalFailovers > 0 && (
                      <span className="text-2xs font-mono tabular-nums text-fg-faint">
                        降级 {circuit.totalFailovers}次
                      </span>
                    )}
                  </div>
                  {circuit.state !== 'closed' && (
                    <button
                      type="button"
                      onClick={() => void resetCircuit(ag.providerId)}
                      className="btn btn-secondary btn-sm h-6 px-2 text-2xs shrink-0"
                    >
                      <RotateCcw className="w-3 h-3" /> 重置熔断
                    </button>
                  )}
                </div>
              )}
              {health?.version && <div className="text-2xs font-mono text-fg-faint">v: {health.version}</div>}
              {health?.error && (
                <div className="text-2xs text-warning truncate" title={health.error}>
                  {health.error}
                </div>
              )}
            </div>
          );
        })}
    </div>
  );
}

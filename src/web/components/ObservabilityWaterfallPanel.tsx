import { useCallback, useEffect, useState } from 'react';
import { Activity, RefreshCw, Save, Send } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

interface SpanItem {
  id: string;
  spanId: string;
  kind: 'agent_turn' | 'builtin_tool' | 'verify_gate' | 'dlp_guard' | 'failover';
  name: string;
  status: 'ok' | 'error';
  startMs: number;
  endMs: number;
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
}

interface WaterfallPayload {
  sessionId: string;
  title: string;
  traceId: string;
  minStartMs: number;
  maxEndMs: number;
  totalSpanMs: number;
  spanCount: number;
  spans: SpanItem[];
}

interface OtlpConfigItem {
  enabled: boolean;
  endpoint: string;
  serviceName: string;
  headersEnv: string;
}

const KIND_COLOR: Record<SpanItem['kind'], string> = {
  agent_turn: 'var(--accent)',
  builtin_tool: 'var(--info)',
  verify_gate: 'var(--success)',
  dlp_guard: 'var(--warning)',
  failover: 'var(--danger)',
};

export function ObservabilityWaterfallPanel() {
  const sessions = useAppStore((s) => s.sessions);
  const pushToast = useAppStore((s) => s.pushToast);

  const [sessionId, setSessionId] = useState(sessions[0]?.id || '');
  const [waterfall, setWaterfall] = useState<WaterfallPayload | null>(null);
  const [selectedSpan, setSelectedSpan] = useState<SpanItem | null>(null);
  const [loading, setLoading] = useState(false);

  const [otlp, setOtlp] = useState<OtlpConfigItem>({
    enabled: false,
    endpoint: '',
    serviceName: 'agentbridge-hub',
    headersEnv: '',
  });
  const [savingOtlp, setSavingOtlp] = useState(false);
  const [testingOtlp, setTestingOtlp] = useState(false);

  useEffect(() => {
    if (!sessionId && sessions[0]?.id) setSessionId(sessions[0].id);
  }, [sessionId, sessions]);

  const loadWaterfall = useCallback(async (sid: string) => {
    if (!sid) return;
    setLoading(true);
    try {
      const res = await apiFetch<WaterfallPayload>(`/api/sessions/${sid}/waterfall`);
      setWaterfall(res);
      setSelectedSpan(res.spans[0] || null);
    } catch {
      setWaterfall(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadOtlp = useCallback(async () => {
    try {
      const res = await apiFetch<{ config: OtlpConfigItem }>('/api/ops/otlp');
      if (res.config) setOtlp(res.config);
    } catch {}
  }, []);

  useEffect(() => {
    void loadOtlp();
  }, [loadOtlp]);

  useEffect(() => {
    if (sessionId) void loadWaterfall(sessionId);
  }, [sessionId, loadWaterfall]);

  const saveOtlp = async () => {
    setSavingOtlp(true);
    try {
      await apiFetch('/api/ops/otlp', { method: 'PATCH', body: JSON.stringify(otlp) });
      pushToast({ level: 'success', message: 'OTLP 导出配置已保存' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSavingOtlp(false);
    }
  };

  const testOtlp = async () => {
    setTestingOtlp(true);
    try {
      const res = await apiFetch<{ ok: boolean; statusCode: number | null; error?: string }>('/api/ops/otlp/test', {
        method: 'POST',
        body: JSON.stringify({ endpoint: otlp.endpoint }),
      });
      pushToast({
        level: res.ok ? 'success' : 'error',
        message: res.ok ? `OTLP 测试 Span 推送成功 (HTTP ${res.statusCode})` : `推送失败: ${res.error || res.statusCode}`,
      });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '推送失败' });
    } finally {
      setTestingOtlp(false);
    }
  };

  const spans = waterfall?.spans.slice(0, 40) || [];
  const rowH = 26;
  const svgH = Math.max(84, spans.length * rowH + 24);
  const labelW = 190;
  const trackW = 460;
  const totalW = labelW + trackW + 64;

  return (
    <div data-testid="observability-waterfall-panel" className="card p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-accent-text" />
          <div>
            <div className="text-ui font-semibold text-fg">Session Trace 瀑布图 & OTLP/HTTP 可观测性</div>
            <div className="text-xs text-fg-muted">零依赖 SVG 耗时剖析（Agent 回合 / 工具调用 / 验证门禁 / DLP / 降级）与 OpenTelemetry JSON 导出</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <select value={sessionId} onChange={(e) => setSessionId(e.target.value)} className="select h-8 text-xs max-w-[220px]">
            {sessions.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
          </select>
          <button type="button" onClick={() => void loadWaterfall(sessionId)} disabled={loading || !sessionId} className="btn btn-secondary btn-sm">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
          </button>
        </div>
      </div>

      {spans.length === 0 ? (
        <div className="rounded-xl border border-line bg-canvas p-6 text-center text-xs text-fg-muted">
          当前会话暂无可展示的 Span 轨迹（执行一次回合或验证门禁后将自动呈现）
        </div>
      ) : (
        <div className="space-y-3">
          <div className="rounded-xl border border-line bg-canvas p-2.5 overflow-x-auto">
            <svg viewBox={`0 0 ${totalW} ${svgH}`} className="w-full min-w-[640px] h-auto" role="img" aria-label="Session Trace Waterfall">
              <line x1={labelW} y1={10} x2={labelW} y2={svgH - 8} stroke="var(--line)" strokeWidth="1" />
              <line x1={labelW + trackW / 2} y1={10} x2={labelW + trackW / 2} y2={svgH - 8} stroke="var(--line)" strokeDasharray="3 3" strokeWidth="1" />
              {spans.map((sp, idx) => {
                const y = 14 + idx * rowH;
                const total = Math.max(1, waterfall!.totalSpanMs);
                const xOff = Math.max(0, Math.min(trackW - 6, ((sp.startMs - waterfall!.minStartMs) / total) * trackW));
                const barW = Math.max(6, Math.min(trackW - xOff, (sp.durationMs / total) * trackW));
                const fill = sp.status === 'error' ? 'var(--danger)' : KIND_COLOR[sp.kind] || 'var(--accent)';
                const isSel = selectedSpan?.id === sp.id;
                return (
                  <g key={sp.id} className="cursor-pointer" onClick={() => setSelectedSpan(sp)}>
                    {isSel && <rect x={2} y={y - 2} width={totalW - 4} height={rowH - 2} rx={6} fill="var(--hover)" opacity={0.6} />}
                    <text x={8} y={y + 13} fontSize="11" fill="var(--fg-2)" fontFamily="var(--font-mono)">
                      {sp.name.length > 24 ? `${sp.name.slice(0, 23)}…` : sp.name}
                    </text>
                    <rect x={labelW + xOff} y={y + 3} width={barW} height={14} rx={4} fill={fill} opacity={0.88} />
                    <text x={labelW + trackW + 8} y={y + 13} fontSize="10" fill="var(--fg-muted)" fontFamily="var(--font-mono)">
                      {sp.durationMs}ms
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          {selectedSpan && (
            <div className="rounded-xl border border-line bg-elevated/60 p-3 space-y-1.5 text-xs">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-mono font-semibold text-fg">{selectedSpan.name}</span>
                <div className="flex items-center gap-1.5 font-mono">
                  <span className={`chip ${selectedSpan.status === 'ok' ? 'tone-success' : 'tone-danger'}`}>{selectedSpan.status}</span>
                  <span className="chip tone-neutral">{selectedSpan.kind}</span>
                  <span className="chip tone-neutral tabular-nums">{selectedSpan.durationMs}ms</span>
                </div>
              </div>
              <div className="flex flex-wrap gap-2 pt-1 font-mono text-2xs text-fg-muted">
                {Object.entries(selectedSpan.attributes).map(([k, v]) => (
                  <span key={k} className="rounded bg-canvas px-1.5 py-0.5 border border-line">
                    {k}={String(v)}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="pt-3 border-t border-line space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="section-label">OTLP / HTTP JSON 导出配置（Jaeger / Tempo / Langfuse / Phoenix）</span>
          <label className="inline-flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
            <input type="checkbox" checked={otlp.enabled} onChange={(e) => setOtlp((p) => ({ ...p, enabled: e.target.checked }))} />
            <span>启用自动推送</span>
          </label>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
          <input value={otlp.endpoint} onChange={(e) => setOtlp((p) => ({ ...p, endpoint: e.target.value }))} placeholder="http://127.0.0.1:4318/v1/traces" className="input font-mono text-xs md:col-span-2" />
          <input value={otlp.headersEnv} onChange={(e) => setOtlp((p) => ({ ...p, headersEnv: e.target.value.toUpperCase() }))} placeholder="鉴权头环境变量名 (如 OTLP_HEADERS)" className="input font-mono text-xs" />
        </div>
        <div className="flex items-center justify-end gap-2">
          <button type="button" disabled={testingOtlp || !otlp.endpoint.trim()} onClick={() => void testOtlp()} className="btn btn-secondary btn-sm">
            <Send className="w-3.5 h-3.5" /> {testingOtlp ? '推送中...' : '发送测试 Span'}
          </button>
          <button type="button" disabled={savingOtlp} onClick={() => void saveOtlp()} className="btn btn-primary btn-sm">
            <Save className="w-3.5 h-3.5" /> 保存 OTLP
          </button>
        </div>
      </div>
    </div>
  );
}

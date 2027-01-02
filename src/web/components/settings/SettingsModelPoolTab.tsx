import { useCallback, useEffect, useState } from 'react';
import { Compass, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { Agent } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { CustomAgentsSection } from './CustomAgentsSection';

type CapabilityTag = 'coding' | 'vision' | 'reasoning' | 'fast' | 'long_context';
type RoutingStrategy = 'cost_first' | 'latency_first' | 'balanced' | 'quality_first';
type ModelProtocol = 'openai_compat' | 'anthropic' | 'gemini_native';

interface PoolEndpointItem {
  id: string;
  providerId: string;
  name: string;
  enabled: boolean;
  protocol?: ModelProtocol;
  enableBuiltinTools?: boolean;
  baseUrl: string;
  apiKeyEnv: string;
  hasApiKey: boolean;
  defaultModel: string;
  capabilities: CapabilityTag[];
  costInputPer1m: number;
  costOutputPer1m: number;
  priority: number;
  lastLatencyMs: number | null;
  circuit?: { state: string };
}

const ALL_CAPS: CapabilityTag[] = ['coding', 'vision', 'reasoning', 'fast', 'long_context'];
const QUICK_TEMPLATES: Array<{
  label: string; name: string; protocol: ModelProtocol; baseUrl: string; apiKeyEnv: string;
  defaultModel: string; capabilities: CapabilityTag[]; costIn: number; costOut: number;
}> = [
  { label: 'Ollama', name: 'Ollama Local', protocol: 'openai_compat', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyEnv: '', defaultModel: 'qwen2.5-coder:14b', capabilities: ['coding', 'fast'], costIn: 0, costOut: 0 },
  { label: 'DeepSeek', name: 'DeepSeek', protocol: 'openai_compat', baseUrl: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-chat', capabilities: ['coding', 'reasoning'], costIn: 0.27, costOut: 1.1 },
  { label: 'Anthropic', name: 'Claude Native', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKeyEnv: 'ANTHROPIC_API_KEY', defaultModel: 'claude-sonnet-4-20250514', capabilities: ['coding', 'reasoning', 'vision'], costIn: 3, costOut: 15 },
  { label: 'Gemini', name: 'Gemini Native', protocol: 'gemini_native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', defaultModel: 'gemini-2.5-flash', capabilities: ['coding', 'vision', 'fast'], costIn: 0.15, costOut: 0.6 },
];

export function SettingsModelPoolTab() {
  const pushToast = useAppStore((s) => s.pushToast);
  const [endpoints, setEndpoints] = useState<PoolEndpointItem[]>([]);
  const [customAgents, setCustomAgents] = useState<Agent[]>([]);
  const [strategy, setStrategy] = useState<RoutingStrategy>('balanced');
  const [probingId, setProbingId] = useState<string | null>(null);
  const [resolveCap, setResolveCap] = useState('coding');
  const [resolvePreview, setResolvePreview] = useState('');
  const [form, setForm] = useState({
    name: '',
    protocol: 'openai_compat' as ModelProtocol,
    enableBuiltinTools: true,
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: '',
    defaultModel: '',
    capabilities: ['coding'] as CapabilityTag[],
    costInputPer1m: 0,
    costOutputPer1m: 0,
    priority: 100,
  });

  const loadPool = useCallback(async () => {
    try {
      const res = await apiFetch<{ endpoints: PoolEndpointItem[]; routing: { strategy: RoutingStrategy }; customAgents: Agent[] }>(
        '/api/model-pool/endpoints'
      );
      setEndpoints(res.endpoints || []);
      setCustomAgents(res.customAgents || []);
      if (res.routing?.strategy) setStrategy(res.routing.strategy);
    } catch {}
  }, []);

  useEffect(() => {
    void loadPool();
  }, [loadPool]);

  const toggleCap = (cap: CapabilityTag) =>
    setForm((p) => ({
      ...p,
      capabilities: p.capabilities.includes(cap) ? p.capabilities.filter((c) => c !== cap) : [...p.capabilities, cap],
    }));

  const addEndpoint = async () => {
    if (!form.name.trim() || !form.baseUrl.trim() || !form.defaultModel.trim()) {
      pushToast({ level: 'warn', message: '请填写端点名称、Base URL 与默认模型' });
      return;
    }
    try {
      await apiFetch('/api/model-pool/endpoints', {
        method: 'POST',
        body: JSON.stringify({
          name: form.name.trim(),
          protocol: form.protocol,
          enableBuiltinTools: form.enableBuiltinTools,
          baseUrl: form.baseUrl.trim(),
          apiKeyEnv: form.apiKeyEnv.trim(),
          defaultModel: form.defaultModel.trim(),
          capabilities: form.capabilities,
          supportsVision: form.capabilities.includes('vision'),
          costInputPer1m: Number(form.costInputPer1m) || 0,
          costOutputPer1m: Number(form.costOutputPer1m) || 0,
          priority: Number(form.priority) || 100,
        }),
      });
      setForm((p) => ({ ...p, name: '', defaultModel: '' }));
      pushToast({ level: 'success', message: '已添加模型池端点并热注册到路由表' });
      await loadPool();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '添加失败' });
    }
  };

  const saveStrategy = async (next: RoutingStrategy) => {
    setStrategy(next);
    try {
      await apiFetch('/api/model-pool/routing', { method: 'PUT', body: JSON.stringify({ strategy: next }) });
      pushToast({ level: 'success', message: `已切换智能路由策略：${next}` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '更新失败' });
    }
  };

  const testResolve = async () => {
    try {
      const res = await apiFetch<{ providerId: string | null; model: string | null; candidates: Array<{ reason: string }> }>(
        '/api/model-pool/resolve',
        { method: 'POST', body: JSON.stringify({ requiredCapabilities: resolveCap ? [resolveCap] : [], preferredStrategy: strategy }) }
      );
      setResolvePreview(
        res.providerId ? `命中 ${res.providerId} (${res.model}) — ${res.candidates[0]?.reason || ''}` : '未匹配到满足条件且未熔断的端点'
      );
    } catch (err) {
      setResolvePreview(err instanceof Error ? err.message : '选路失败');
    }
  };

  return (
    <div className="space-y-4">
      <div className="card p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-ui font-semibold text-fg">
            <Compass className="w-4 h-4 text-accent-text" />
            <span>智能选路策略（与 M8 熔断器联动）</span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {(['balanced', 'cost_first', 'latency_first', 'quality_first'] as RoutingStrategy[]).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => void saveStrategy(st)}
                className={`px-2.5 h-7 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                  strategy === st ? 'bg-accent text-white shadow-card' : 'bg-elevated text-fg-muted hover:text-fg'
                }`}
              >
                {st}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <select value={resolveCap} onChange={(e) => setResolveCap(e.target.value)} className="select h-7 text-xs" aria-label="试算能力">
            <option value="">任意能力</option>
            {ALL_CAPS.map((c) => (
              <option key={c} value={c}>需具备 {c}</option>
            ))}
          </select>
          <button type="button" onClick={() => void testResolve()} className="btn btn-secondary btn-sm">试算当前路由</button>
          {resolvePreview && <span className="text-xs font-mono text-fg-2 truncate">{resolvePreview}</span>}
        </div>
      </div>

      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <div className="text-ui font-semibold text-fg">添加多协议模型池端点（OpenAI / Anthropic / Gemini）</div>
            <div className="text-xs text-fg-muted">仅保存环境变量名（绝不落盘明文密钥），支持内置读仓与受控补丁工具</div>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {QUICK_TEMPLATES.map((tpl) => (
              <button
                key={tpl.label}
                type="button"
                onClick={() =>
                  setForm((p) => ({
                    ...p,
                    name: tpl.name,
                    protocol: tpl.protocol,
                    baseUrl: tpl.baseUrl,
                    apiKeyEnv: tpl.apiKeyEnv,
                    defaultModel: tpl.defaultModel,
                    capabilities: tpl.capabilities,
                    costInputPer1m: tpl.costIn,
                    costOutputPer1m: tpl.costOut,
                  }))
                }
                className="btn btn-ghost btn-sm h-6 px-2 text-2xs"
              >
                {tpl.label}
              </button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} placeholder="端点名称" className="input text-xs" />
          <select value={form.protocol} onChange={(e) => setForm((p) => ({ ...p, protocol: e.target.value as ModelProtocol }))} className="select text-xs font-mono">
            <option value="openai_compat">openai_compat (OpenAI / DeepSeek / Ollama)</option>
            <option value="anthropic">anthropic (Messages API)</option>
            <option value="gemini_native">gemini_native (Google Gemini API)</option>
          </select>
          <input value={form.baseUrl} onChange={(e) => setForm((p) => ({ ...p, baseUrl: e.target.value }))} placeholder="Base URL" className="input font-mono text-xs" />
          <input value={form.defaultModel} onChange={(e) => setForm((p) => ({ ...p, defaultModel: e.target.value }))} placeholder="默认模型" className="input font-mono text-xs" />
          <input value={form.apiKeyEnv} onChange={(e) => setForm((p) => ({ ...p, apiKeyEnv: e.target.value.toUpperCase() }))} placeholder="API Key 环境变量名（本地可留空）" className="input font-mono text-xs" />
          <label className="flex items-center gap-2 text-xs text-fg-2 px-1 cursor-pointer">
            <input type="checkbox" checked={form.enableBuiltinTools} onChange={(e) => setForm((p) => ({ ...p, enableBuiltinTools: e.target.checked }))} />
            <span>启用内置读仓与受控补丁工具（6 tools）</span>
          </label>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <label className="space-y-1">
            <span className="text-2xs text-fg-muted">输入 $/1M</span>
            <input type="number" step="0.01" min={0} value={form.costInputPer1m} onChange={(e) => setForm((p) => ({ ...p, costInputPer1m: Number(e.target.value) || 0 }))} className="input h-7 font-mono text-xs tabular-nums" />
          </label>
          <label className="space-y-1">
            <span className="text-2xs text-fg-muted">输出 $/1M</span>
            <input type="number" step="0.01" min={0} value={form.costOutputPer1m} onChange={(e) => setForm((p) => ({ ...p, costOutputPer1m: Number(e.target.value) || 0 }))} className="input h-7 font-mono text-xs tabular-nums" />
          </label>
          <label className="space-y-1">
            <span className="text-2xs text-fg-muted">优先级</span>
            <input type="number" min={1} max={1000} value={form.priority} onChange={(e) => setForm((p) => ({ ...p, priority: Number(e.target.value) || 100 }))} className="input h-7 font-mono text-xs tabular-nums" />
          </label>
        </div>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 flex-wrap">
            {ALL_CAPS.map((cap) => (
              <button
                key={cap}
                type="button"
                onClick={() => toggleCap(cap)}
                className={`px-2 h-6 rounded-md text-2xs font-mono border cursor-pointer ${
                  form.capabilities.includes(cap) ? 'border-accent/60 bg-accent-soft text-fg' : 'border-line bg-elevated text-fg-muted'
                }`}
              >
                {cap}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => void addEndpoint()} className="btn btn-primary btn-sm">
            <Plus className="w-3.5 h-3.5" /> 添加端点
          </button>
        </div>
      </div>

      {endpoints.length > 0 && (
        <div className="space-y-2">
          {endpoints.map((ep) => (
            <div key={ep.id} className="card p-3 flex items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-ui font-semibold text-fg truncate">{ep.name}</span>
                  <span className="chip tone-neutral font-mono">{ep.defaultModel}</span>
                  {ep.protocol && ep.protocol !== 'openai_compat' && <span className="chip tone-accent font-mono">{ep.protocol}</span>}
                  {ep.enableBuiltinTools !== false && <span className="chip tone-neutral font-mono">tools</span>}
                  {ep.capabilities.map((c) => (
                    <span key={c} className={`chip font-mono ${c === 'vision' ? 'tone-accent' : 'tone-info'}`}>{c}</span>
                  ))}
                  {ep.apiKeyEnv && (
                    <span className={`chip font-mono ${ep.hasApiKey ? 'tone-success' : 'tone-warning'}`}>
                      {ep.apiKeyEnv} {ep.hasApiKey ? '已就绪' : '未设'}
                    </span>
                  )}
                  {ep.circuit?.state && ep.circuit.state !== 'closed' && (
                    <span className="chip tone-danger font-mono">熔断:{ep.circuit.state}</span>
                  )}
                </div>
                <div className="text-2xs font-mono text-fg-faint truncate tabular-nums">
                  {ep.providerId} · {ep.baseUrl}
                  {ep.lastLatencyMs != null ? ` · ${ep.lastLatencyMs}ms` : ''} · ${ep.costInputPer1m}/${ep.costOutputPer1m}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={probingId === ep.id}
                  onClick={async () => {
                    setProbingId(ep.id);
                    try {
                      const res = await apiFetch<{ ok: boolean; latencyMs: number; models: string[]; error?: string }>(
                        `/api/model-pool/endpoints/${ep.id}/probe`,
                        { method: 'POST' }
                      );
                      pushToast({
                        level: res.ok ? 'success' : 'warn',
                        message: res.ok ? `探活成功 (${res.latencyMs}ms, ${res.models.length} 模型)` : `探活失败：${res.error || '离线'}`,
                      });
                      await loadPool();
                    } finally {
                      setProbingId(null);
                    }
                  }}
                  className="btn btn-secondary btn-sm"
                >
                  <RefreshCw className={`w-3 h-3 ${probingId === ep.id ? 'animate-spin' : ''}`} /> 探测
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await apiFetch(`/api/model-pool/endpoints/${ep.id}`, { method: 'DELETE' });
                    await loadPool();
                  }}
                  aria-label="删除端点"
                  className="btn btn-ghost btn-icon-sm text-fg-faint hover:text-danger"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <CustomAgentsSection endpoints={endpoints} customAgents={customAgents} onChanged={loadPool} />
    </div>
  );
}

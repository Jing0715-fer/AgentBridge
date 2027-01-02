import { useCallback, useEffect, useState } from 'react';
import { Bell, Cpu, Play, Plug, Plus, RefreshCw, Save, Shield, Trash2, X } from 'lucide-react';
import {
  DEFAULT_FAILOVER_CHAINS,
  type ExternalMcpServer,
  type ExternalMcpTransport,
  type PermissionTier,
} from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export function SettingsModal() {
  const open = useAppStore((s) => s.settingsOpen);
  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const config = useAppStore((s) => s.config);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<'policy' | 'providers' | 'mcp' | 'guardrails'>('policy');
  const [mode, setMode] = useState<PermissionTier>('approval_required');
  const [defaultWs, setDefaultWs] = useState('');
  const [allowedDirsText, setAllowedDirsText] = useState('');
  const [protectSystem, setProtectSystem] = useState(true);
  const [allowlistText, setAllowlistText] = useState('');

  // Providers
  const [wbModel, setWbModel] = useState('');
  const [wbEffort, setWbEffort] = useState('medium');
  const [wbFallback, setWbFallback] = useState('');
  const [cxTransport, setCxTransport] = useState<'mcp' | 'cli'>('mcp');
  const [cxModel, setCxModel] = useState('');
  const [cxEffort, setCxEffort] = useState('medium');
  const [claudeEnabled, setClaudeEnabled] = useState(false);
  const [claudeModel, setClaudeModel] = useState('');
  const [oaiEnabled, setOaiEnabled] = useState(false);
  const [oaiBaseUrl, setOaiBaseUrl] = useState('');
  const [oaiModel, setOaiModel] = useState('');

  // M8 Failover & Circuit Breaker
  const [failoverEnabled, setFailoverEnabled] = useState(true);
  const [failoverThreshold, setFailoverThreshold] = useState(2);
  const [failoverCooldownSec, setFailoverCooldownSec] = useState(120);
  const [failoverChains, setFailoverChains] = useState<Record<string, string>>({});

  // M9 External MCP Servers
  const [extServers, setExtServers] = useState<ExternalMcpServer[]>([]);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<ExternalMcpTransport>('stdio');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgsText, setMcpArgsText] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpReadOnly, setMcpReadOnly] = useState(true);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [toolCallOut, setToolCallOut] = useState<{ serverId: string; toolName: string; text: string } | null>(null);

  // Guardrails & Webhook
  const [safeEnabled, setSafeEnabled] = useState(true);
  const [minCooldown, setMinCooldown] = useState(15);
  const [maxPerHour, setMaxPerHour] = useState(30);
  const [blockPush, setBlockPush] = useState(false);
  const [webhookInput, setWebhookInput] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !config) return;
    setMode(config.writePolicy.mode);
    setDefaultWs(config.writePolicy.defaultWorkspace);
    setAllowedDirsText(config.writePolicy.allowedDirs.join('\n'));
    setProtectSystem(config.writePolicy.protectSystemDirs);
    setAllowlistText(config.writePolicy.verifyCommandAllowlist.join('\n'));
    setWbModel(config.workbuddy.model);
    setWbEffort(config.workbuddy.effort);
    setWbFallback(config.workbuddy.fallbackModel);
    setCxTransport(config.codex.transport);
    setCxModel(config.codex.model);
    setCxEffort(config.codex.effort);
    setClaudeEnabled(config.claudeCode.enabled);
    setClaudeModel(config.claudeCode.model);
    setOaiEnabled(config.openaiCompat.enabled);
    setOaiBaseUrl(config.openaiCompat.baseUrl);
    setOaiModel(config.openaiCompat.model);
    const fo = config.failover;
    setFailoverEnabled(fo?.enabled !== false);
    setFailoverThreshold(fo?.failureThreshold ?? 2);
    setFailoverCooldownSec(fo?.cooldownSec ?? 120);
    const chainsObj = fo?.chains ?? DEFAULT_FAILOVER_CHAINS;
    const textChains: Record<string, string> = {};
    for (const k of Object.keys(DEFAULT_FAILOVER_CHAINS)) {
      textChains[k] = (chainsObj[k] || DEFAULT_FAILOVER_CHAINS[k] || []).join(', ');
    }
    setFailoverChains(textChains);
    setSafeEnabled(config.subscriptionSafe.enabled);
    setMinCooldown(config.subscriptionSafe.minCooldownSec);
    setMaxPerHour(config.subscriptionSafe.maxMessagesPerHour);
    setBlockPush(config.subscriptionSafe.blockUnattendedPush);
    setWebhookInput('');
  }, [open, config]);

  const loadExternalMcp = useCallback(async () => {
    try {
      const res = await apiFetch<{ servers: ExternalMcpServer[] }>('/api/mcp/external');
      setExtServers(res.servers || []);
    } catch {}
  }, []);

  useEffect(() => {
    if (open && tab === 'mcp') {
      void loadExternalMcp();
    }
  }, [open, tab, loadExternalMcp]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, saving, setOpen]);

  if (!open || !config) return null;

  const handleSave = async () => {
    setSaving(true);
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({
          writePolicy: {
            mode,
            defaultWorkspace: defaultWs.trim(),
            allowedDirs: allowedDirsText
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean),
            protectSystemDirs: protectSystem,
            verifyCommandAllowlist: allowlistText
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean),
          },
          workbuddy: { model: wbModel.trim(), effort: wbEffort, fallbackModel: wbFallback.trim() },
          codex: { transport: cxTransport, model: cxModel.trim(), effort: cxEffort },
          claudeCode: { enabled: claudeEnabled, model: claudeModel.trim() },
          openaiCompat: { enabled: oaiEnabled, baseUrl: oaiBaseUrl.trim(), model: oaiModel.trim() },
          failover: {
            enabled: failoverEnabled,
            failureThreshold: Math.max(1, Math.min(10, failoverThreshold)),
            cooldownSec: Math.max(10, Math.min(1800, failoverCooldownSec)),
            chains: Object.fromEntries(
              Object.entries(failoverChains).map(([k, v]) => [
                k,
                v
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
              ])
            ),
          },
          subscriptionSafe: {
            enabled: safeEnabled,
            minCooldownSec: minCooldown,
            maxMessagesPerHour: maxPerHour,
            blockUnattendedPush: blockPush,
          },
        }),
      });
      if (webhookInput.trim()) {
        await apiFetch('/api/config/webhook', {
          method: 'POST',
          body: JSON.stringify({ webhookUrl: webhookInput.trim() }),
        });
      }
      pushToast({ level: 'success', message: '全局配置已生效' });
      setOpen(false);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  const testWebhook = async () => {
    try {
      if (webhookInput.trim()) {
        await apiFetch('/api/config/webhook', {
          method: 'POST',
          body: JSON.stringify({ webhookUrl: webhookInput.trim() }),
        });
      }
      await apiFetch('/api/config/webhook/test', { method: 'POST' });
      pushToast({ level: 'success', message: 'Webhook 测试推送成功' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Webhook 测试失败' });
    }
  };

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="系统与安全设置"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) setOpen(false);
      }}
    >
      <div className="panel w-full max-w-2xl max-h-[88vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-line shrink-0">
          <h2 className="text-sm font-semibold tracking-tight text-fg">系统与安全策略设置</h2>
          <button type="button" onClick={() => setOpen(false)} aria-label="关闭" className="btn btn-ghost btn-icon-sm">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Segmented Control Tabs */}
        <div className="px-5 py-2.5 border-b border-line shrink-0">
          <div className="grid grid-cols-4 gap-1 rounded-lg bg-elevated p-1" role="tablist">
            {[
              { id: 'policy', label: '权限工作区', icon: <Shield className="w-3.5 h-3.5" /> },
              { id: 'providers', label: '模型与降级', icon: <Cpu className="w-3.5 h-3.5" /> },
              { id: 'mcp', label: '外部 MCP', icon: <Plug className="w-3.5 h-3.5" /> },
              { id: 'guardrails', label: '限流与通知', icon: <Bell className="w-3.5 h-3.5" /> },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id as typeof tab)}
                className={`flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium transition-all cursor-pointer ${
                  tab === t.id ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
                }`}
              >
                <span className={tab === t.id ? 'text-accent-text' : ''}>{t.icon}</span>
                <span>{t.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-ui">
          {tab === 'policy' && (
            <>
              <div className="space-y-2">
                <div className="section-label">本地写盘与执行权限上限（不可被 API/MCP 绕过）</div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {[
                    { id: 'read_only', label: 'L0 只读拦截' },
                    { id: 'approval_required', label: 'L1 逐次审批' },
                    { id: 'auto_allow_workspace', label: 'L2 工作区自动' },
                    { id: 'full_access', label: 'L3 完全放行' },
                  ].map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setMode(item.id as PermissionTier)}
                      className={`rounded-lg border px-2.5 h-9 text-xs font-medium transition-all cursor-pointer ${
                        mode === item.id
                          ? 'border-accent/60 bg-accent-soft text-fg shadow-card'
                          : 'border-line-strong bg-elevated/50 text-fg-muted hover:bg-hover hover:text-fg-2'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">默认工作区根目录</span>
                <input
                  type="text"
                  value={defaultWs}
                  onChange={(e) => setDefaultWs(e.target.value)}
                  className="input font-mono text-xs"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">允许的工作区白名单（每行一个绝对路径）</span>
                <textarea
                  rows={3}
                  value={allowedDirsText}
                  onChange={(e) => setAllowedDirsText(e.target.value)}
                  className="textarea font-mono text-xs"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">免确认验证命令白名单前缀（每行一条）</span>
                <textarea
                  rows={3}
                  value={allowlistText}
                  onChange={(e) => setAllowlistText(e.target.value)}
                  className="textarea font-mono text-xs"
                />
              </label>

              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={protectSystem}
                  onChange={(e) => setProtectSystem(e.target.checked)}
                  className="rounded accent-[var(--accent)]"
                />
                <span className="text-xs text-fg-2">
                  强制保护系统目录与敏感凭据目录（Windows / .ssh / .codex/auth.json）
                </span>
              </label>
            </>
          )}

          {tab === 'providers' && (
            <div className="space-y-3.5">
              <div className="card p-4 space-y-3">
                <div className="text-ui font-semibold text-fg">Codex CLI / MCP</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">传输方式</span>
                    <select
                      value={cxTransport}
                      onChange={(e) => setCxTransport(e.target.value as 'mcp' | 'cli')}
                      className="select w-full"
                    >
                      <option value="mcp">MCP (自动回退 CLI)</option>
                      <option value="cli">CLI (codex exec)</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">模型</span>
                    <input value={cxModel} onChange={(e) => setCxModel(e.target.value)} className="input font-mono text-xs" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">推理深度</span>
                    <select value={cxEffort} onChange={(e) => setCxEffort(e.target.value)} className="select w-full">
                      <option value="auto">auto</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                    </select>
                  </label>
                </div>
              </div>

              <div className="card p-4 space-y-3">
                <div className="text-ui font-semibold text-fg">WorkBuddy CLI (codebuddy -p)</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">主力模型</span>
                    <input value={wbModel} onChange={(e) => setWbModel(e.target.value)} className="input font-mono text-xs" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">推理深度</span>
                    <select value={wbEffort} onChange={(e) => setWbEffort(e.target.value)} className="select w-full">
                      <option value="auto">auto</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="max">max</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">限流备选模型</span>
                    <input
                      value={wbFallback}
                      onChange={(e) => setWbFallback(e.target.value)}
                      placeholder="留空不切换"
                      className="input font-mono text-xs"
                    />
                  </label>
                </div>
              </div>

              <div className="card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-ui font-semibold text-fg">Claude Code CLI</span>
                  <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={claudeEnabled}
                      onChange={(e) => setClaudeEnabled(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    <span>启用</span>
                  </label>
                </div>
                <input
                  value={claudeModel}
                  onChange={(e) => setClaudeModel(e.target.value)}
                  placeholder="模型别名（如 sonnet / opus，留空默认）"
                  className="input font-mono text-xs"
                />
              </div>

              <div className="card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-ui font-semibold text-fg">OpenAI-Compatible / 本地模型 (Ollama / vLLM)</span>
                  <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={oaiEnabled}
                      onChange={(e) => setOaiEnabled(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    <span>启用</span>
                  </label>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    value={oaiBaseUrl}
                    onChange={(e) => setOaiBaseUrl(e.target.value)}
                    placeholder="http://127.0.0.1:11434/v1"
                    className="input font-mono text-xs"
                  />
                  <input
                    value={oaiModel}
                    onChange={(e) => setOaiModel(e.target.value)}
                    placeholder="qwen2.5-coder:14b"
                    className="input font-mono text-xs"
                  />
                </div>
              </div>

              {/* M8 Provider Circuit Breaker & Cross-Provider Failover Chain */}
              <div className="card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-ui font-semibold text-fg">Provider 熔断器与跨 Provider 降级链</div>
                    <div className="text-xs text-fg-muted">
                      遇 429 / 超时 / 熔断时自动切下一健康 Provider 完成本轮，并在消息上显式打标降级接管
                    </div>
                  </div>
                  <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={failoverEnabled}
                      onChange={(e) => setFailoverEnabled(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    <span>启用降级</span>
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">连续故障熔断阈值 (次)</span>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={failoverThreshold}
                      onChange={(e) => setFailoverThreshold(Number(e.target.value) || 2)}
                      className="input font-mono tabular-nums"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">熔断冷却时长 (秒)</span>
                    <input
                      type="number"
                      min={10}
                      max={1800}
                      value={failoverCooldownSec}
                      onChange={(e) => setFailoverCooldownSec(Number(e.target.value) || 120)}
                      className="input font-mono tabular-nums"
                    />
                  </label>
                </div>
                <div className="space-y-2 pt-1">
                  {Object.keys(DEFAULT_FAILOVER_CHAINS).map((primary) => (
                    <div key={primary} className="grid grid-cols-[120px_1fr] items-center gap-2">
                      <span className="text-xs font-mono text-fg-2 truncate">{primary} →</span>
                      <input
                        value={failoverChains[primary] ?? ''}
                        onChange={(e) =>
                          setFailoverChains((prev) => ({ ...prev, [primary]: e.target.value }))
                        }
                        placeholder="逗号分隔备选 providerId（如 claude-code, workbuddy）"
                        className="input h-7 text-xs font-mono"
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {tab === 'mcp' && (
            <div className="space-y-3.5">
              <div className="card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-ui font-semibold text-fg">注册外部 MCP Server（探活与只读桥）</div>
                    <div className="text-xs text-fg-muted">
                      支持 stdio 或 Streamable HTTP，默认启用只读护栏，可供工作台探活及 OpenAI-Compat 本地模型桥接调用
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                    placeholder="服务名称（如 Local Docs MCP）"
                    className="input text-xs"
                  />
                  <select
                    value={mcpTransport}
                    onChange={(e) => setMcpTransport(e.target.value as ExternalMcpTransport)}
                    className="select w-full"
                  >
                    <option value="stdio">stdio（本地子进程）</option>
                    <option value="streamable_http">streamable_http（远程/本机 HTTP）</option>
                  </select>
                </div>
                {mcpTransport === 'stdio' ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input
                      value={mcpCommand}
                      onChange={(e) => setMcpCommand(e.target.value)}
                      placeholder="可执行命令（如 node / npx / uvx）"
                      className="input font-mono text-xs"
                    />
                    <input
                      value={mcpArgsText}
                      onChange={(e) => setMcpArgsText(e.target.value)}
                      placeholder="参数（空格分隔，如 mcp-server.mjs --profile read_only）"
                      className="input font-mono text-xs"
                    />
                  </div>
                ) : (
                  <input
                    value={mcpUrl}
                    onChange={(e) => setMcpUrl(e.target.value)}
                    placeholder="http://127.0.0.1:8787/mcp"
                    className="input font-mono text-xs"
                  />
                )}
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-2 text-xs text-fg-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={mcpReadOnly}
                      onChange={(e) => setMcpReadOnly(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    <span>强制只读安全护栏（拦截 delete / write / exec / push 类工具）</span>
                  </label>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!mcpName.trim()) {
                        pushToast({ level: 'warn', message: '请填写外部 MCP 名称' });
                        return;
                      }
                      try {
                        await apiFetch('/api/mcp/external', {
                          method: 'POST',
                          body: JSON.stringify({
                            name: mcpName.trim(),
                            transport: mcpTransport,
                            command: mcpCommand.trim(),
                            args: mcpArgsText
                              .split(/\s+/)
                              .map((s) => s.trim())
                              .filter(Boolean),
                            url: mcpUrl.trim(),
                            readOnly: mcpReadOnly,
                          }),
                        });
                        setMcpName('');
                        setMcpCommand('');
                        setMcpArgsText('');
                        setMcpUrl('');
                        pushToast({ level: 'success', message: '已注册外部 MCP 服务器' });
                        await loadExternalMcp();
                      } catch (err) {
                        pushToast({ level: 'error', message: err instanceof Error ? err.message : '注册失败' });
                      }
                    }}
                    className="btn btn-primary btn-sm shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" /> 添加
                  </button>
                </div>
              </div>

              {extServers.length === 0 ? (
                <div className="card p-6 text-center text-xs text-fg-muted">暂未注册外部 MCP Server</div>
              ) : (
                <div className="space-y-2.5">
                  {extServers.map((srv) => (
                    <div key={srv.id} className="card p-3.5 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-ui font-semibold text-fg truncate">{srv.name}</span>
                            <span className="chip tone-neutral font-mono">{srv.transport}</span>
                            <span
                              className={`chip ${
                                srv.lastStatus === 'online'
                                  ? 'tone-success'
                                  : srv.lastStatus === 'error'
                                    ? 'tone-danger'
                                    : 'tone-neutral'
                              }`}
                            >
                              {srv.lastStatus === 'online'
                                ? `在线 · ${srv.cachedTools.length} 工具`
                                : srv.lastStatus === 'error'
                                  ? '异常'
                                  : '未探测'}
                            </span>
                            {srv.readOnly && <span className="chip tone-info">只读</span>}
                          </div>
                          <div className="text-2xs font-mono text-fg-faint truncate mt-0.5">
                            {srv.transport === 'stdio' ? `${srv.command} ${srv.args.join(' ')}` : srv.url}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={probingId === srv.id}
                            onClick={async () => {
                              setProbingId(srv.id);
                              try {
                                await apiFetch(`/api/mcp/external/${srv.id}/probe`, { method: 'POST' });
                                pushToast({ level: 'success', message: `已完成「${srv.name}」探活` });
                                await loadExternalMcp();
                              } catch (err) {
                                pushToast({ level: 'error', message: err instanceof Error ? err.message : '探活失败' });
                                await loadExternalMcp();
                              } finally {
                                setProbingId(null);
                              }
                            }}
                            className="btn btn-secondary btn-sm"
                          >
                            <RefreshCw className={`w-3 h-3 ${probingId === srv.id ? 'animate-spin' : ''}`} /> 探活
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await apiFetch(`/api/mcp/external/${srv.id}`, { method: 'DELETE' });
                              await loadExternalMcp();
                            }}
                            aria-label="删除外部 MCP"
                            className="btn btn-ghost btn-icon-sm text-fg-faint hover:text-danger"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      {srv.lastError && <div className="text-xs text-danger break-words">{srv.lastError}</div>}
                      {srv.cachedTools.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {srv.cachedTools.slice(0, 12).map((t) => (
                            <button
                              key={t.name}
                              type="button"
                              title={t.description || t.name}
                              onClick={async () => {
                                try {
                                  const res = await apiFetch<{ text: string }>(`/api/mcp/external/${srv.id}/call`, {
                                    method: 'POST',
                                    body: JSON.stringify({ toolName: t.name, arguments: {} }),
                                  });
                                  setToolCallOut({ serverId: srv.id, toolName: t.name, text: res.text });
                                  pushToast({ level: 'success', message: `调用 ${t.name} 成功` });
                                } catch (err) {
                                  pushToast({
                                    level: 'error',
                                    message: err instanceof Error ? err.message : '工具调用失败',
                                  });
                                }
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-2 h-6 text-2xs font-mono text-fg-2 hover:border-accent/50 cursor-pointer"
                            >
                              <Play className="w-2.5 h-2.5 text-accent-text" /> {t.name}
                            </button>
                          ))}
                        </div>
                      )}
                      {toolCallOut && toolCallOut.serverId === srv.id && (
                        <pre className="max-h-32 overflow-y-auto rounded-lg border border-line bg-canvas p-2 font-mono text-2xs text-fg-2">
                          {`[${toolCallOut.toolName}]\n${toolCallOut.text.slice(0, 1500)}`}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'guardrails' && (
            <div className="space-y-3.5">
              <div className="card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-ui font-semibold text-fg">订阅防封限流护栏</span>
                  <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={safeEnabled}
                      onChange={(e) => setSafeEnabled(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    <span>启用护栏</span>
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">单 Agent 最小冷却 (秒)</span>
                    <input
                      type="number"
                      min={1}
                      max={300}
                      value={minCooldown}
                      onChange={(e) => setMinCooldown(Number(e.target.value) || 15)}
                      className="input font-mono tabular-nums"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-fg-muted">单 Agent 每小时上限 (条)</span>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      value={maxPerHour}
                      onChange={(e) => setMaxPerHour(Number(e.target.value) || 30)}
                      className="input font-mono tabular-nums"
                    />
                  </label>
                </div>
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={blockPush}
                    onChange={(e) => setBlockPush(e.target.checked)}
                    className="rounded accent-[var(--accent)]"
                  />
                  <span className="text-xs text-fg-2">拦截无人值守自动外推（仅允许人工触发）</span>
                </label>
              </div>

              <div className="card p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-ui font-semibold text-fg">飞书 / 自定义审批告警 Webhook</span>
                  <span className={`chip ${config.hasNotifyWebhook ? 'tone-success' : 'tone-neutral'}`}>
                    {config.hasNotifyWebhook ? '已配置' : '未配置'}
                  </span>
                </div>
                <div className="flex gap-2">
                  <input
                    type="password"
                    value={webhookInput}
                    onChange={(e) => setWebhookInput(e.target.value)}
                    placeholder="输入新的 Webhook URL（留空保持不变）"
                    className="input flex-1 font-mono text-xs"
                  />
                  <button type="button" onClick={() => void testWebhook()} className="btn btn-secondary shrink-0">
                    连通测试
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 px-5 py-3 border-t border-line bg-elevated/40 flex justify-end gap-2">
          <button type="button" onClick={() => setOpen(false)} className="btn btn-secondary">
            取消
          </button>
          <button type="button" onClick={() => void handleSave()} disabled={saving} className="btn btn-primary">
            <Save className="w-3.5 h-3.5" /> {saving ? '保存中...' : '保存并生效'}
          </button>
        </div>
      </div>
    </div>
  );
}

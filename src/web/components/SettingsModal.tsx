import { Suspense, lazy, useEffect, useState } from 'react';
import { Bell, Cpu, KeyRound, Layers, Plug, Save, Shield, X } from 'lucide-react';
import { DEFAULT_FAILOVER_CHAINS, type PermissionTier } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

const lazyTab = <T extends Record<string, any>, K extends keyof T>(loader: () => Promise<T>, key: K) =>
  lazy(() => loader().then((m) => ({ default: m[key] })));
const SettingsPolicyTab = lazyTab(() => import('./settings/SettingsPolicyTab'), 'SettingsPolicyTab');
const SettingsProvidersTab = lazyTab(() => import('./settings/SettingsProvidersTab'), 'SettingsProvidersTab');
const SettingsModelPoolTab = lazyTab(() => import('./settings/SettingsModelPoolTab'), 'SettingsModelPoolTab');
const SettingsMcpTab = lazyTab(() => import('./settings/SettingsMcpTab'), 'SettingsMcpTab');
const SettingsSecurityTab = lazyTab(() => import('./settings/SettingsSecurityTab'), 'SettingsSecurityTab');
const SettingsGuardrailsTab = lazyTab(() => import('./settings/SettingsGuardrailsTab'), 'SettingsGuardrailsTab');

type SettingsTabId = 'policy' | 'providers' | 'pool' | 'security' | 'mcp' | 'guardrails';

export function SettingsModal() {
  const open = useAppStore((s) => s.settingsOpen);
  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const config = useAppStore((s) => s.config);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<SettingsTabId>('policy');
  const [saving, setSaving] = useState(false);
  const [failoverChains, setFailoverChains] = useState<Record<string, string>>({});
  const [d, setD] = useState({
    mode: 'approval_required' as PermissionTier,
    defaultWs: '',
    allowedDirsText: '',
    protectSystem: true,
    allowlistText: '',
    wbModel: '',
    wbEffort: 'medium',
    wbFallback: '',
    cxTransport: 'mcp' as 'mcp' | 'cli',
    cxModel: '',
    cxEffort: 'medium',
    claudeEnabled: false,
    claudeModel: '',
    oaiEnabled: false,
    oaiBaseUrl: '',
    oaiModel: '',
    failoverEnabled: true,
    failoverThreshold: 2,
    failoverCooldownSec: 120,
    safeEnabled: true,
    minCooldown: 15,
    maxPerHour: 30,
    blockPush: false,
    webhookInput: '',
  });
  const setF = <K extends keyof typeof d>(k: K, v: (typeof d)[K]) => setD((p) => ({ ...p, [k]: v }));

  useEffect(() => {
    if (!open || !config) return;
    const fo = config.failover;
    const chainsObj = fo?.chains ?? DEFAULT_FAILOVER_CHAINS;
    setFailoverChains(
      Object.fromEntries(
        Object.keys(DEFAULT_FAILOVER_CHAINS).map((k) => [k, (chainsObj[k] || DEFAULT_FAILOVER_CHAINS[k] || []).join(', ')])
      )
    );
    setD({
      mode: config.writePolicy.mode,
      defaultWs: config.writePolicy.defaultWorkspace,
      allowedDirsText: config.writePolicy.allowedDirs.join('\n'),
      protectSystem: config.writePolicy.protectSystemDirs,
      allowlistText: config.writePolicy.verifyCommandAllowlist.join('\n'),
      wbModel: config.workbuddy.model,
      wbEffort: config.workbuddy.effort,
      wbFallback: config.workbuddy.fallbackModel,
      cxTransport: config.codex.transport,
      cxModel: config.codex.model,
      cxEffort: config.codex.effort,
      claudeEnabled: config.claudeCode.enabled,
      claudeModel: config.claudeCode.model,
      oaiEnabled: config.openaiCompat.enabled,
      oaiBaseUrl: config.openaiCompat.baseUrl,
      oaiModel: config.openaiCompat.model,
      failoverEnabled: fo?.enabled !== false,
      failoverThreshold: fo?.failureThreshold ?? 2,
      failoverCooldownSec: fo?.cooldownSec ?? 120,
      safeEnabled: config.subscriptionSafe.enabled,
      minCooldown: config.subscriptionSafe.minCooldownSec,
      maxPerHour: config.subscriptionSafe.maxMessagesPerHour,
      blockPush: config.subscriptionSafe.blockUnattendedPush,
      webhookInput: '',
    });
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, saving, setOpen]);

  if (!open || !config) return null;

  const lines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

  const handleSave = async () => {
    setSaving(true);
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({
          writePolicy: {
            mode: d.mode,
            defaultWorkspace: d.defaultWs.trim(),
            allowedDirs: lines(d.allowedDirsText),
            protectSystemDirs: d.protectSystem,
            verifyCommandAllowlist: lines(d.allowlistText),
          },
          workbuddy: { model: d.wbModel.trim(), effort: d.wbEffort, fallbackModel: d.wbFallback.trim() },
          codex: { transport: d.cxTransport, model: d.cxModel.trim(), effort: d.cxEffort },
          claudeCode: { enabled: d.claudeEnabled, model: d.claudeModel.trim() },
          openaiCompat: { enabled: d.oaiEnabled, baseUrl: d.oaiBaseUrl.trim(), model: d.oaiModel.trim() },
          failover: {
            enabled: d.failoverEnabled,
            failureThreshold: Math.max(1, Math.min(10, d.failoverThreshold)),
            cooldownSec: Math.max(10, Math.min(1800, d.failoverCooldownSec)),
            chains: Object.fromEntries(Object.entries(failoverChains).map(([k, v]) => [k, v.split(',').map((s) => s.trim()).filter(Boolean)])),
          },
          subscriptionSafe: { enabled: d.safeEnabled, minCooldownSec: d.minCooldown, maxMessagesPerHour: d.maxPerHour, blockUnattendedPush: d.blockPush },
        }),
      });
      if (d.webhookInput.trim()) await apiFetch('/api/config/webhook', { method: 'POST', body: JSON.stringify({ webhookUrl: d.webhookInput.trim() }) });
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
      if (d.webhookInput.trim()) await apiFetch('/api/config/webhook', { method: 'POST', body: JSON.stringify({ webhookUrl: d.webhookInput.trim() }) });
      await apiFetch('/api/config/webhook/test', { method: 'POST' });
      pushToast({ level: 'success', message: 'Webhook 测试推送成功' });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : 'Webhook 测试失败' });
    }
  };

  const tabs: Array<{ id: SettingsTabId; label: string; icon: React.ReactNode }> = [
    { id: 'policy', label: '权限', icon: <Shield className="w-3.5 h-3.5" /> },
    { id: 'providers', label: '模型', icon: <Cpu className="w-3.5 h-3.5" /> },
    { id: 'pool', label: '模型池', icon: <Layers className="w-3.5 h-3.5" /> },
    { id: 'security', label: '安全密钥', icon: <KeyRound className="w-3.5 h-3.5" /> },
    { id: 'mcp', label: 'MCP', icon: <Plug className="w-3.5 h-3.5" /> },
    { id: 'guardrails', label: '限流', icon: <Bell className="w-3.5 h-3.5" /> },
  ];

  const onBackdropClick = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget && !saving) setOpen(false);
  };

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="系统与安全设置" onClick={onBackdropClick}>
      <div className="panel w-full max-w-3xl max-h-[88vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-line shrink-0">
          <h2 className="text-sm font-semibold tracking-tight text-fg">系统与安全设置</h2>
          <button type="button" onClick={() => setOpen(false)} aria-label="关闭" className="btn btn-ghost btn-icon-sm">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 py-2.5 border-b border-line shrink-0">
          <div className="grid grid-cols-6 gap-1 rounded-lg bg-elevated p-1" role="tablist">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium transition-all cursor-pointer ${
                  tab === t.id ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
                }`}
              >
                <span className={tab === t.id ? 'text-accent-text' : ''}>{t.icon}</span>
                <span className="truncate">{t.label}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-ui">
          <Suspense fallback={<div className="py-8 text-center text-xs text-fg-muted">加载配置面板中...</div>}>
            {tab === 'policy' && <SettingsPolicyTab mode={d.mode} setMode={(v) => setF('mode', v)} defaultWs={d.defaultWs} setDefaultWs={(v) => setF('defaultWs', v)} allowedDirsText={d.allowedDirsText} setAllowedDirsText={(v) => setF('allowedDirsText', v)} allowlistText={d.allowlistText} setAllowlistText={(v) => setF('allowlistText', v)} protectSystem={d.protectSystem} setProtectSystem={(v) => setF('protectSystem', v)} />}
            {tab === 'providers' && <SettingsProvidersTab cxTransport={d.cxTransport} setCxTransport={(v) => setF('cxTransport', v)} cxModel={d.cxModel} setCxModel={(v) => setF('cxModel', v)} cxEffort={d.cxEffort} setCxEffort={(v) => setF('cxEffort', v)} wbModel={d.wbModel} setWbModel={(v) => setF('wbModel', v)} wbEffort={d.wbEffort} setWbEffort={(v) => setF('wbEffort', v)} wbFallback={d.wbFallback} setWbFallback={(v) => setF('wbFallback', v)} claudeEnabled={d.claudeEnabled} setClaudeEnabled={(v) => setF('claudeEnabled', v)} claudeModel={d.claudeModel} setClaudeModel={(v) => setF('claudeModel', v)} oaiEnabled={d.oaiEnabled} setOaiEnabled={(v) => setF('oaiEnabled', v)} oaiBaseUrl={d.oaiBaseUrl} setOaiBaseUrl={(v) => setF('oaiBaseUrl', v)} oaiModel={d.oaiModel} setOaiModel={(v) => setF('oaiModel', v)} failoverEnabled={d.failoverEnabled} setFailoverEnabled={(v) => setF('failoverEnabled', v)} failoverThreshold={d.failoverThreshold} setFailoverThreshold={(v) => setF('failoverThreshold', v)} failoverCooldownSec={d.failoverCooldownSec} setFailoverCooldownSec={(v) => setF('failoverCooldownSec', v)} failoverChains={failoverChains} setFailoverChains={setFailoverChains} />}
            {tab === 'pool' && <SettingsModelPoolTab />}
            {tab === 'security' && <SettingsSecurityTab />}
            {tab === 'mcp' && <SettingsMcpTab />}
            {tab === 'guardrails' && <SettingsGuardrailsTab safeEnabled={d.safeEnabled} setSafeEnabled={(v) => setF('safeEnabled', v)} minCooldown={d.minCooldown} setMinCooldown={(v) => setF('minCooldown', v)} maxPerHour={d.maxPerHour} setMaxPerHour={(v) => setF('maxPerHour', v)} blockPush={d.blockPush} setBlockPush={(v) => setF('blockPush', v)} hasNotifyWebhook={config.hasNotifyWebhook} webhookInput={d.webhookInput} setWebhookInput={(v) => setF('webhookInput', v)} onTestWebhook={() => void testWebhook()} />}
          </Suspense>
        </div>
        <div className="shrink-0 px-5 py-3 border-t border-line bg-elevated/40 flex justify-end gap-2">
          <button type="button" onClick={() => setOpen(false)} className="btn btn-secondary">取消</button>
          <button type="button" onClick={() => void handleSave()} disabled={saving} className="btn btn-primary">
            <Save className="w-3.5 h-3.5" /> {saving ? '保存中...' : '保存并生效'}
          </button>
        </div>
      </div>
    </div>
  );
}

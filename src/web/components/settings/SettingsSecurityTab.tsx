import { useCallback, useEffect, useState } from 'react';
import { Ban, Copy, KeyRound, Plus, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

type DlpMode = 'redact' | 'block' | 'audit_only';
type ApiKeyScope = 'read_only' | 'ci_eval' | 'operator' | 'admin';

interface DlpState {
  policy: { mode: DlpMode; redactPii: boolean; skipLoopbackLlm: boolean };
  summary24h: { totalEvents: number; redactedEvents: number; blockedEvents: number; totalMatches: number; byCategory: Record<string, number> };
}

interface ScopedKeyItem {
  id: string;
  name: string;
  keyPrefix: string;
  scope: ApiKeyScope;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  useCount: number;
  createdAt: string;
}

const SCOPE_LABELS: Record<ApiKeyScope, string> = {
  read_only: 'read_only · 只读看板',
  ci_eval: 'ci_eval · CI 评测门禁',
  operator: 'operator · 会话/写盘协作',
  admin: 'admin · 全权管理',
};

export function SettingsSecurityTab() {
  const pushToast = useAppStore((s) => s.pushToast);
  const [dlp, setDlp] = useState<DlpState | null>(null);
  const [keys, setKeys] = useState<ScopedKeyItem[]>([]);
  const [sampleText, setSampleText] = useState('');
  const [scanOut, setScanOut] = useState<{ text: string; blocked: boolean; totalMatches: number; hits: Array<{ category: string; count: number }> } | null>(null);
  const [keyName, setKeyName] = useState('');
  const [keyScope, setKeyScope] = useState<ApiKeyScope>('ci_eval');
  const [ttlHours, setTtlHours] = useState<string>('720');
  const [freshPlainKey, setFreshPlainKey] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [dlpRes, keyRes] = await Promise.all([
        apiFetch<DlpState>('/api/security/dlp'),
        apiFetch<{ keys: ScopedKeyItem[] }>('/api/security/api-keys'),
      ]);
      setDlp(dlpRes);
      setKeys(keyRes.keys || []);
    } catch {}
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const updateDlp = async (patch: Partial<DlpState['policy']>) => {
    try {
      await apiFetch('/api/security/dlp', { method: 'PATCH', body: JSON.stringify(patch) });
      pushToast({ level: 'success', message: 'DLP 防泄密策略已更新' });
      await loadAll();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '更新失败' });
    }
  };

  const runSandboxScan = async () => {
    if (!sampleText.trim()) return;
    try {
      const res = await apiFetch<NonNullable<typeof scanOut>>('/api/security/dlp/scan', {
        method: 'POST',
        body: JSON.stringify({ text: sampleText, recordAudit: false }),
      });
      setScanOut(res);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '扫描失败' });
    }
  };

  const createKey = async () => {
    if (!keyName.trim()) {
      pushToast({ level: 'warn', message: '请填写 API Key 名称' });
      return;
    }
    try {
      const ttl = ttlHours.trim() ? Number(ttlHours) : null;
      const res = await apiFetch<{ plainKey: string }>('/api/security/api-keys', {
        method: 'POST',
        body: JSON.stringify({ name: keyName.trim(), scope: keyScope, ttlHours: ttl && ttl > 0 ? ttl : null }),
      });
      setFreshPlainKey(res.plainKey);
      setKeyName('');
      pushToast({ level: 'success', message: '已签发 Scoped API Key（请立即复制保存）' });
      await loadAll();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '签发失败' });
    }
  };

  return (
    <div className="space-y-4">
      {/* DLP Gateway */}
      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-ui font-semibold text-fg">
            <ShieldCheck className="w-4 h-4 text-accent-text" />
            <span>DLP 密钥与 PII 防泄密网关（覆盖云端模型、Webhook 与验证输出）</span>
          </div>
          {dlp && (
            <span className="chip tone-info font-mono tabular-nums">
              24h 脱敏 {dlp.summary24h.redactedEvents} · 阻断 {dlp.summary24h.blockedEvents}
            </span>
          )}
        </div>

        {dlp && (
          <>
            <div className="flex items-center gap-1.5 flex-wrap">
              {(['redact', 'block', 'audit_only'] as DlpMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => void updateDlp({ mode: m })}
                  className={`px-2.5 h-7 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                    dlp.policy.mode === m ? 'bg-accent text-white shadow-card' : 'bg-elevated text-fg-muted hover:text-fg'
                  }`}
                >
                  {m === 'redact' ? 'redact (默认自动脱敏)' : m === 'block' ? 'block (云端强阻断)' : 'audit_only (仅审计)'}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-4 flex-wrap text-xs text-fg-2">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={dlp.policy.redactPii}
                  onChange={(e) => void updateDlp({ redactPii: e.target.checked })}
                  className="rounded accent-[var(--accent)]"
                />
                <span>额外脱敏个人 PII（邮箱 / 手机号 / 身份证号）</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={dlp.policy.skipLoopbackLlm}
                  onChange={(e) => void updateDlp({ skipLoopbackLlm: e.target.checked })}
                  className="rounded accent-[var(--accent)]"
                />
                <span>block 模式下放行本机环回（Ollama）</span>
              </label>
            </div>
          </>
        )}

        <div className="space-y-2 pt-1 border-t border-line">
          <div className="flex gap-2">
            <input
              value={sampleText}
              onChange={(e) => setSampleText(e.target.value)}
              placeholder="输入测试文本（如 AKIA... / sk-... / postgres://user:pass@host）试算脱敏..."
              className="input flex-1 font-mono text-xs"
            />
            <button type="button" onClick={() => void runSandboxScan()} className="btn btn-secondary btn-sm shrink-0">
              脱敏试算
            </button>
          </div>
          {scanOut && (
            <div className="rounded-lg border border-line bg-canvas p-2.5 space-y-1 text-xs font-mono">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`chip ${scanOut.blocked ? 'tone-danger' : scanOut.totalMatches > 0 ? 'tone-warning' : 'tone-success'}`}>
                  {scanOut.blocked ? '已阻断' : scanOut.totalMatches > 0 ? `命中 ${scanOut.totalMatches} 处` : '安全通过'}
                </span>
                {scanOut.hits.map((h) => (
                  <span key={h.category} className="chip tone-neutral">{h.category}×{h.count}</span>
                ))}
              </div>
              <pre className="text-2xs text-fg-2 whitespace-pre-wrap break-all">{scanOut.text}</pre>
            </div>
          )}
        </div>
      </div>

      {/* Scoped API Keys */}
      <div className="card p-4 space-y-3">
        <div className="flex items-center gap-1.5 text-ui font-semibold text-fg">
          <KeyRound className="w-4 h-4 text-accent-text" />
          <span>最小权限 Scoped API Keys（SHA-256 哈希落库）</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
          <input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="用途名称（如 GitHub Actions Eval）" className="input sm:col-span-2 text-xs" />
          <select value={keyScope} onChange={(e) => setKeyScope(e.target.value as ApiKeyScope)} className="select text-xs font-mono">
            {(Object.keys(SCOPE_LABELS) as ApiKeyScope[]).map((sc) => (
              <option key={sc} value={sc}>{SCOPE_LABELS[sc]}</option>
            ))}
          </select>
          <div className="flex gap-1.5">
            <input value={ttlHours} onChange={(e) => setTtlHours(e.target.value)} placeholder="有效期(h)" className="input w-20 font-mono text-xs tabular-nums" title="留空表示永不过期" />
            <button type="button" onClick={() => void createKey()} className="btn btn-primary btn-sm flex-1">
              <Plus className="w-3.5 h-3.5" /> 签发
            </button>
          </div>
        </div>

        {freshPlainKey && (
          <div className="rounded-lg border border-warning/45 bg-warning/[0.08] p-3 space-y-1.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-warning">
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>一次性明文密钥（关闭后不可再查，请立即复制）：</span>
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 rounded bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg break-all">{freshPlainKey}</code>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(freshPlainKey);
                  pushToast({ level: 'success', message: '已复制 API Key 到剪贴板' });
                }}
                className="btn btn-secondary btn-sm shrink-0"
              >
                <Copy className="w-3 h-3" /> 复制
              </button>
            </div>
          </div>
        )}

        {keys.length > 0 && (
          <div className="space-y-1.5">
            {keys.map((k) => (
              <div key={k.id} className="rounded-lg border border-line bg-elevated/60 px-3 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-semibold text-fg truncate">{k.name}</span>
                    <span className="chip tone-accent font-mono">{k.scope}</span>
                    <span className="chip tone-neutral font-mono">{k.keyPrefix}…</span>
                    {k.revokedAt ? (
                      <span className="chip tone-danger">已吊销</span>
                    ) : (
                      <span className="chip tone-success font-mono tabular-nums">已用 {k.useCount} 次</span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {!k.revokedAt && (
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch(`/api/security/api-keys/${k.id}/revoke`, { method: 'POST' });
                        pushToast({ level: 'info', message: `已吊销密钥 ${k.name}` });
                        await loadAll();
                      }}
                      className="btn btn-secondary btn-sm h-6 px-2"
                    >
                      <Ban className="w-3 h-3" /> 吊销
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/api/security/api-keys/${k.id}`, { method: 'DELETE' });
                      await loadAll();
                    }}
                    aria-label="删除密钥"
                    className="btn btn-ghost btn-icon-sm text-fg-faint hover:text-danger"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

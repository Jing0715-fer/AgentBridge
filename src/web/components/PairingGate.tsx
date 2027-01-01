import { useEffect, useState } from 'react';
import { Copy, KeyRound, Smartphone, X } from 'lucide-react';
import { apiFetch, setCsrfToken } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export function PairingGate() {
  const setAuthenticated = useAppStore((s) => s.setAuthenticated);
  const [mode, setMode] = useState<'code' | 'token'>('code');
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const payload = mode === 'code' ? { code: input.trim() } : { token: input.trim() };
      const res = await apiFetch<{ ok: boolean; csrfToken: string }>('/api/auth/pair', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setCsrfToken(res.csrfToken);
      setAuthenticated(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '验证失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative min-h-screen flex items-center justify-center bg-canvas p-4 overflow-hidden">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[420px] h-[420px] rounded-full bg-accent/10 blur-3xl"
      />
      <div className="relative panel w-full max-w-sm p-6">
        <div className="flex flex-col items-center text-center">
          <img
            src="/logo.png"
            alt="AgentBridge"
            className="w-11 h-11 rounded-xl ring-1 ring-inset ring-white/12 shadow-card mb-3"
          />
          <h1 className="text-base font-semibold tracking-tight text-fg">AgentBridge 远程安全配对</h1>
          <p className="mt-1.5 text-xs text-fg-muted leading-relaxed">
            检测到非本机回环访问。请在桌面端「远程配对」中生成 6 位一次性配对码，或输入本机 Bearer Token 登录。
          </p>
        </div>

        <div className="mt-5 grid grid-cols-2 gap-1 rounded-lg bg-elevated p-1 text-xs">
          <button
            type="button"
            onClick={() => {
              setMode('code');
              setInput('');
              setError('');
            }}
            className={`h-7 rounded-md font-medium transition-all cursor-pointer ${
              mode === 'code' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
            }`}
          >
            6 位配对码
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('token');
              setInput('');
              setError('');
            }}
            className={`h-7 rounded-md font-medium transition-all cursor-pointer ${
              mode === 'token' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
            }`}
          >
            Bearer Token
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-3">
          <input
            type={mode === 'token' ? 'password' : 'text'}
            inputMode={mode === 'code' ? 'numeric' : 'text'}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={mode === 'code' ? '输入 6 位数字配对码' : '输入 data/.bridge-token 内容'}
            className={`input h-10 ${mode === 'code' ? 'font-mono text-center text-base tracking-[0.25em] tabular-nums' : 'font-mono text-xs'}`}
            autoFocus
          />
          {error && <p className="text-xs text-danger">{error}</p>}
          <button type="submit" disabled={submitting || !input.trim()} className="w-full btn btn-primary h-9">
            {submitting ? '验证中...' : '配对并进入工作台'}
          </button>
        </form>
      </div>
    </div>
  );
}

export function RemotePairingModal() {
  const open = useAppStore((s) => s.pairingModalOpen);
  const setOpen = useAppStore((s) => s.setPairingModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string; mobileUrl: string } | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const generate = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ code: string; expiresAt: string; mobileUrl: string }>('/api/auth/pairing-code', {
        method: 'POST',
      });
      setPairing(res);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '生成配对码失败' });
    } finally {
      setLoading(false);
    }
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      pushToast({ level: 'success', message: `已复制${label}` });
    } catch {}
  };

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="panel w-full max-w-md p-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold tracking-tight text-fg">
            <Smartphone className="w-4 h-4 text-accent-text" />
            <span>远程与手机端安全配对</span>
          </div>
          <button type="button" onClick={() => setOpen(false)} aria-label="关闭" className="btn btn-ghost btn-icon-sm">
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="mt-2.5 text-xs text-fg-muted leading-relaxed">
          本机访问默认自动免输鉴权；如通过局域网 / Tailscale / 手机浏览器访问{' '}
          <code className="px-1.5 py-0.5 rounded bg-elevated font-mono text-fg-2">/mobile</code>
          ，请生成 5 分钟有效的一次性 6 位配对码。
        </p>

        {pairing ? (
          <div className="mt-4 rounded-xl border border-line-strong bg-elevated p-5 text-center shadow-card">
            <div className="section-label">一次性配对码（5 分钟有效）</div>
            <div className="mt-2 font-mono text-3xl font-bold tracking-[0.28em] tabular-nums text-accent-text">
              {pairing.code}
            </div>
            <div className="mt-4 flex justify-center gap-2">
              <button type="button" onClick={() => void copy(pairing.code, '配对码')} className="btn btn-secondary btn-sm">
                <Copy className="w-3.5 h-3.5" /> 复制配对码
              </button>
              <button
                type="button"
                onClick={() => void copy(pairing.mobileUrl, '移动端链接')}
                className="btn btn-secondary btn-sm"
              >
                <Smartphone className="w-3.5 h-3.5" /> 复制 /mobile 链接
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-5 flex justify-center">
            <button type="button" onClick={() => void generate()} disabled={loading} className="btn btn-primary">
              <KeyRound className="w-4 h-4" />
              {loading ? '生成中...' : '生成 6 位配对码'}
            </button>
          </div>
        )}

        {pairing && (
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              onClick={() => void generate()}
              disabled={loading}
              className="btn btn-ghost btn-sm text-accent-text"
            >
              重新生成
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

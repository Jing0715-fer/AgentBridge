import { useEffect, useMemo } from 'react';
import { Copy, ShieldCheck, X } from 'lucide-react';
import { useAppStore } from '@web/store/useAppStore';

/**
 * Renders untrusted LLM-generated HTML inside an opaque-origin sandboxed iframe:
 * `sandbox="allow-scripts"` WITHOUT `allow-same-origin` — guaranteeing the preview
 * CANNOT access AgentBridge cookies, APIs, localStorage, or parent DOM!
 */
export function HtmlPreviewModal() {
  const code = useAppStore((s) => s.htmlPreviewCode);
  const setCode = useAppStore((s) => s.setHtmlPreviewCode);
  const pushToast = useAppStore((s) => s.pushToast);

  useEffect(() => {
    if (!code) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCode(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [code, setCode]);

  const safeSrcDoc = useMemo(() => {
    if (!code) return '';
    const cspMeta =
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:;">';
    if (/<head[\s>]/i.test(code)) {
      return code.replace(/<head([^>]*)>/i, `<head$1>${cspMeta}`);
    }
    return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}</head><body>${code}</body></html>`;
  }, [code]);

  if (!code) return null;

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="安全沙箱 HTML 预览"
      onClick={(e) => {
        if (e.target === e.currentTarget) setCode(null);
      }}
    >
      <div className="panel flex flex-col w-full max-w-5xl h-[85vh]">
        <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-line bg-elevated/60 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldCheck className="w-4 h-4 text-success shrink-0" />
            <span className="text-ui font-semibold text-fg shrink-0">安全沙箱 HTML 预览</span>
            <span className="hidden sm:inline text-xs text-fg-muted truncate">
              已隔离同源权限与网络请求，零 XSS / RCE 风险
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(code);
                pushToast({ level: 'success', message: '已复制 HTML 源码' });
              }}
              className="btn btn-secondary btn-sm"
            >
              <Copy className="w-3.5 h-3.5" /> 复制源码
            </button>
            <button
              type="button"
              onClick={() => setCode(null)}
              aria-label="关闭预览"
              className="btn btn-ghost btn-icon-sm"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <iframe
          title="Sandboxed HTML Preview"
          sandbox="allow-scripts"
          srcDoc={safeSrcDoc}
          className="flex-1 w-full bg-white border-0"
        />
      </div>
    </div>
  );
}

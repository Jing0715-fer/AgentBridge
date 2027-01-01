import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useAppStore } from '@web/store/useAppStore';

export function ToastHost() {
  const toasts = useAppStore((s) => s.toasts);
  const dismiss = useAppStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div
      className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none"
      aria-live="polite"
    >
      {toasts.map((t) => {
        const Icon =
          t.level === 'success'
            ? CheckCircle2
            : t.level === 'error'
              ? XCircle
              : t.level === 'warn'
                ? AlertTriangle
                : Info;
        const iconTone =
          t.level === 'success'
            ? 'text-success'
            : t.level === 'error'
              ? 'text-danger'
              : t.level === 'warn'
                ? 'text-warning'
                : 'text-info';

        return (
          <div
            key={t.id}
            className="pointer-events-auto flex items-start gap-2.5 rounded-xl border border-line-strong bg-elevated/92 backdrop-blur-xl px-3.5 py-2.5 shadow-popover animate-[toast-in_.2s_cubic-bezier(.16,1,.3,1)]"
          >
            <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${iconTone}`} />
            <div className="flex-1 text-ui text-fg leading-snug">{t.message}</div>
            {t.actionLabel && t.onAction && (
              <button
                type="button"
                onClick={() => {
                  t.onAction?.();
                  dismiss(t.id);
                }}
                className="text-xs font-medium text-accent-text hover:underline shrink-0 cursor-pointer"
              >
                {t.actionLabel}
              </button>
            )}
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              aria-label="关闭通知"
              className="p-0.5 rounded text-fg-faint hover:text-fg transition-colors shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

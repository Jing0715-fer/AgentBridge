import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useAppStore } from '@web/store/useAppStore';

export function ConfirmDialog() {
  const dialog = useAppStore((s) => s.confirmDialog);
  const close = useAppStore((s) => s.closeConfirm);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!dialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialog, busy, close]);

  if (!dialog) return null;

  const handleConfirm = async () => {
    setBusy(true);
    try {
      await dialog.onConfirm();
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <div className="panel w-full max-w-md p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            {dialog.danger && (
              <span className="w-9 h-9 rounded-full bg-danger/12 text-danger flex items-center justify-center shrink-0">
                <AlertTriangle className="w-4 h-4" />
              </span>
            )}
            <div className="pt-0.5">
              <h3 id="confirm-dialog-title" className="text-sm font-semibold tracking-tight text-fg">
                {dialog.title}
              </h3>
              <p className="mt-1.5 text-ui leading-relaxed text-fg-muted whitespace-pre-wrap">
                {dialog.description}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={close}
            disabled={busy}
            aria-label="关闭弹窗"
            className="btn btn-ghost btn-icon-sm shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={close} disabled={busy} className="btn btn-secondary">
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={busy}
            className={`btn ${dialog.danger ? 'btn-danger-solid' : 'btn-primary'}`}
          >
            {busy ? '执行中...' : dialog.confirmLabel || '确认'}
          </button>
        </div>
      </div>
    </div>
  );
}

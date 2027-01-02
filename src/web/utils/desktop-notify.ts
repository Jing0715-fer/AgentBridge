const STORAGE_KEY = 'agentbridge.desktopNotify';
const BASE_TITLE = 'AgentBridge';

export function isDesktopNotifySupported(): boolean {
  return typeof window !== 'undefined' && typeof window.Notification !== 'undefined';
}

export function isDesktopNotifyEnabled(): boolean {
  if (!isDesktopNotifySupported()) return false;
  try {
    return localStorage.getItem(STORAGE_KEY) === '1' && window.Notification.permission === 'granted';
  } catch {
    return false;
  }
}

export async function setDesktopNotifyEnabled(
  enable: boolean
): Promise<{ enabled: boolean; permission: NotificationPermission | 'unsupported' }> {
  if (!isDesktopNotifySupported()) {
    return { enabled: false, permission: 'unsupported' };
  }
  if (!enable) {
    try {
      localStorage.setItem(STORAGE_KEY, '0');
    } catch {}
    return { enabled: false, permission: window.Notification.permission };
  }

  let perm: NotificationPermission = window.Notification.permission;
  if (perm === 'default') {
    try {
      perm = await window.Notification.requestPermission();
    } catch {
      perm = 'denied';
    }
  }
  const enabled = perm === 'granted';
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {}
  return { enabled, permission: perm };
}

export function sendDesktopNotification(
  title: string,
  body: string,
  opts?: { tag?: string; onClick?: () => void; forceWhenVisible?: boolean }
): boolean {
  if (!isDesktopNotifyEnabled()) return false;
  const visible = typeof document !== 'undefined' && document.visibilityState === 'visible';
  if (visible && !opts?.forceWhenVisible) return false;
  try {
    const n = new window.Notification(title, {
      body: body.slice(0, 180),
      tag: opts?.tag || 'agentbridge-alert',
      icon: '/logo.png',
    });
    n.onclick = () => {
      try {
        window.focus();
      } catch {}
      opts?.onClick?.();
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

export function syncDocumentTitleBadge(pendingCount: number): void {
  if (typeof document === 'undefined') return;
  const n = Math.max(0, Math.floor(Number(pendingCount) || 0));
  document.title = n > 0 ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
}

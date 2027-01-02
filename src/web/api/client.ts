let csrfToken: string | null = null;

function readCsrfCookie(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|;\s*)ab_csrf=([^;]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string | null {
  return csrfToken || readCsrfCookie();
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string | null,
    public readonly body?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiFetch<T = unknown>(
  pathname: string,
  options: RequestInit & { signal?: AbortSignal } = {}
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const token = getCsrfToken();
    if (token) headers.set('X-CSRF-Token', token);
  }

  const resp = await fetch(pathname, {
    ...options,
    method,
    headers,
    credentials: 'same-origin',
  });

  const text = await resp.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!resp.ok) {
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
    const msg =
      typeof obj.error === 'string'
        ? obj.error
        : typeof obj.message === 'string'
          ? obj.message
          : `请求失败 (HTTP ${resp.status})`;
    throw new ApiError(msg, resp.status, typeof obj.code === 'string' ? obj.code : null, data);
  }

  return data as T;
}

export async function bootstrapLocalAuth(): Promise<{ authenticated: boolean; loopback: boolean; csrfToken: string | null }> {
  const status = await apiFetch<{ authenticated: boolean; loopback: boolean; csrfToken: string | null }>('/api/auth/status');
  if (status.authenticated) {
    setCsrfToken(status.csrfToken);
    return status;
  }
  if (status.loopback) {
    try {
      const boot = await apiFetch<{ ok: boolean; csrfToken: string }>('/api/auth/bootstrap', { method: 'POST' });
      setCsrfToken(boot.csrfToken);
      return { authenticated: true, loopback: true, csrfToken: boot.csrfToken };
    } catch {
      return status;
    }
  }
  return status;
}

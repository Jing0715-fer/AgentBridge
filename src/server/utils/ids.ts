import crypto from 'node:crypto';

export function nowIso(): string {
  return new Date().toISOString();
}

export function uid(prefix = 'id'): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function sha256(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function normalizeWorkspaceKey(dir?: string | null): string {
  const raw = String(dir ?? '').trim();
  if (!raw) return 'global';
  return raw.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase() || 'global';
}

export function redactSensitiveText(text: string): string {
  return String(text || '')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted-token]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[redacted-key]');
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

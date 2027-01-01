import net from 'node:net';

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
]);

function isPrivateOrLinkLocalIp(ip: string): boolean {
  if (ip === '::1' || ip === '0.0.0.0' || ip.startsWith('127.')) return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip.toLowerCase().startsWith('fe80:') || ip.toLowerCase().startsWith('fc') || ip.toLowerCase().startsWith('fd')) {
    return true;
  }
  return false;
}

export function validateOutboundUrl(
  rawUrl: string,
  { allowLoopback = false }: { allowLoopback?: boolean } = {}
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'URL 不能为空' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '无效的 URL 格式' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '仅允许 http:// 或 https:// 协议' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, error: '禁止访问云元数据地址' };
  }

  const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (isLocalHost) {
    if (!allowLoopback) {
      return { ok: false, error: '默认禁止出站 Webhook 访问本机回环地址' };
    }
    return { ok: true, url: parsed };
  }

  if (net.isIP(host) && isPrivateOrLinkLocalIp(host)) {
    return { ok: false, error: '禁止出站 Webhook 访问内网/链路本地 IP' };
  }

  return { ok: true, url: parsed };
}

export async function safeWebhookPost(
  rawUrl: string,
  payload: unknown,
  opts: { timeoutMs?: number; maxResponseBytes?: number; allowLoopback?: boolean; authToken?: string } = {}
): Promise<{ ok: boolean; status?: number; body?: string; error?: string; skipped?: boolean }> {
  const check = validateOutboundUrl(rawUrl, { allowLoopback: opts.allowLoopback ?? false });
  if (!check.ok) {
    return { ok: false, error: check.error };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.authToken) {
      headers['Authorization'] = `Bearer ${opts.authToken}`;
    }
    const resp = await fetch(check.url.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'error',
    });

    const maxBytes = opts.maxResponseBytes ?? 64 * 1024;
    const reader = resp.body?.getReader();
    let total = 0;
    const chunks: Uint8Array[] = [];
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value);
        }
      }
    }
    const text = Buffer.concat(chunks).toString('utf8').slice(0, 500);
    return { ok: resp.ok, status: resp.status, body: text };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timeout);
  }
}

import crypto from 'node:crypto';
import path from 'node:path';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../app-context.js';
import { nowIso, uid } from '../utils/ids.js';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB raw image cap

/**
 * Strictly validates image binary payload by magic bytes (never trusts file extension or client MIME).
 */
export function detectImageMime(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null {
  if (!buf || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  // GIF87a / GIF89a
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return 'image/gif';
  }
  return null;
}

function sanitizeFileName(raw: string, mime: string): string {
  const extByMime: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
  };
  const base = path
    .basename(String(raw || 'screenshot'))
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_')
    .slice(0, 80);
  if (!base) return `screenshot${extByMime[mime] || '.png'}`;
  return path.extname(base) ? base : `${base}${extByMime[mime] || '.png'}`;
}

export function createAttachmentRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.post(
    '/api/attachments',
    bodyLimit({
      maxSize: 8 * 1024 * 1024,
      onError: (c) => c.json({ error: '附件请求体超过 8MB 上限' }, 413),
    }),
    async (c) => {
      const contentType = (c.req.header('content-type') || '').toLowerCase();
      let buf: Buffer | null = null;
      let rawName = 'screenshot.png';
      let sessionId: string | null = null;

      if (contentType.includes('multipart/form-data')) {
        const form = await c.req.formData().catch(() => null);
        if (!form) return c.json({ error: '无效的表单上传载荷' }, 400);
        const file = form.get('file');
        const sid = form.get('sessionId');
        if (typeof sid === 'string' && sid.trim()) sessionId = sid.trim();
        if (!file || typeof file === 'string') {
          return c.json({ error: '缺少 file 字段' }, 400);
        }
        rawName = file.name || rawName;
        const ab = await file.arrayBuffer();
        buf = Buffer.from(ab);
      } else {
        const body = (await c.req.json().catch(() => null)) as {
          fileName?: string;
          base64?: string;
          sessionId?: string | null;
        } | null;
        if (!body || typeof body.base64 !== 'string' || !body.base64.trim()) {
          return c.json({ error: '缺少 base64 图片内容' }, 400);
        }
        rawName = body.fileName || rawName;
        sessionId = body.sessionId?.trim() || null;
        const stripped = body.base64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, '').trim();
        if (!/^[A-Za-z0-9+/=\r\n]+$/.test(stripped)) {
          return c.json({ error: '无效的 Base64 编码' }, 400);
        }
        buf = Buffer.from(stripped, 'base64');
      }

      if (!buf || buf.length === 0) {
        return c.json({ error: '附件内容为空' }, 400);
      }
      if (buf.length > MAX_ATTACHMENT_BYTES) {
        return c.json({ error: `单张图片大小超过限制（最大 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB）` }, 413);
      }

      const detectedMime = detectImageMime(buf);
      if (!detectedMime) {
        return c.json({ error: '仅支持通过魔数校验的 PNG / JPEG / WebP / GIF 图片文件' }, 400);
      }

      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const fileName = sanitizeFileName(rawName, detectedMime);
      const existing = ctx.store.attachments.findBySha256(sha256);

      if (existing) {
        // Reuse existing binary blob & cached vision caption while returning a valid handle
        return c.json(
          {
            ...existing,
            url: `/api/attachments/${existing.id}`,
            deduplicated: true,
          },
          200
        );
      }

      const blobId = ctx.store.blobs.writeBufferBlob(buf, 'att');
      const saved = ctx.store.attachments.insert({
        id: uid('att'),
        sha256,
        mimeType: detectedMime,
        fileName,
        sizeBytes: buf.length,
        blobId,
        sessionId,
        visionCaption: null,
        visionModel: null,
        createdAt: nowIso(),
      });

      ctx.sse.broadcast('attachment_uploaded', {
        id: saved.id,
        sessionId: saved.sessionId,
        fileName: saved.fileName,
        mimeType: saved.mimeType,
        sizeBytes: saved.sizeBytes,
      });

      return c.json(
        {
          ...saved,
          url: `/api/attachments/${saved.id}`,
          deduplicated: false,
        },
        201
      );
    }
  );

  app.get('/api/attachments/:id/meta', (c) => {
    const att = ctx.store.attachments.getById(c.req.param('id'));
    if (!att) return c.json({ error: '附件不存在' }, 404);
    return c.json({ ...att, url: `/api/attachments/${att.id}` });
  });

  app.get('/api/attachments/:id', (c) => {
    const att = ctx.store.attachments.getById(c.req.param('id'));
    if (!att) return c.json({ error: '附件不存在' }, 404);
    const buf = ctx.store.blobs.readBufferBlob(att.blobId);
    if (!buf) return c.json({ error: '附件二进制块已丢失' }, 404);
    return new Response(new Uint8Array(buf), {
      status: 200,
      headers: {
        'Content-Type': att.mimeType,
        'Content-Length': String(buf.length),
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  return app;
}

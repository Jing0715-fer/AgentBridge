import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import { scanAndRedactText } from '../security/dlp-redactor.js';
import { VALID_RBAC_ROLES, type RbacRole } from '../security/rbac.js';
import { VALID_API_KEY_SCOPES, type ApiKeyScope } from '../storage/db-security-audit.js';

const PatchDlpSchema = z.object({
  mode: z.enum(['redact', 'block', 'audit_only']).optional(),
  redactPii: z.boolean().optional(),
  skipLoopbackLlm: z.boolean().optional(),
});

const ScanDlpSchema = z.object({
  text: z.string().max(100_000),
  mode: z.enum(['redact', 'block', 'audit_only']).optional(),
  redactPii: z.boolean().optional(),
  recordAudit: z.boolean().default(false),
});

const CreateApiKeySchema = z.object({
  name: z.string().min(1, '密钥名称不能为空').max(80),
  scope: z.enum(VALID_API_KEY_SCOPES as [ApiKeyScope, ...ApiKeyScope[]]).default('read_only'),
  role: z.enum(VALID_RBAC_ROLES as [RbacRole, ...RbacRole[]]).optional(),
  allowedRepoDirs: z.array(z.string().min(1).max(300)).max(30).optional(),
  ttlHours: z.number().positive().max(24 * 365 * 2).nullable().optional(),
});

export function createSecurityRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/security/dlp', (c) => {
    const policy = ctx.store.security.getDlpPolicy();
    const summary24h = ctx.store.security.getDlpSummary(24);
    const events = ctx.store.security.listDlpEvents(50);
    return c.json({ policy, summary24h, events });
  });

  app.patch('/api/security/dlp', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = PatchDlpSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || 'DLP 策略参数无效' }, 400);
    const policy = ctx.store.security.saveDlpPolicy(parsed.data);
    ctx.sse.broadcast('dlp_alert', { action: 'policy_updated', policy });
    return c.json({ ok: true, policy });
  });

  app.post('/api/security/dlp/scan', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = ScanDlpSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: '扫描参数无效' }, 400);
    const current = ctx.store.security.getDlpPolicy();
    const effective = {
      mode: parsed.data.mode ?? current.mode,
      redactPii: parsed.data.redactPii ?? current.redactPii,
      skipLoopbackLlm: current.skipLoopbackLlm,
    };
    const res = scanAndRedactText(parsed.data.text, effective);
    if (parsed.data.recordAudit && res.totalMatches > 0) {
      ctx.store.security.recordDlpEvent({
        source: 'manual_scan',
        action: res.blocked ? 'blocked' : res.redacted ? 'redacted' : 'audited',
        target: 'dlp-sandbox',
        categories: res.hits.map((h) => h.category),
        matchCount: res.totalMatches,
      });
    }
    return c.json(res);
  });

  app.get('/api/security/api-keys', (c) => {
    const keys = ctx.store.security.listApiKeys();
    return c.json({ count: keys.length, keys });
  });

  app.post('/api/security/api-keys', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateApiKeySchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '密钥参数无效' }, 400);
    const created = ctx.store.security.createApiKey({
      name: parsed.data.name,
      scope: parsed.data.scope,
      role: parsed.data.role,
      allowedRepoDirs: parsed.data.allowedRepoDirs,
      ttlHours: parsed.data.ttlHours ?? null,
    });
    ctx.store.security.recordAuditEntry({
      actorId: 'local-owner',
      eventType: 'api_key.created',
      targetId: created.record.id,
      detail: { name: created.record.name, scope: created.record.scope, role: created.record.role },
    });
    ctx.sse.broadcast('api_keys_updated', { action: 'created', id: created.record.id, scope: created.record.scope });
    return c.json(
      {
        key: created.record,
        plainKey: created.plainKey,
        warning: '明文密钥仅展示这一次，请立即妥善保存；服务端仅保存 SHA-256 哈希。',
      },
      201
    );
  });

  app.post('/api/security/api-keys/:id/revoke', (c) => {
    const updated = ctx.store.security.revokeApiKey(c.req.param('id'));
    if (!updated) return c.json({ error: 'API Key 不存在' }, 404);
    ctx.store.security.recordAuditEntry({
      actorId: 'local-owner',
      eventType: 'api_key.revoked',
      targetId: updated.id,
      detail: { name: updated.name },
    });
    ctx.sse.broadcast('api_keys_updated', { action: 'revoked', id: updated.id });
    return c.json({ ok: true, key: updated });
  });

  app.delete('/api/security/api-keys/:id', (c) => {
    const ok = ctx.store.security.deleteApiKey(c.req.param('id'));
    if (!ok) return c.json({ error: 'API Key 不存在' }, 404);
    ctx.sse.broadcast('api_keys_updated', { action: 'deleted', id: c.req.param('id') });
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.post('/api/security/api-keys/:id/rotate', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { graceHours?: number };
    const graceHours = typeof body.graceHours === 'number' && Number.isFinite(body.graceHours) ? body.graceHours : 24;
    const rotated = ctx.store.security.rotateApiKey(c.req.param('id'), graceHours);
    if (!rotated) return c.json({ error: 'API Key 不存在或已吊销' }, 404);
    ctx.store.security.recordAuditEntry({
      actorId: ctx.auth.resolveActor(c).actorId,
      eventType: 'api_key.rotated',
      targetId: rotated.oldKey.id,
      detail: { newKeyId: rotated.newKey.id, graceExpiresAt: rotated.oldKey.graceExpiresAt },
    });
    ctx.sse.broadcast('api_keys_updated', { action: 'rotated', id: rotated.newKey.id });
    return c.json(
      {
        ok: true,
        oldKey: rotated.oldKey,
        newKey: rotated.newKey,
        plainKey: rotated.plainKey,
      },
      201
    );
  });

  // M35 & M40: Tamper-Evident Hash-Chained Audit Ledger & External Anchor endpoints
  app.get('/api/security/audit/entries', (c) => {
    const limit = Number(c.req.query('limit') || 50);
    const entries = ctx.store.security.listAuditEntries(limit);
    return c.json({ count: entries.length, entries });
  });

  app.get('/api/security/audit/verify-chain', (c) => {
    const verification = ctx.store.security.verifyAuditChain();
    return c.json(verification, verification.ok ? 200 : 422);
  });

  app.post('/api/security/audit/anchor', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { target?: string };
    const anchor = ctx.store.security.createAuditAnchor(body.target || 'json');
    ctx.store.security.recordAuditEntry({
      actorId: ctx.auth.resolveActor(c).actorId,
      eventType: 'audit.anchored',
      targetId: anchor.id,
      detail: { seq: anchor.seq, headHash: anchor.headHash, target: anchor.target },
    });
    return c.json({ ok: true, anchor }, 201);
  });

  app.get('/api/security/audit/anchors', (c) => {
    const limit = Number(c.req.query('limit') || 20);
    return c.json({ ok: true, anchors: ctx.store.security.listAuditAnchors(limit) });
  });

  return app;
}

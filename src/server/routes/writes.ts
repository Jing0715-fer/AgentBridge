import { Hono } from 'hono';
import { z } from 'zod';
import { WriteProposalKindSchema } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';

const ProposeWriteSchema = z.object({
  targetPath: z.string().min(1),
  content: z.string().optional(),
  sourcePath: z.string().nullable().optional(),
  kind: WriteProposalKindSchema.optional(),
  mode: z.enum(['overwrite', 'append', 'search_replace', 'unified_diff']).optional(),
  reason: z.string().optional(),
  requestedBy: z.string().optional(),
  sessionId: z.string().nullable().optional(),
  messageId: z.string().nullable().optional(),
});

const BatchWriteSchema = z.object({
  action: z.enum(['approve', 'reject']),
  ids: z.array(z.string().min(1)).min(1).max(50),
  reason: z.string().optional(),
});

export function createWriteRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/writes', (c) => {
    const status = (c.req.query('status') || '').trim() || undefined;
    const sessionId = (c.req.query('sessionId') || '').trim() || undefined;
    const writes = ctx.store.listWriteProposals({ status, sessionId });
    return c.json({
      policy: ctx.store.getConfig().writePolicy,
      pendingCount: ctx.store.countPendingWrites(),
      writes,
    });
  });

  app.get('/api/writes/:id/content', (c) => {
    const id = c.req.param('id');
    const proposal = ctx.store.getWriteProposal(id);
    if (!proposal) return c.json({ error: 'Write proposal not found' }, 404);
    return c.json({ id, content: ctx.writes.getProposalFullContent(id) ?? '' });
  });

  app.post('/api/writes/propose', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = ProposeWriteSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const proposal = ctx.writes.propose(parsed.data);
      return c.json(proposal, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/writes/:id/approve', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { targetPath?: string };
    try {
      const proposal = ctx.writes.approve(id, { targetPath: body.targetPath, approver: 'you' });
      return c.json(proposal);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes('不存在') ? 404 : msg.includes('保护') ? 403 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post('/api/writes/:id/reject', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    try {
      const proposal = ctx.writes.reject(id, body.reason || '人工拒绝');
      return c.json(proposal);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });

  app.post('/api/writes/:id/rollback', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
    try {
      const proposal = ctx.writes.rollback(id, { force: Boolean(body.force) });
      return c.json(proposal);
    } catch (err) {
      const e = err as Error & { code?: string };
      const status = e.code === 'EXTERNAL_MODIFICATION' ? 409 : e.message.includes('不存在') ? 404 : 400;
      return c.json({ error: e.message, code: e.code || null }, status);
    }
  });

  app.post('/api/writes/batch', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = BatchWriteSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);

    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (const id of parsed.data.ids) {
      try {
        if (parsed.data.action === 'approve') ctx.writes.approve(id, { approver: 'you' });
        else ctx.writes.reject(id, parsed.data.reason || '批量人工拒绝');
        results.push({ id, ok: true });
      } catch (err) {
        results.push({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return c.json({ results, pendingCount: ctx.store.countPendingWrites() });
  });

  return app;
}

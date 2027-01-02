import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import { evaluateWorkspaceQuota } from '../telemetry/finops-breaker.js';

const UpsertQuotaSchema = z.object({
  workspaceDir: z.string().min(1),
  dailyUsdLimit: z.number().positive().max(10_000).optional(),
  weeklyUsdLimit: z.number().positive().max(100_000).optional(),
  softDegradePct: z.number().int().min(10).max(99).optional(),
  degradeStrategy: z.enum(['cost_first', 'balanced']).optional(),
  hardBlockEnabled: z.boolean().optional(),
});

export function createFinOpsQuotaRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/finops/quotas', (c) => {
    const quotas = ctx.store.quotas.listQuotas();
    const statuses = quotas.map((q) => evaluateWorkspaceQuota(ctx.store, q.workspaceDir));
    return c.json({ ok: true, quotas, statuses });
  });

  app.put('/api/finops/quotas', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = UpsertQuotaSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ ok: false, error: '配额配置参数不合法', details: parsed.error.flatten() }, 400);
    }
    const quota = ctx.store.quotas.upsertQuota(parsed.data);
    const decision = evaluateWorkspaceQuota(ctx.store, quota.workspaceDir);
    const actor = ctx.auth.resolveActor(c);
    ctx.store.security.recordAuditEntry({
      actorId: actor.actorId,
      eventType: 'finops.quota_updated',
      targetId: quota.workspaceDir,
      detail: {
        dailyUsdLimit: quota.dailyUsdLimit,
        weeklyUsdLimit: quota.weeklyUsdLimit,
        softDegradePct: quota.softDegradePct,
        degradeStrategy: quota.degradeStrategy,
        hardBlockEnabled: quota.hardBlockEnabled,
      },
    });
    return c.json({ ok: true, quota, decision });
  });

  app.get('/api/finops/quotas/status', (c) => {
    const ws = c.req.query('workspaceDir') || ctx.store.getConfig().writePolicy.defaultWorkspace || '*';
    const decision = evaluateWorkspaceQuota(ctx.store, ws);
    return c.json({ ok: true, decision });
  });

  return app;
}

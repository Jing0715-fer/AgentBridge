import { Hono } from 'hono';
import type { AppContext } from '../app-context.js';
import { selectBanditArm } from '../providers/bandit-router.js';
import type { BanditTaskClass } from '../storage/db-bandit.js';

const VALID_CLASSES = new Set<BanditTaskClass>(['code_fix', 'review', 'plan', 'general']);

function parseTaskClass(raw?: string): BanditTaskClass {
  const v = String(raw || 'general').trim() as BanditTaskClass;
  return VALID_CLASSES.has(v) ? v : 'general';
}

export function createBanditRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/model-pool/bandit/stats', (c) => {
    const tc = c.req.query('taskClass');
    const stats = ctx.store.bandit.listStats(tc ? parseTaskClass(tc) : undefined);
    return c.json({ ok: true, stats });
  });

  app.post('/api/model-pool/bandit/select', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      candidateArmIds?: string[];
      taskClass?: string;
      costWeight?: number;
      referenceCostUsd?: number;
      explorationFloorPct?: number;
    };
    if (!Array.isArray(body.candidateArmIds) || body.candidateArmIds.length === 0) {
      return c.json({ ok: false, error: '请提供非空 candidateArmIds 列表' }, 400);
    }
    const result = selectBanditArm(ctx.store.bandit, {
      candidateArmIds: body.candidateArmIds,
      taskClass: parseTaskClass(body.taskClass),
      costWeight: body.costWeight,
      referenceCostUsd: body.referenceCostUsd,
      explorationFloorPct: body.explorationFloorPct,
    });
    return c.json({ ok: true, ...result });
  });

  app.post('/api/model-pool/bandit/feedback', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      armId?: string;
      taskClass?: string;
      reward?: number;
      costUsd?: number;
      latencyMs?: number;
    };
    if (!body.armId?.trim() || typeof body.reward !== 'number') {
      return c.json({ ok: false, error: '缺少必填字段 armId 或 reward (0..1)' }, 400);
    }
    const stat = ctx.store.bandit.recordFeedback({
      armId: body.armId.trim(),
      taskClass: parseTaskClass(body.taskClass),
      reward: body.reward,
      costUsd: body.costUsd,
      latencyMs: body.latencyMs,
    });
    return c.json({ ok: true, stat }, 201);
  });

  app.post('/api/model-pool/bandit/reset', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { taskClass?: string };
    const actor = ctx.auth.resolveActor(c);
    const cleared = ctx.store.bandit.resetStats(body.taskClass ? parseTaskClass(body.taskClass) : undefined);
    ctx.store.security.recordAuditEntry({
      actorId: actor.actorId,
      eventType: 'bandit.stats_reset',
      targetId: body.taskClass || 'all',
      detail: { cleared },
    });
    return c.json({ ok: true, cleared });
  });

  return app;
}

import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import {
  evaluateCanaryExperiment,
  promoteCanaryExperiment,
  recordAndEvaluateCanarySample,
  rollbackCanaryExperiment,
  selectCanaryArm,
} from '../evals/canary-optimizer.js';
import type { AuthActor } from '../security/rbac.js';

const CreateExperimentSchema = z.object({
  name: z.string().min(1).max(120),
  targetKind: z.enum(['model_route', 'skill_version']),
  baselineRef: z.string().min(1).max(120),
  candidateRef: z.string().min(1).max(120),
  trafficPct: z.number().int().min(5).max(50).optional(),
  minSamples: z.number().int().min(2).max(500).optional(),
  maxPassDropPct: z.number().min(0).max(50).optional(),
  minUsdSavingPct: z.number().min(0).max(95).optional(),
});

const RecordSampleSchema = z.object({
  arm: z.enum(['baseline', 'candidate']),
  sessionId: z.string().nullable().optional(),
  verifyPassed: z.boolean().nullable().default(null),
  durationMs: z.number().min(0).default(0),
  estimatedUsd: z.number().min(0).default(0),
});

export function createCanaryRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/canary/experiments', (c) => {
    const experiments = ctx.store.canary.listExperiments();
    const enriched = experiments.map((exp) => evaluateCanaryExperiment(ctx.store, exp.id)).filter(Boolean);
    return c.json({ experiments: enriched });
  });

  app.post('/api/canary/experiments', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateExperimentSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数无效' }, 400);
    }
    const exp = ctx.store.canary.createExperiment(parsed.data);
    return c.json({ ok: true, experiment: exp }, 201);
  });

  app.get('/api/canary/experiments/:id', (c) => {
    const evalRes = evaluateCanaryExperiment(ctx.store, c.req.param('id'));
    if (!evalRes) return c.json({ error: 'Canary experiment not found' }, 404);
    const samples = ctx.store.canary.listSamples(c.req.param('id'), 100);
    return c.json({ ...evalRes, samples });
  });

  app.get('/api/canary/experiments/:id/assign', (c) => {
    const exp = ctx.store.canary.getExperiment(c.req.param('id'));
    if (!exp) return c.json({ error: 'Canary experiment not found' }, 404);
    const key = String(c.req.query('key') || 'default');
    const arm = selectCanaryArm(exp, key);
    return c.json({
      experimentId: exp.id,
      key,
      arm,
      selectedRef: arm === 'candidate' ? exp.candidateRef : exp.baselineRef,
    });
  });

  app.post('/api/canary/experiments/:id/samples', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = RecordSampleSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '样本参数无效' }, 400);
    }
    const res = await recordAndEvaluateCanarySample(ctx.store, ctx.sse, {
      experimentId: c.req.param('id'),
      ...parsed.data,
    });
    if (!res) return c.json({ error: 'Canary experiment not found' }, 404);
    return c.json({ ok: true, ...res }, 201);
  });

  app.post('/api/canary/experiments/:id/promote', (c) => {
    const actor = (c as { get?: (k: string) => unknown }).get?.('authActor') as AuthActor | undefined;
    const actorId = actor?.actorId || 'local-owner';
    const updated = promoteCanaryExperiment(ctx.store, ctx.sse, c.req.param('id'), actorId);
    if (!updated) return c.json({ error: 'Canary experiment not found' }, 404);
    return c.json({ ok: true, experiment: updated });
  });

  app.post('/api/canary/experiments/:id/rollback', (c) => {
    const actor = (c as { get?: (k: string) => unknown }).get?.('authActor') as AuthActor | undefined;
    const actorId = actor?.actorId || 'local-owner';
    const updated = rollbackCanaryExperiment(ctx.store, ctx.sse, c.req.param('id'), actorId);
    if (!updated) return c.json({ error: 'Canary experiment not found' }, 404);
    return c.json({ ok: true, experiment: updated });
  });

  app.delete('/api/canary/experiments/:id', (c) => {
    const deleted = ctx.store.canary.deleteExperiment(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Canary experiment not found' }, 404);
    return c.json({ ok: true });
  });

  return app;
}

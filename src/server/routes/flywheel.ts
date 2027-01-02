import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import {
  crystallizeLessonToMemory,
  promoteFailureToEvalCase,
  runFlywheelCandidateSweep,
} from '../evals/flywheel-service.js';
import { runOvernightFlywheelSweep } from '../evals/flywheel-scheduler.js';

const PromoteSchema = z.object({
  snapshotId: z.string().min(1),
  failureKind: z.enum(['verify_fail', 'approval_rejected', 'runtime_error']).optional(),
  candidateArms: z.array(z.string().min(1)).max(10).optional(),
  notes: z.string().max(400).optional(),
});

const SweepSchema = z.object({
  candidateArms: z.array(z.string().min(1)).max(10).optional(),
  taskClass: z.enum(['code_fix', 'review', 'plan', 'general']).optional(),
  armOutputs: z
    .record(
      z.string(),
      z.object({
        outputText: z.string(),
        verifyOk: z.boolean().optional(),
        estimatedUsd: z.number().min(0).optional(),
        durationMs: z.number().min(0).optional(),
      })
    )
    .optional(),
});

const CrystallizeSchema = z.object({
  repoDir: z.string().optional(),
  sourceFiles: z.array(z.string().min(1)).max(12).optional(),
  title: z.string().min(1).max(120).optional(),
  summary: z.string().min(1).max(600).optional(),
});

export function createFlywheelRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/flywheel/cases', (c) => {
    const limit = Number(c.req.query('limit') || '50');
    return c.json({
      summary: ctx.store.flywheel.getSummary(),
      cases: ctx.store.flywheel.list(Number.isFinite(limit) ? limit : 50),
    });
  });

  app.post('/api/flywheel/promote', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = PromoteSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid promote payload', details: parsed.error.flatten() }, 400);
    try {
      const result = promoteFailureToEvalCase(ctx.store, parsed.data);
      return c.json(result, result.created ? 201 : 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.post('/api/flywheel/cases/:id/sweep', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = SweepSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid sweep payload', details: parsed.error.flatten() }, 400);
    try {
      const record = runFlywheelCandidateSweep(ctx, c.req.param('id'), parsed.data);
      return c.json({ record });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.post('/api/flywheel/cases/:id/crystallize', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = CrystallizeSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid crystallize payload', details: parsed.error.flatten() }, 400);
    try {
      const result = crystallizeLessonToMemory(ctx.store, c.req.param('id'), parsed.data);
      return c.json(result, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // M47: Overnight Autonomous Flywheel endpoints
  app.post('/api/flywheel/overnight/run', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      lookbackHours?: number;
      maxCases?: number;
      maxBudgetUsd?: number;
      candidateArms?: string[];
      workspaceDir?: string;
    };
    const report = runOvernightFlywheelSweep(ctx, body);
    return c.json({ ok: true, report }, 201);
  });

  app.get('/api/flywheel/overnight/reports', (c) => {
    const limit = Number(c.req.query('limit') || '20');
    return c.json({
      ok: true,
      reports: ctx.store.flywheel.listOvernightRuns(Number.isFinite(limit) ? limit : 20),
    });
  });

  return app;
}

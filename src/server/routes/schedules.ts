import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import { validateCronExpression } from '../control-plane/cron-parser.js';
import { computeNextRunIso, syncRepoSchedules } from '../control-plane/scheduler-engine.js';
import { SCHEDULE_PRESETS } from '../control-plane/scheduler-jobs.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import type { ScheduledJob } from '../storage/db-schedules.js';
import { nowIso, uid } from '../utils/ids.js';

const JobTypeSchema = z.enum([
  'ops.backup_verify',
  'ops.db_vacuum',
  'ops.webhook_replay_failed',
  'ops.doctor_digest',
  'session.run',
  'workflow.run',
  'eval.run',
]);

const CreateScheduleSchema = z.object({
  name: z.string().min(1, '任务名称不能为空').max(100),
  enabled: z.boolean().default(true),
  repoDir: z.string().max(400).nullable().optional(),
  jobType: JobTypeSchema,
  scheduleKind: z.enum(['cron', 'interval']).optional(),
  cronExpr: z.string().max(80).nullable().optional(),
  intervalMs: z.number().int().min(1_000).max(30 * 86_400_000).nullable().optional(),
  timezone: z.string().max(64).default('local'),
  misfirePolicy: z.enum(['skip', 'run_once']).default('skip'),
  onlyWhenRepoChanged: z.boolean().default(false),
  maxDailyUsd: z.number().positive().max(10_000).nullable().optional(),
  requireDoctorOk: z.boolean().default(false),
  maxConsecutiveFailures: z.number().int().min(1).max(20).default(3),
  payload: z.record(z.string(), z.unknown()).default({}),
});

const PatchScheduleSchema = CreateScheduleSchema.partial();

function minAllowedIntervalMs(): number {
  if (
    process.env.NODE_ENV === 'test' ||
    process.env.NODE_TEST_CONTEXT ||
    process.env.AGENT_BRIDGE_ALLOW_FAST_INTERVAL === '1'
  ) {
    return 1_000;
  }
  return 10_000;
}

export function createScheduleRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/control-plane/schedules/presets', (c) => {
    return c.json({ presets: SCHEDULE_PRESETS });
  });

  app.get('/api/control-plane/schedules', (c) => {
    const jobs = ctx.store.schedules.listJobs();
    const counts = ctx.store.schedules.getSummaryCounts();
    return c.json({
      schedules: jobs.map((j) => ({ ...j, running: ctx.scheduler.isRunning(j.id) })),
      summary: {
        ...counts,
        runningCount: ctx.scheduler.runningCount(),
      },
    });
  });

  app.post('/api/control-plane/schedules', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateScheduleSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    }
    const b = parsed.data;
    const scheduleKind: 'cron' | 'interval' =
      b.scheduleKind ?? (b.intervalMs && !b.cronExpr ? 'interval' : 'cron');

    let cronExpr: string | null = null;
    let intervalMs: number | null = null;
    if (scheduleKind === 'cron') {
      const check = validateCronExpression(b.cronExpr || '');
      if (!check.ok) return c.json({ error: check.error }, 400);
      cronExpr = check.normalized;
    } else {
      const minMs = minAllowedIntervalMs();
      if (!b.intervalMs || b.intervalMs < minMs) {
        return c.json({ error: `intervalMs 不能小于 ${minMs}ms` }, 400);
      }
      intervalMs = b.intervalMs;
    }

    let safeRepoDir: string | null = null;
    if (b.repoDir && b.repoDir.trim()) {
      try {
        safeRepoDir = resolveSafeWorkingDir(ctx.store.getConfig(), b.repoDir.trim());
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
      }
    }

    const now = new Date();
    const ts = now.toISOString();
    let nextRunAt: string | null = null;
    if (b.enabled) {
      try {
        nextRunAt = computeNextRunIso({ scheduleKind, cronExpr, intervalMs, timezone: b.timezone }, now);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const job: ScheduledJob = {
      id: uid('sched'),
      name: b.name.trim(),
      enabled: b.enabled,
      source: 'manual',
      repoDir: safeRepoDir,
      jobType: b.jobType,
      scheduleKind,
      cronExpr,
      intervalMs,
      timezone: b.timezone || 'local',
      misfirePolicy: b.misfirePolicy,
      onlyWhenRepoChanged: b.onlyWhenRepoChanged,
      lastSeenCommit: null,
      maxDailyUsd: b.maxDailyUsd ?? null,
      requireDoctorOk: b.requireDoctorOk,
      maxConsecutiveFailures: b.maxConsecutiveFailures,
      consecutiveFailures: 0,
      payload: b.payload || {},
      nextRunAt,
      lastRunAt: null,
      lastStatus: null,
      createdAt: ts,
      updatedAt: ts,
    };

    ctx.store.schedules.upsertJob(job);
    return c.json(job, 201);
  });

  app.patch('/api/control-plane/schedules/:id', async (c) => {
    const existing = ctx.store.schedules.getJob(c.req.param('id'));
    if (!existing) return c.json({ error: 'Schedule not found' }, 404);

    const raw = await c.req.json().catch(() => null);
    const parsed = PatchScheduleSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    }
    const b = parsed.data;
    const scheduleKind = b.scheduleKind ?? existing.scheduleKind;
    let cronExpr = b.cronExpr !== undefined ? b.cronExpr : existing.cronExpr;
    let intervalMs = b.intervalMs !== undefined ? b.intervalMs : existing.intervalMs;

    if (scheduleKind === 'cron') {
      const check = validateCronExpression(cronExpr || '');
      if (!check.ok) return c.json({ error: check.error }, 400);
      cronExpr = check.normalized;
      intervalMs = null;
    } else {
      const minMs = minAllowedIntervalMs();
      if (!intervalMs || intervalMs < minMs) {
        return c.json({ error: `intervalMs 不能小于 ${minMs}ms` }, 400);
      }
      cronExpr = null;
    }

    let safeRepoDir = existing.repoDir;
    if (b.repoDir !== undefined) {
      if (b.repoDir && b.repoDir.trim()) {
        try {
          safeRepoDir = resolveSafeWorkingDir(ctx.store.getConfig(), b.repoDir.trim());
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
        }
      } else {
        safeRepoDir = null;
      }
    }

    const enabled = b.enabled !== undefined ? b.enabled : existing.enabled;
    const timezone = b.timezone ?? existing.timezone;
    const now = new Date();
    const nextRunAt = enabled
      ? computeNextRunIso({ scheduleKind, cronExpr, intervalMs, timezone }, now)
      : null;

    const updated: ScheduledJob = {
      ...existing,
      name: b.name !== undefined ? b.name.trim() : existing.name,
      enabled,
      repoDir: safeRepoDir,
      jobType: b.jobType ?? existing.jobType,
      scheduleKind,
      cronExpr,
      intervalMs,
      timezone,
      misfirePolicy: b.misfirePolicy ?? existing.misfirePolicy,
      onlyWhenRepoChanged: b.onlyWhenRepoChanged ?? existing.onlyWhenRepoChanged,
      maxDailyUsd: b.maxDailyUsd !== undefined ? b.maxDailyUsd : existing.maxDailyUsd,
      requireDoctorOk: b.requireDoctorOk ?? existing.requireDoctorOk,
      maxConsecutiveFailures: b.maxConsecutiveFailures ?? existing.maxConsecutiveFailures,
      payload: b.payload !== undefined ? b.payload : existing.payload,
      nextRunAt,
      updatedAt: now.toISOString(),
    };

    ctx.store.schedules.upsertJob(updated);
    return c.json(updated);
  });

  app.delete('/api/control-plane/schedules/:id', (c) => {
    const id = c.req.param('id');
    const ok = ctx.store.schedules.deleteJob(id);
    return ok ? c.json({ deleted: id }) : c.json({ error: 'Schedule not found' }, 404);
  });

  app.post('/api/control-plane/schedules/:id/toggle', async (c) => {
    const existing = ctx.store.schedules.getJob(c.req.param('id'));
    if (!existing) return c.json({ error: 'Schedule not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
    const nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : !existing.enabled;
    const now = new Date();
    const updated: ScheduledJob = {
      ...existing,
      enabled: nextEnabled,
      consecutiveFailures: nextEnabled ? 0 : existing.consecutiveFailures,
      nextRunAt: nextEnabled ? computeNextRunIso(existing, now) : null,
      updatedAt: nowIso(),
    };
    ctx.store.schedules.upsertJob(updated);
    return c.json(updated);
  });

  app.post('/api/control-plane/schedules/:id/run', async (c) => {
    const id = c.req.param('id');
    const existing = ctx.store.schedules.getJob(id);
    if (!existing) return c.json({ error: 'Schedule not found' }, 404);
    const run = await ctx.scheduler.runJob(id, 'manual');
    const job = ctx.store.schedules.getJob(id);
    return c.json({
      ok: run?.status === 'succeeded',
      skipped: Boolean(run?.status.startsWith('skipped_')),
      run,
      job,
    });
  });

  app.get('/api/control-plane/schedules/:id/runs', (c) => {
    const id = c.req.param('id');
    const existing = ctx.store.schedules.getJob(id);
    if (!existing) return c.json({ error: 'Schedule not found' }, 404);
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 30)));
    return c.json({ jobId: id, runs: ctx.store.schedules.listRuns(id, limit) });
  });

  app.post('/api/control-plane/schedules/sync-repo', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repoDir?: string };
    const cfg = ctx.store.getConfig();
    let safeDir: string;
    try {
      safeDir = resolveSafeWorkingDir(cfg, body.repoDir?.trim() || null);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }
    try {
      const result = syncRepoSchedules(ctx.store, safeDir);
      return c.json({ ok: true, ...result });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  return app;
}

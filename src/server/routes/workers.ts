import { Hono } from 'hono';
import type { AppContext } from '../app-context.js';
import { checkWorkspaceAcl } from '../security/rbac.js';

export function createWorkerRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/workers', (c) => {
    return c.json({ ok: true, workers: ctx.store.workers.listWorkers() });
  });

  app.post('/api/workers/register', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      id?: string;
      name?: string;
      tags?: string[];
      capabilities?: Record<string, unknown>;
    };
    const actor = ctx.auth.resolveActor(c);
    const worker = ctx.store.workers.registerWorker({
      id: body.id,
      name: String(body.name || `worker-${actor.actorId}`),
      actorId: actor.actorId,
      tags: body.tags,
      capabilities: body.capabilities,
    });
    ctx.store.security.recordAuditEntry({
      actorId: actor.actorId,
      eventType: 'worker.registered',
      targetId: worker.id,
      detail: { name: worker.name, tags: worker.tags },
    });
    return c.json({ ok: true, worker }, 201);
  });

  app.post('/api/workers/:id/heartbeat', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { status?: 'online' | 'busy' | 'offline' };
    const worker = ctx.store.workers.heartbeat(id, body.status || 'online');
    if (!worker) return c.json({ ok: false, error: 'Worker 不存在' }, 404);
    return c.json({ ok: true, worker });
  });

  app.get('/api/workers/jobs', (c) => {
    const limit = Number(c.req.query('limit') || 50);
    return c.json({ ok: true, jobs: ctx.store.workers.listJobs(Number.isFinite(limit) ? limit : 50) });
  });

  app.post('/api/workers/jobs', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      sessionId?: string | null;
      requiredTags?: string[];
      repoDir?: string;
      command?: string;
      sandboxPolicy?: Record<string, unknown>;
    };
    if (!body.repoDir?.trim() || !body.command?.trim()) {
      return c.json({ ok: false, error: '缺少必填字段 repoDir 或 command' }, 400);
    }
    const actor = ctx.auth.resolveActor(c);
    const acl = checkWorkspaceAcl(actor, body.repoDir);
    if (!acl.ok) {
      return c.json({ ok: false, error: acl.error }, 403);
    }
    const job = ctx.store.workers.enqueueJob({
      sessionId: body.sessionId ?? null,
      requiredTags: body.requiredTags,
      repoDir: body.repoDir.trim(),
      command: body.command.trim(),
      sandboxPolicy: body.sandboxPolicy,
    });
    ctx.store.security.recordAuditEntry({
      actorId: actor.actorId,
      eventType: 'worker.job_dispatched',
      targetId: job.id,
      detail: { repoDir: job.repoDir, requiredTags: job.requiredTags },
    });
    return c.json({ ok: true, job }, 201);
  });

  app.post('/api/workers/:id/claim', async (c) => {
    const workerId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { leaseSec?: number };
    const actor = ctx.auth.resolveActor(c);
    const job = ctx.store.workers.claimNextJob(workerId, actor, Number(body.leaseSec || 120));
    return c.json({ ok: true, job });
  });

  app.post('/api/workers/:id/jobs/:jobId/complete', async (c) => {
    const workerId = c.req.param('id');
    const jobId = c.req.param('jobId');
    const body = (await c.req.json().catch(() => ({}))) as {
      ok?: boolean;
      exitCode?: number;
      stdout?: string;
      stderr?: string;
      durationMs?: number;
    };
    const job = ctx.store.workers.completeJob(workerId, jobId, {
      ok: Boolean(body.ok),
      exitCode: Number(body.exitCode ?? (body.ok ? 0 : 1)),
      stdout: body.stdout,
      stderr: body.stderr,
      durationMs: body.durationMs,
    });
    if (!job) return c.json({ ok: false, error: '作业不存在或不属于当前 Worker 租约' }, 404);
    const actor = ctx.auth.resolveActor(c);
    ctx.store.security.recordAuditEntry({
      actorId: actor.actorId,
      eventType: 'worker.job_completed',
      targetId: job.id,
      detail: { workerId, status: job.status, exitCode: job.exitCode, durationMs: job.durationMs },
    });
    return c.json({ ok: true, job });
  });

  app.post('/api/workers/reap-leases', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { nowMs?: number; workerStaleSec?: number };
    const res = ctx.store.workers.reapExpiredLeases(
      body.nowMs ? Number(body.nowMs) : Date.now(),
      body.workerStaleSec ? Number(body.workerStaleSec) : 45
    );
    return c.json({ ok: true, ...res });
  });

  return app;
}

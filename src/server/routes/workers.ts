import { Hono, type Context } from 'hono';
import type { AppContext } from '../app-context.js';
import { checkWorkspaceAcl } from '../security/rbac.js';
import type { WorkerTrustTier } from '../storage/db-workers.js';

async function readJsonAndVerifyWorker(
  ctx: AppContext,
  c: Context,
  workerId: string
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: 401; error: string }> {
  const rawBody = await c.req.text().catch(() => '');
  const sigCheck = ctx.store.workers.verifyWorkerSignature(
    workerId,
    {
      workerIdHeader: c.req.header('x-ab-worker-id'),
      timestampHeader: c.req.header('x-ab-timestamp'),
      signatureHeader: c.req.header('x-ab-signature'),
    },
    rawBody
  );
  if (!sigCheck.ok) {
    return { ok: false, status: 401, error: sigCheck.reason || 'Worker 签名校验失败' };
  }
  try {
    const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    return { ok: true, body: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch {
    return { ok: true, body: {} };
  }
}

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
      trustTier?: WorkerTrustTier;
      taints?: string[];
      signingSecret?: string;
    };
    const actor = ctx.auth.resolveActor(c);
    const worker = ctx.store.workers.registerWorker({
      id: body.id,
      name: String(body.name || `worker-${actor.actorId}`),
      actorId: actor.actorId,
      tags: body.tags,
      capabilities: body.capabilities,
      trustTier: body.trustTier,
      taints: body.taints,
      signingSecret: body.signingSecret,
    });
    ctx.store.security.recordAuditEntry({
      actorId: actor.actorId,
      eventType: 'worker.registered',
      targetId: worker.id,
      detail: {
        name: worker.name,
        tags: worker.tags,
        trustTier: worker.trustTier,
        taints: worker.taints,
        hasSigningSecret: worker.hasSigningSecret,
      },
    });
    return c.json({ ok: true, worker }, 201);
  });

  app.post('/api/workers/:id/heartbeat', async (c) => {
    const id = c.req.param('id');
    const verified = await readJsonAndVerifyWorker(ctx, c, id);
    if (!verified.ok) return c.json({ ok: false, error: verified.error }, verified.status);
    const status = verified.body.status as 'online' | 'busy' | 'offline' | undefined;
    const worker = ctx.store.workers.heartbeat(id, status || 'online');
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
      requiredTrustTier?: WorkerTrustTier;
      tolerations?: string[];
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
      requiredTrustTier: body.requiredTrustTier,
      tolerations: body.tolerations,
      repoDir: body.repoDir.trim(),
      command: body.command.trim(),
      sandboxPolicy: body.sandboxPolicy,
    });
    ctx.store.security.recordAuditEntry({
      actorId: actor.actorId,
      eventType: 'worker.job_dispatched',
      targetId: job.id,
      detail: {
        repoDir: job.repoDir,
        requiredTags: job.requiredTags,
        requiredTrustTier: job.requiredTrustTier,
        tolerations: job.tolerations,
      },
    });
    return c.json({ ok: true, job }, 201);
  });

  app.post('/api/workers/:id/claim', async (c) => {
    const workerId = c.req.param('id');
    const verified = await readJsonAndVerifyWorker(ctx, c, workerId);
    if (!verified.ok) return c.json({ ok: false, error: verified.error }, verified.status);
    const actor = ctx.auth.resolveActor(c);
    const job = ctx.store.workers.claimNextJob(workerId, actor, Number(verified.body.leaseSec || 120));
    return c.json({ ok: true, job });
  });

  app.post('/api/workers/:id/jobs/:jobId/complete', async (c) => {
    const workerId = c.req.param('id');
    const jobId = c.req.param('jobId');
    const verified = await readJsonAndVerifyWorker(ctx, c, workerId);
    if (!verified.ok) return c.json({ ok: false, error: verified.error }, verified.status);
    const body = verified.body;
    const job = ctx.store.workers.completeJob(workerId, jobId, {
      ok: Boolean(body.ok),
      exitCode: Number(body.exitCode ?? (body.ok ? 0 : 1)),
      stdout: typeof body.stdout === 'string' ? body.stdout : undefined,
      stderr: typeof body.stderr === 'string' ? body.stderr : undefined,
      durationMs: typeof body.durationMs === 'number' ? body.durationMs : undefined,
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

  // M49: Remote Worker live log ingestion (DLP-redacted)
  app.post('/api/workers/jobs/:jobId/logs', async (c) => {
    const jobId = c.req.param('jobId');
    const workerIdHdr = c.req.header('x-ab-worker-id');
    let body: { stream?: 'stdout' | 'stderr'; chunk?: string };
    if (workerIdHdr) {
      const verified = await readJsonAndVerifyWorker(ctx, c, workerIdHdr);
      if (!verified.ok) return c.json({ ok: false, error: verified.error }, verified.status);
      body = verified.body as { stream?: 'stdout' | 'stderr'; chunk?: string };
    } else {
      body = (await c.req.json().catch(() => ({}))) as { stream?: 'stdout' | 'stderr'; chunk?: string };
    }
    if (!body.chunk) return c.json({ ok: false, error: '缺少日志 chunk' }, 400);
    const entry = ctx.store.workers.appendJobLog(jobId, body.stream === 'stderr' ? 'stderr' : 'stdout', body.chunk);
    if (!entry) return c.json({ ok: false, error: '作业不存在' }, 404);
    ctx.sse.broadcast('worker_job_log', entry);
    return c.json({ ok: true, entry }, 201);
  });

  // M49: Remote Worker live log stream (SSE or JSON snapshot)
  app.get('/api/workers/jobs/:jobId/logs/stream', (c) => {
    const jobId = c.req.param('jobId');
    const job = ctx.store.workers.getJob(jobId);
    if (!job) return c.json({ ok: false, error: '作业不存在' }, 404);
    const afterId = Number(c.req.query('afterId') || 0);
    const logs = ctx.store.workers.listJobLogs(jobId, Number.isFinite(afterId) ? afterId : 0, 200);
    if (c.req.query('format') === 'json') {
      return c.json({ ok: true, jobId, status: job.status, logs });
    }
    const encoder = new TextEncoder();
    const lines = [
      `event: init\ndata: ${JSON.stringify({ jobId, status: job.status, count: logs.length })}\n\n`,
      ...logs.map((l) => `id: ${l.id}\nevent: log\ndata: ${JSON.stringify(l)}\n\n`),
      `event: done\ndata: ${JSON.stringify({ jobId, status: job.status })}\n\n`,
    ];
    return new Response(encoder.encode(lines.join('')), {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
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

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from './app-context.js';
import { SchedulerEngine } from './control-plane/scheduler-engine.js';
import { ControlPlaneTriggerEngine } from './control-plane/trigger-engine.js';
import { EvalEngine } from './evals/eval-engine.js';
import { runOvernightFlywheelSweep } from './evals/flywheel-scheduler.js';
import { DeliveryService } from './git/delivery-service.js';
import { WorktreeManager } from './git/worktree-manager.js';
import { ExternalMcpRegistry } from './mcp/external-mcp-registry.js';
import { ArenaService, WatchdogManager } from './orchestrator/arena-watchdog.js';
import { Orchestrator } from './orchestrator/orchestrator.js';
import { spawnSubSession } from './orchestrator/subsession-manager.js';
import { WriteService } from './policy/write-service.js';
import { createDefaultProviderRegistry } from './providers/index.js';
import { ModelPoolRouter } from './providers/pool-router.js';
import { ProviderResilienceManager } from './providers/resilience.js';
import { createApprovalRoutes } from './routes/approvals.js';
import { createAttachmentRoutes } from './routes/attachments.js';
import { createAuthRoutes } from './routes/auth.js';
import { createAutopilotRoutes } from './routes/autopilot.js';
import { createBanditRoutes } from './routes/bandit.js';
import { createFinOpsQuotaRoutes } from './routes/finops-quotas.js';
import { createFlywheelRoutes } from './routes/flywheel.js';
import { createCanaryRoutes } from './routes/canary.js';
import { createControlPlaneRoutes } from './routes/control-plane.js';
import { createEvalRoutes } from './routes/evals.js';
import { createExternalMcpRoutes } from './routes/mcp-external.js';
import { createMessageRoutes } from './routes/messages.js';
import { createModelPoolRoutes } from './routes/model-pool.js';
import { createOpenApiRoutes } from './routes/openapi.js';
import { createOpsRoutes } from './routes/ops.js';
import { createProviderRoutes } from './routes/providers.js';
import { createReplayRoutes } from './routes/replay.js';
import { createScheduleRoutes } from './routes/schedules.js';
import { createSecurityRoutes } from './routes/security.js';
import { createSessionRoutes } from './routes/sessions.js';
import { createSkillsWorkflowRoutes } from './routes/skills-workflows.js';
import { createWorkerRoutes } from './routes/workers.js';
import { createWriteRoutes } from './routes/writes.js';
import { ActiveTurnRegistry } from './runners/process-runner.js';
import { AuthService } from './security/auth.js';
import { resolveStaticAsset } from './security/path-guard.js';
import { SseBroker } from './sse/broker.js';
import { AgentBridgeStore } from './storage/db.js';
import { migrateLegacyDataIfNeeded, type MigrationSummary } from './storage/migrate-legacy.js';
import { recordSessionSpan } from './telemetry/otlp-exporter.js';
import { renderPrometheusMetrics } from './telemetry/prometheus-metrics.js';
import { WorkflowEngine } from './workflows/workflow-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export interface CreateAppOptions {
  dataDir?: string;
  publicDir?: string;
  host?: string;
  port?: number;
  defaultWorkspace?: string;
  authToken?: string;
  geminiUrl?: string;
  geminiEnabled?: boolean;
  geminiAutoStart?: boolean;
  startWatchdogs?: boolean;
  startScheduler?: boolean;
  schedulerTickMs?: number;
}

export interface AgentBridgeInstance {
  app: Hono;
  ctx: AppContext;
  migration: MigrationSummary;
  reconciled: { healedSessions: number; healedAgents: number; healedDeliveries: number };
  dispose: () => void;
}

export function createAgentBridgeApp(opts: CreateAppOptions = {}): AgentBridgeInstance {
  const projectRoot = path.resolve(__dirname, '..', '..');
  const dataDir = opts.dataDir ?? process.env.AGENT_BRIDGE_DATA_DIR ?? path.join(projectRoot, 'data');
  const publicDir = opts.publicDir ?? path.join(projectRoot, 'dist', 'public');
  const host = opts.host ?? process.env.HOST ?? '127.0.0.1';
  const port = opts.port ?? Number(process.env.PORT ?? 3880);

  const store = new AgentBridgeStore(dataDir, opts.defaultWorkspace ?? process.cwd());
  const migration = migrateLegacyDataIfNeeded(store);
  const reconciled = store.reconcileRuntimeState();

  const auth = new AuthService(dataDir, opts.authToken);
  auth.setScopedKeyResolver((plain) => store.security.findActiveKeyByPlainToken(plain));
  const sse = new SseBroker();
  const activeTurns = new ActiveTurnRegistry();
  const externalMcp = new ExternalMcpRegistry(store, sse);
  const { registry: providers, geminiWeb } = createDefaultProviderRegistry(store.blobs, {
    geminiUrl: opts.geminiUrl,
    geminiEnabled: opts.geminiEnabled,
    geminiAutoStart: opts.geminiAutoStart,
    externalMcp,
    security: store.security,
  });

  let actualPort = port;
  const getPublicBaseUrl = () => `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;

  const writes = new WriteService(store, sse, getPublicBaseUrl);
  const worktrees = new WorktreeManager(store, sse);
  const delivery = new DeliveryService(store, sse, worktrees);
  const resilience = new ProviderResilienceManager();
  const modelPool = new ModelPoolRouter(store, providers, resilience, externalMcp, writes, (sp) => {
    recordSessionSpan(store, {
      sessionId: sp.sessionId,
      kind: 'builtin_tool',
      name: `${sp.toolName} (${sp.providerId})`,
      status: sp.ok ? 'ok' : 'error',
      startMs: sp.startMs,
      endMs: sp.endMs,
      attributes: { providerId: sp.providerId, toolName: sp.toolName, ok: sp.ok },
    });
  });
  const orchestrator = new Orchestrator(store, providers, activeTurns, writes, sse, undefined, resilience, modelPool);
  const arenas = new ArenaService(store, sse, worktrees);
  const controlPlane = new ControlPlaneTriggerEngine(store, sse, orchestrator, worktrees, getPublicBaseUrl);
  const scheduler = new SchedulerEngine(store, sse, orchestrator);
  const workflows = new WorkflowEngine(store, providers, modelPool, sse, orchestrator, worktrees);
  const evals = new EvalEngine(store, providers, modelPool, sse);
  scheduler.registerExecutor('workflow.run', async (job) => {
    const workflowId = String(job.payload.workflowId || '').trim();
    const input = String(job.payload.input || job.name).trim();
    if (!workflowId) {
      return { ok: false, estimatedUsd: 0, summary: '缺少 payload.workflowId', error: 'Missing payload.workflowId' };
    }
    const detail = await workflows.startWorkflow({
      workflowId,
      input,
      repoDir: job.repoDir || undefined,
      isolateWorktree: Boolean(job.payload.isolateWorktree),
      sync: true,
    });
    const ok = detail.run.status === 'completed' || detail.run.status === 'awaiting_gate';
    return {
      ok,
      sessionId: detail.run.sessionId,
      estimatedUsd: 0,
      summary: `Workflow「${detail.run.workflowName}」状态: ${detail.run.status} (${detail.run.currentStageIndex}/${detail.run.totalStages})`,
      error: ok ? null : detail.run.error || `Workflow ended with ${detail.run.status}`,
      metrics: { runId: detail.run.id, status: detail.run.status },
    };
  });
  scheduler.registerExecutor('eval.run', async (job) => {
    const suiteId = String(job.payload.suiteId || '').trim();
    if (!suiteId) {
      return { ok: false, estimatedUsd: 0, summary: '缺少 payload.suiteId', error: 'Missing payload.suiteId' };
    }
    const minPassRate = Number(job.payload.minPassRate ?? 0);
    const detail = await evals.runSuite(suiteId, { sync: true });
    const passRate = detail.run.summary.overallPassRatePct;
    const totalUsd = detail.run.summary.candidates.reduce((a, c) => a + c.totalEstimatedUsd, 0);
    const ok = detail.run.status === 'completed' && passRate >= minPassRate;
    return {
      ok,
      estimatedUsd: Number(totalUsd.toFixed(5)),
      summary: `Eval「${detail.run.suiteName}」通过率 ${passRate}% (阈值 ${minPassRate}%)`,
      error: ok ? null : `通过率 ${passRate}% 低于阈值 ${minPassRate}%`,
      metrics: { runId: detail.run.id, passRate },
    };
  });
  const watchdogs = new WatchdogManager(store, sse, getPublicBaseUrl, controlPlane);

  if (opts.startWatchdogs !== false) {
    watchdogs.syncAll();
  }
  if (opts.startScheduler !== false && opts.startWatchdogs !== false) {
    scheduler.start(opts.schedulerTickMs ?? 5_000);
  } else if (opts.startScheduler === true) {
    scheduler.start(opts.schedulerTickMs ?? 5_000);
  }

  // M41: Background remote worker expired-lease reaper
  const workerLeaseTimer =
    opts.startWatchdogs !== false
      ? setInterval(() => {
          try {
            store.workers.reapExpiredLeases();
          } catch {}
        }, 30_000)
      : null;
  if (workerLeaseTimer && typeof workerLeaseTimer.unref === 'function') {
    workerLeaseTimer.unref();
  }

  const ctx: AppContext = {
    store,
    auth,
    sse,
    providers,
    modelPool,
    resilience,
    geminiWeb,
    activeTurns,
    writes,
    worktrees,
    delivery,
    orchestrator,
    arenas,
    watchdogs,
    controlPlane,
    scheduler,
    workflows,
    evals,
    externalMcp,
    publicDir,
    host,
    port,
    getPublicBaseUrl,
  };

  modelPool.setSubtaskSpawner(async (parentId, input) => {
    const res = await spawnSubSession(ctx, parentId, { ...input, triggeredByTool: true, autoStart: false });
    return { id: res.child.id, title: res.child.title, depth: res.depth, status: res.child.status };
  });

  // M47: Register overnight autonomous flywheel scheduler executor
  scheduler.registerExecutor('flywheel.overnight', async (job) => {
    const report = runOvernightFlywheelSweep(ctx, {
      lookbackHours: Number(job.payload.lookbackHours ?? 24),
      maxCases: Number(job.payload.maxCases ?? 10),
      maxBudgetUsd: Number(job.payload.maxBudgetUsd ?? 1.0),
      workspaceDir: job.repoDir || undefined,
    });
    return {
      ok: true,
      estimatedUsd: report.estimatedUsd,
      summary: `夜间飞轮扫描 ${report.scannedFailures} 项，提升 ${report.promotedCount}、寻优 ${report.sweptCount}、沉淀记忆 ${report.crystallizedCount}`,
      metrics: {
        runId: report.id,
        scannedFailures: report.scannedFailures,
        sweptCount: report.sweptCount,
        stoppedByQuota: report.stoppedByQuota,
      },
    };
  });

  const app = new Hono();

  // Global error boundary (never crash process on malformed request!)
  app.onError((err, c) => {
    const status = (err as { status?: number }).status || 500;
    return c.json({ error: err.message || 'Internal Server Error' }, status as 400 | 413 | 500);
  });

  // Strict security headers, Origin/CORS check, and 4MB JSON body cap (attachments endpoint enforces its own 8MB cap)
  app.use('*', auth.securityHeadersMiddleware());
  const defaultBodyLimit = bodyLimit({
    maxSize: 4 * 1024 * 1024,
    onError: (c) => c.json({ error: 'Payload too large (max 4MB)' }, 413),
  });
  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/attachments') return next();
    return defaultBodyLimit(c, next);
  });
  app.use('/api/*', auth.apiAuthMiddleware());
  app.use('/metrics', auth.apiAuthMiddleware());
  app.get('/metrics', (_c) => {
    const body = renderPrometheusMetrics({ store: ctx.store, activeTurns: ctx.activeTurns, worktrees: ctx.worktrees });
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  });

  // Mount modular API routers
  app.route('/', createAuthRoutes(ctx));
  app.route('/', createApprovalRoutes(ctx));
  app.route('/', createAutopilotRoutes(ctx));
  app.route('/', createSecurityRoutes(ctx));
  app.route('/', createAttachmentRoutes(ctx));
  app.route('/', createSessionRoutes(ctx));
  app.route('/', createMessageRoutes(ctx));
  app.route('/', createWriteRoutes(ctx));
  app.route('/', createProviderRoutes(ctx));
  app.route('/', createModelPoolRoutes(ctx));
  app.route('/', createOpsRoutes(ctx));
  app.route('/', createControlPlaneRoutes(ctx));
  app.route('/', createScheduleRoutes(ctx));
  app.route('/', createSkillsWorkflowRoutes(ctx));
  app.route('/', createEvalRoutes(ctx));
  app.route('/', createCanaryRoutes(ctx));
  app.route('/', createReplayRoutes(ctx));
  app.route('/', createWorkerRoutes(ctx));
  app.route('/', createBanditRoutes(ctx));
  app.route('/', createFinOpsQuotaRoutes(ctx));
  app.route('/', createFlywheelRoutes(ctx));
  app.route('/', createOpenApiRoutes());
  app.route('/', createExternalMcpRoutes(ctx));

  // Static SPA asset serving (dist/public) with strict path-boundary check
  app.get('*', (c) => {
    const reqPath = new URL(c.req.url).pathname;
    if (reqPath.startsWith('/api/')) {
      return c.json({ error: 'API route not found' }, 404);
    }
    if (!fs.existsSync(publicDir)) {
      return c.html(
        '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#09090b;color:#e4e4e7"><h2>AgentBridge v3 Backend Running</h2><p>Frontend bundle not built yet. Run <code>npm run build:web</code> or <code>npm run dev:web</code>.</p></body></html>',
        200
      );
    }

    const candidate = resolveStaticAsset(publicDir, reqPath === '/' || reqPath === '/mobile' || reqPath === '/mobile/' ? '/index.html' : reqPath);
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      const buf = fs.readFileSync(candidate);
      return new Response(buf, {
        status: 200,
        headers: {
          'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
          'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // SPA fallback to index.html for client-side routes (/mobile, /writes, /arena, etc.)
    const indexPath = path.join(publicDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      return c.html(fs.readFileSync(indexPath, 'utf8'), 200);
    }
    return c.text('Not Found', 404);
  });

  const dispose = () => {
    if (workerLeaseTimer) clearInterval(workerLeaseTimer);
    scheduler.stop();
    watchdogs.stopAll();
    orchestrator.clearAllTimers();
    activeTurns.abortAll();
    sse.closeAll();
    store.close();
  };

  return {
    app,
    ctx: Object.defineProperty(ctx, 'port', {
      get: () => actualPort,
      set: (v: number) => {
        actualPort = v;
      },
      enumerable: true,
    }),
    migration,
    reconciled,
    dispose,
  };
}

export async function startAgentBridgeServer(opts: CreateAppOptions = {}) {
  const inst = createAgentBridgeApp(opts);
  const host = inst.ctx.host;
  const requestedPort = opts.port ?? Number(process.env.PORT ?? 3880);

  return await new Promise<{
    instance: AgentBridgeInstance;
    port: number;
    url: string;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    const server = serve(
      {
        fetch: inst.app.fetch,
        hostname: host,
        port: requestedPort,
      },
      (info) => {
        inst.ctx.port = info.port;
        const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${info.port}`;
        resolve({
          instance: inst,
          port: info.port,
          url,
          close: async () => {
            inst.dispose();
            await new Promise<void>((res) => server.close(() => res()));
          },
        });
      }
    );
    server.on('error', reject);
  });
}

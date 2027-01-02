import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from './app-context.js';
import { SchedulerEngine } from './control-plane/scheduler-engine.js';
import { ControlPlaneTriggerEngine } from './control-plane/trigger-engine.js';
import { DeliveryService } from './git/delivery-service.js';
import { WorktreeManager } from './git/worktree-manager.js';
import { ExternalMcpRegistry } from './mcp/external-mcp-registry.js';
import { ArenaService, WatchdogManager } from './orchestrator/arena-watchdog.js';
import { Orchestrator } from './orchestrator/orchestrator.js';
import { WriteService } from './policy/write-service.js';
import { createDefaultProviderRegistry } from './providers/index.js';
import { ProviderResilienceManager } from './providers/resilience.js';
import { createAuthRoutes } from './routes/auth.js';
import { createControlPlaneRoutes } from './routes/control-plane.js';
import { createExternalMcpRoutes } from './routes/mcp-external.js';
import { createMessageRoutes } from './routes/messages.js';
import { createOpsRoutes } from './routes/ops.js';
import { createProviderRoutes } from './routes/providers.js';
import { createScheduleRoutes } from './routes/schedules.js';
import { createSessionRoutes } from './routes/sessions.js';
import { createWriteRoutes } from './routes/writes.js';
import { ActiveTurnRegistry } from './runners/process-runner.js';
import { AuthService } from './security/auth.js';
import { resolveStaticAsset } from './security/path-guard.js';
import { SseBroker } from './sse/broker.js';
import { AgentBridgeStore } from './storage/db.js';
import { migrateLegacyDataIfNeeded, type MigrationSummary } from './storage/migrate-legacy.js';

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
  const sse = new SseBroker();
  const activeTurns = new ActiveTurnRegistry();
  const externalMcp = new ExternalMcpRegistry(store, sse);
  const { registry: providers, geminiWeb } = createDefaultProviderRegistry(store.blobs, {
    geminiUrl: opts.geminiUrl,
    geminiEnabled: opts.geminiEnabled,
    geminiAutoStart: opts.geminiAutoStart,
    externalMcp,
  });

  let actualPort = port;
  const getPublicBaseUrl = () => `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;

  const writes = new WriteService(store, sse, getPublicBaseUrl);
  const worktrees = new WorktreeManager(store, sse);
  const delivery = new DeliveryService(store, sse, worktrees);
  const resilience = new ProviderResilienceManager();
  const orchestrator = new Orchestrator(store, providers, activeTurns, writes, sse, undefined, resilience);
  const arenas = new ArenaService(store, sse, worktrees);
  const controlPlane = new ControlPlaneTriggerEngine(store, sse, orchestrator, worktrees, getPublicBaseUrl);
  const scheduler = new SchedulerEngine(store, sse, orchestrator);
  const watchdogs = new WatchdogManager(store, sse, getPublicBaseUrl, controlPlane);

  if (opts.startWatchdogs !== false) {
    watchdogs.syncAll();
  }
  if (opts.startScheduler !== false && opts.startWatchdogs !== false) {
    scheduler.start(opts.schedulerTickMs ?? 5_000);
  } else if (opts.startScheduler === true) {
    scheduler.start(opts.schedulerTickMs ?? 5_000);
  }

  const ctx: AppContext = {
    store,
    auth,
    sse,
    providers,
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
    externalMcp,
    publicDir,
    host,
    port,
    getPublicBaseUrl,
  };

  const app = new Hono();

  // Global error boundary (never crash process on malformed request!)
  app.onError((err, c) => {
    const status = (err as { status?: number }).status || 500;
    return c.json({ error: err.message || 'Internal Server Error' }, status as 400 | 413 | 500);
  });

  // Strict security headers, Origin/CORS check, and 4MB JSON body cap (destroys oversized stream immediately!)
  app.use('*', auth.securityHeadersMiddleware());
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: 4 * 1024 * 1024,
      onError: (c) => c.json({ error: 'Payload too large (max 4MB)' }, 413),
    })
  );
  app.use('/api/*', auth.apiAuthMiddleware());

  // Mount modular API routers
  app.route('/', createAuthRoutes(ctx));
  app.route('/', createSessionRoutes(ctx));
  app.route('/', createMessageRoutes(ctx));
  app.route('/', createWriteRoutes(ctx));
  app.route('/', createProviderRoutes(ctx));
  app.route('/', createOpsRoutes(ctx));
  app.route('/', createControlPlaneRoutes(ctx));
  app.route('/', createScheduleRoutes(ctx));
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

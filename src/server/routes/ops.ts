import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  DEBATE_PRESETS,
  GEMINI_EXEC_MODE_PROMPTS,
  PROMPT_TEMPLATES,
  SESSION_MODE_PRESETS,
} from '../../shared/constants.js';
import { type Watchdog } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { sanitizeAgent, sanitizeConfig } from '../security/auth.js';
import {
  resolveSafeWorkingDir,
  validateVerificationCommand,
} from '../security/policy.js';
import { buildEnhancedCollaborationMetrics } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import { registerOpsBenchmarkRoutes } from './ops-benchmarks.js';
import { registerOpsConfigAgentRoutes } from './ops-config-agents.js';
import { registerOpsKnowledgeRoutes } from './ops-knowledge.js';

const CreateWatchdogSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  workspaceDir: z.string().optional(),
  command: z.string().min(1).max(500),
  intervalSec: z.number().int().min(60).max(86400).optional(),
  enabled: z.boolean().optional(),
  confirmed: z.boolean().optional(),
});

export function createOpsRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  // Health & readiness probes
  app.get('/healthz', (c) => c.json({ ok: true, bootId: ctx.sse.bootId, ts: nowIso() }));
  app.get('/readyz', (c) =>
    c.json({
      ok: true,
      bootId: ctx.sse.bootId,
      dbBytes: ctx.store.getDbFileSizeBytes(),
      sseClients: ctx.sse.clientCount(),
      activeTurns: ctx.activeTurns.list().length,
    })
  );

  // Full sanitized bootstrap state
  app.get('/api/state', (c) => {
    const config = sanitizeConfig(ctx.store.getConfig());
    const agents = ctx.store.listAgents().map(sanitizeAgent);
    const sessions = ctx.store.listSessions();
    const messages = ctx.store.listMessages({ limit: 500 });
    const pendingWrites = ctx.store.listWriteProposals({ limit: 200 });

    return c.json({
      bootId: ctx.sse.bootId,
      config,
      channels: ctx.store.listChannels(),
      sessions,
      agents,
      messages,
      pendingWrites,
      writeProposals: pendingWrites, // Unified alias so zero consumers ever mismatch
      decisionLedger: ctx.store.listLedger(undefined, 100),
      arenas: ctx.arenas.listComparisons(),
      watchdogs: ctx.store.listWatchdogs(),
      registeredWorkspaces: ctx.store.listRegisteredWorkspaces(),
      triggerRules: ctx.store.listTriggerRules(),
      controlPlaneEvents: ctx.store.listControlPlaneEvents(60),
      deliveryRecords: ctx.store.listDeliveryRecords({ limit: 40 }),
      traces: ctx.store.listTraces(120),
      behaviors: ctx.store.listBehaviors(120),
      activeTurns: ctx.activeTurns.list(),
      debatePresets: DEBATE_PRESETS,
      sessionModePresets: SESSION_MODE_PRESETS,
      geminiExecModePrompts: GEMINI_EXEC_MODE_PROMPTS,
      promptTemplates: PROMPT_TEMPLATES,
      geminiAutoStart: ctx.geminiWeb.autoStartState,
      connectedBridges: ctx.sse.connectedAgentIds(),
    });
  });

  // Real-time SSE stream with Last-Event-ID replay & heartbeat
  app.get('/api/events', (c) => {
    const agentId = (c.req.query('agentId') || '').trim().toLowerCase() || null;
    const channelId = (c.req.query('channelId') || '').trim() || null;
    const lastEventId = c.req.header('last-event-id') || c.req.query('lastEventId') || null;

    if (agentId) {
      const ag = ctx.store.getAgent(agentId);
      if (ag) {
        ag.status = 'online';
        ag.lastSeen = nowIso();
        ctx.store.upsertAgent(ag);
        ctx.sse.broadcast('agent_updated', sanitizeAgent(ag));
      }
    }

    return streamSSE(c, async (stream) => {
      let closed = false;
      const client = ctx.sse.addClient({
        agentId,
        channelId,
        lastEventId,
        write: (raw) => {
          if (!closed) {
            void stream.write(raw).catch(() => {
              closed = true;
            });
          }
        },
        close: () => {
          closed = true;
          void stream.close().catch(() => {});
        },
      });

      const keepAlive = setInterval(() => {
        if (closed) return;
        void stream.write(': ping\n\n').catch(() => {
          closed = true;
        });
      }, 20_000);
      if (typeof keepAlive.unref === 'function') keepAlive.unref();

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          closed = true;
          clearInterval(keepAlive);
          ctx.sse.removeClient(client);
          resolve();
        });
      });
    });
  });

  // Monitor & Structured Telemetry Metrics (v3.1: includes byPreset & byProvider + P50/P95 + First-Pass Verify Rate)
  app.get('/api/metrics/collaboration', (c) => {
    return c.json(buildEnhancedCollaborationMetrics(ctx.store));
  });

  app.get('/api/deliveries', (c) => {
    const sessionId = c.req.query('sessionId') || undefined;
    const limit = Number(c.req.query('limit') || 50);
    return c.json({ deliveries: ctx.store.listDeliveryRecords({ sessionId, limit }) });
  });

  app.get('/api/monitor/summary', (c) => {
    const config = sanitizeConfig(ctx.store.getConfig());
    const agents = ctx.store.listAgents().map((ag) => {
      const safe = sanitizeAgent(ag);
      const rate = ctx.orchestrator.getAgentRateMetrics(ag.id);
      const unreadInbox = ctx.store.listInboxForAgent(ag.id, { unreadOnly: true }).length;
      const allMsgs = ctx.store.listMessages({ limit: 1000 });
      const sentCount = allMsgs.filter((m) => m.senderId === ag.id).length;
      const receivedCount = allMsgs.filter(
        (m) =>
          m.senderId !== ag.id &&
          (m.mentions.includes(ag.id) || m.mentions.includes('all') || m.deliveries.some((d) => d.targetAgentId === ag.id))
      ).length;
      const handoffCount = allMsgs.filter((m) => {
        const payload = m.payload && typeof m.payload === 'object' ? (m.payload as Record<string, unknown>) : null;
        return m.senderId === ag.id && String(payload?.protocol || '').includes('handoff');
      }).length;

      return {
        ...safe,
        status: rate.cooldownRemainingSec > 0 ? 'cooldown' : safe.status,
        sseConnected: ctx.sse.isAgentConnected(ag.id),
        hasWebhook: Boolean(ag.webhookUrl),
        unreadInbox,
        sentCount,
        receivedCount,
        handoffCount,
        ...rate,
      };
    });

    const sessions = ctx.store.listSessions();
    return c.json({
      generatedAt: nowIso(),
      config,
      totals: {
        channels: ctx.store.listChannels().length,
        sessions: sessions.length,
        activeSessions: sessions.filter((s) => ['running', 'waiting_agent', 'verifying'].includes(s.status)).length,
        agents: agents.length,
        pendingWrites: ctx.store.countPendingWrites(),
        dbFileBytes: ctx.store.getDbFileSizeBytes(),
      },
      agents,
      circuits: ctx.resilience.listAllStatuses(ctx.providers.list().map((p) => p.id)),
      recentBehaviors: ctx.store.listBehaviors(120),
    });
  });

  // Arenas
  app.get('/api/arenas', (c) => c.json({ arenas: ctx.arenas.listComparisons() }));

  app.patch('/api/arenas/:id', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { winner?: 'A' | 'B' | 'tie' | null; notes?: string };
    try {
      const updated = ctx.arenas.updateArena(c.req.param('id'), body);
      return c.json(updated);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.delete('/api/arenas/:id', (c) => {
    const ok = ctx.store.deleteArena(c.req.param('id'));
    return ok ? c.json({ deleted: c.req.param('id') }) : c.json({ error: 'Not found' }, 404);
  });

  // Watchdogs
  app.get('/api/watchdogs', (c) => c.json({ watchdogs: ctx.store.listWatchdogs() }));

  app.post('/api/watchdogs', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateWatchdogSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);

    const cfg = ctx.store.getConfig();
    const cmdCheck = validateVerificationCommand(cfg, parsed.data.command, {
      allowConfirmedNonAllowlist: Boolean(parsed.data.confirmed),
    });
    if (!cmdCheck.ok) return c.json({ error: cmdCheck.error }, 403);

    let wsDir: string;
    try {
      wsDir = resolveSafeWorkingDir(cfg, parsed.data.workspaceDir);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }

    const wd: Watchdog = {
      id: uid('wd'),
      name: (parsed.data.name || parsed.data.command.slice(0, 32)).trim(),
      workspaceDir: wsDir,
      command: parsed.data.command.trim(),
      intervalSec: parsed.data.intervalSec ?? 300,
      enabled: parsed.data.enabled !== false,
      runCount: 0,
      failCount: 0,
      lastRunAt: null,
      lastOk: null,
      lastExitCode: null,
      lastDurationMs: null,
      lastOutput: '',
      createdAt: nowIso(),
    };
    ctx.store.upsertWatchdog(wd);
    ctx.watchdogs.syncAll();
    ctx.sse.broadcast('watchdog_updated', wd);
    return c.json(wd, 201);
  });

  app.patch('/api/watchdogs/:id', async (c) => {
    const wd = ctx.store.getWatchdog(c.req.param('id'));
    if (!wd) return c.json({ error: 'Watchdog not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Partial<Watchdog> & { confirmed?: boolean };
    if (typeof body.name === 'string' && body.name.trim()) wd.name = body.name.trim().slice(0, 80);
    if (typeof body.enabled === 'boolean') wd.enabled = body.enabled;
    if (typeof body.intervalSec === 'number') wd.intervalSec = Math.max(60, Math.min(86400, Math.trunc(body.intervalSec)));
    if (typeof body.command === 'string' && body.command.trim()) {
      const check = validateVerificationCommand(ctx.store.getConfig(), body.command, {
        allowConfirmedNonAllowlist: Boolean(body.confirmed),
      });
      if (!check.ok) return c.json({ error: check.error }, 403);
      wd.command = body.command.trim();
    }
    ctx.store.upsertWatchdog(wd);
    ctx.watchdogs.syncAll();
    ctx.sse.broadcast('watchdog_updated', wd);
    return c.json(wd);
  });

  app.post('/api/watchdogs/:id/run', async (c) => {
    const res = await ctx.watchdogs.runOnce(c.req.param('id'), { confirmed: true });
    if (!res) return c.json({ error: 'Watchdog not found or already running' }, 404);
    return c.json(res);
  });

  app.delete('/api/watchdogs/:id', (c) => {
    const id = c.req.param('id');
    ctx.watchdogs.stop(id);
    const ok = ctx.store.deleteWatchdog(id);
    ctx.watchdogs.syncAll();
    return ok ? c.json({ deleted: id }) : c.json({ error: 'Watchdog not found' }, 404);
  });

  // Modular sub-routes: Config/Agents/Channels, Knowledge (Ledger/Pitfalls/Workspace/Ports) & Benchmarks
  registerOpsConfigAgentRoutes(app, ctx);
  registerOpsKnowledgeRoutes(app, ctx);
  registerOpsBenchmarkRoutes(app, ctx);

  return app;
}

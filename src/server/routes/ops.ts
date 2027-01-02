import fs from 'node:fs';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  DEBATE_PRESETS,
  GEMINI_EXEC_MODE_PROMPTS,
  PROMPT_TEMPLATES,
  SESSION_MODE_PRESETS,
} from '../../shared/constants.js';
import {
  FailoverConfigSchema,
  HexColorSchema,
  LedgerCategorySchema,
  PermissionTierSchema,
  type Channel,
  type LedgerEntry,
  type Watchdog,
} from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { inspectWorkspaceProjectHealth, listWorkspaceDirectory } from '../git/git-context.js';
import { sanitizeAgent, sanitizeConfig } from '../security/auth.js';
import { validateLocalImageRead } from '../security/path-guard.js';
import {
  getWorkspaceDirs,
  isSafeExecutableName,
  resolveSafeWorkingDir,
  validateVerificationCommand,
} from '../security/policy.js';
import { safeWebhookPost, validateOutboundUrl } from '../security/ssrf.js';
import type { StoredAgent } from '../storage/db.js';
import { buildEnhancedCollaborationMetrics } from '../telemetry/metrics-budget.js';
import { discoverRepoAgentBridgeConfig } from '../control-plane/workspace-profile.js';
import { defaultPortLeaseAllocator } from '../orchestrator/port-lease.js';
import { registerOpsBenchmarkRoutes } from './ops-benchmarks.js';
import { normalizeWorkspaceKey, nowIso, uid } from '../utils/ids.js';

const CreateWatchdogSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  workspaceDir: z.string().optional(),
  command: z.string().min(1).max(500),
  intervalSec: z.number().int().min(60).max(86400).optional(),
  enabled: z.boolean().optional(),
  confirmed: z.boolean().optional(),
});

const CreateLedgerSchema = z.object({
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(600),
  category: LedgerCategorySchema.optional(),
  tags: z.array(z.string()).max(8).optional(),
  workspaceDir: z.string().optional(),
  sessionId: z.string().nullable().optional(),
});

const CreateAgentSchema = z.object({
  name: z.string().min(1).max(60),
  handle: z.string().min(1).max(32).optional(),
  providerId: z.string().optional(),
  providerLabel: z.string().optional(),
  role: z.string().max(120).optional(),
  color: HexColorSchema.optional(),
  avatar: z.string().max(4).optional(),
  routingMode: z.enum(['manual', 'mentions_only', 'all_messages']).optional(),
  webhookUrl: z.string().optional(),
  authToken: z.string().optional(),
  sandboxAutoReply: z.boolean().optional(),
  capabilities: z.array(z.string()).optional(),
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
      const handoffCount = allMsgs.filter(
        (m) => m.senderId === ag.id && String((m.payload as any)?.protocol || '').includes('handoff')
      ).length;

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

  // Decision Ledger (search registered in ops-benchmarks.ts)
  app.get('/api/ledger', (c) => {
    const ws = c.req.query('workspaceDir') || undefined;
    return c.json({ ledger: ctx.store.listLedger(ws, 100) });
  });

  app.post('/api/ledger', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateLedgerSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    const ws = (parsed.data.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace || '').trim();
    const entry: LedgerEntry = {
      id: uid('ldg'),
      title: parsed.data.title.trim(),
      summary: parsed.data.summary.trim(),
      category: parsed.data.category ?? 'decision',
      tags: parsed.data.tags || [],
      workspaceDir: ws,
      workspaceKey: normalizeWorkspaceKey(ws),
      sourceSessionId: parsed.data.sessionId ?? null,
      active: true,
      createdAt: nowIso(),
    };
    ctx.store.insertLedgerEntry(entry);
    ctx.sse.broadcast('ledger_updated', ctx.store.listLedger(undefined, 100));
    return c.json(entry, 201);
  });

  app.delete('/api/ledger/:id', (c) => {
    const ok = ctx.store.deleteLedgerEntry(c.req.param('id'));
    if (!ok) return c.json({ error: 'Ledger entry not found' }, 404);
    ctx.sse.broadcast('ledger_updated', ctx.store.listLedger(undefined, 100));
    return c.json({ deleted: c.req.param('id') });
  });

  // v3.2 Repository-Level Pitfall Memory
  app.get('/api/pitfalls', (c) => {
    const workspaceDir = (c.req.query('workspaceDir') || '').trim();
    const q = (c.req.query('q') || '').trim();
    const limit = Number(c.req.query('limit') || 30);
    const items =
      workspaceDir && q
        ? ctx.store.searchPitfalls(workspaceDir, q, limit)
        : ctx.store.listPitfallEntries(workspaceDir || undefined, limit);
    return c.json({ pitfalls: items });
  });

  app.post('/api/pitfalls', async (c) => {
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || typeof raw.symptom !== 'string' || typeof raw.fixSummary !== 'string') {
      return c.json({ error: '请提供 symptom 与 fixSummary 字段' }, 400);
    }
    const ws = String(raw.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace || '').trim();
    if (!ws) return c.json({ error: '请提供 workspaceDir' }, 400);
    const entry = ctx.store.upsertPitfallEntry({
      workspaceDir: ws,
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
      errorSignature: typeof raw.errorSignature === 'string' && raw.errorSignature.trim() ? raw.errorSignature.trim() : uid('pit_sig'),
      command: typeof raw.command === 'string' ? raw.command : '',
      symptom: raw.symptom,
      fixSummary: raw.fixSummary,
      files: Array.isArray(raw.files) ? raw.files.map(String) : [],
    });
    return c.json(entry, 201);
  });

  app.delete('/api/pitfalls/:id', (c) => {
    const ok = ctx.store.deletePitfallEntry(c.req.param('id'));
    return ok ? c.json({ deleted: c.req.param('id') }) : c.json({ error: 'Pitfall entry not found' }, 404);
  });

  // Config & Webhook
  app.patch('/api/config', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, any> | null;
    if (!body || typeof body !== 'object') return c.json({ error: '无效配置体' }, 400);

    const cfg = ctx.store.getConfig();
    if (typeof body.relayPaused === 'boolean') cfg.relayPaused = body.relayPaused;
    if (typeof body.maxHops === 'number' && body.maxHops >= 1 && body.maxHops <= 20) cfg.maxHops = Math.trunc(body.maxHops);
    if (typeof body.geminiModel === 'string' && body.geminiModel.trim()) cfg.geminiModel = body.geminiModel.trim();
    if (body.geminiMode === 'task' || body.geminiMode === 'chat') cfg.geminiMode = body.geminiMode;

    if (body.writePolicy && typeof body.writePolicy === 'object') {
      const wp = body.writePolicy;
      const modeParsed = PermissionTierSchema.safeParse(wp.mode);
      if (modeParsed.success) cfg.writePolicy.mode = modeParsed.data;
      if (typeof wp.defaultWorkspace === 'string' && wp.defaultWorkspace.trim()) {
        cfg.writePolicy.defaultWorkspace = wp.defaultWorkspace.trim();
      }
      if (Array.isArray(wp.allowedDirs)) {
        const clean = wp.allowedDirs.map((d: unknown) => String(d || '').trim()).filter(Boolean);
        if (cfg.writePolicy.defaultWorkspace && !clean.some((d: string) => d.toLowerCase() === cfg.writePolicy.defaultWorkspace.toLowerCase())) {
          clean.unshift(cfg.writePolicy.defaultWorkspace);
        }
        cfg.writePolicy.allowedDirs = Array.from(new Set(clean));
      }
      if (typeof wp.protectSystemDirs === 'boolean') cfg.writePolicy.protectSystemDirs = wp.protectSystemDirs;
      if (Array.isArray(wp.verifyCommandAllowlist)) {
        cfg.writePolicy.verifyCommandAllowlist = wp.verifyCommandAllowlist.map((s: unknown) => String(s || '').trim()).filter(Boolean);
      }
    }

    // Provider configs: validate executable names strictly against shell metacharacters!
    const updateProviderCmd = (target: { command: string }, incoming: unknown) => {
      if (typeof incoming === 'string' && incoming.trim()) {
        if (!isSafeExecutableName(incoming.trim())) {
          throw new Error(`非法的命令行可执行文件名称: ${incoming}`);
        }
        target.command = incoming.trim();
      }
    };

    try {
      if (body.workbuddy && typeof body.workbuddy === 'object') {
        if (typeof body.workbuddy.enabled === 'boolean') cfg.workbuddy.enabled = body.workbuddy.enabled;
        updateProviderCmd(cfg.workbuddy, body.workbuddy.command);
        if (typeof body.workbuddy.model === 'string' && body.workbuddy.model.trim()) cfg.workbuddy.model = body.workbuddy.model.trim();
        if (['auto', 'low', 'medium', 'high', 'max'].includes(body.workbuddy.effort)) cfg.workbuddy.effort = body.workbuddy.effort;
        if (typeof body.workbuddy.fallbackModel === 'string') cfg.workbuddy.fallbackModel = body.workbuddy.fallbackModel.trim();
        if (typeof body.workbuddy.timeoutMs === 'number' && body.workbuddy.timeoutMs >= 10_000) cfg.workbuddy.timeoutMs = body.workbuddy.timeoutMs;
      }
      if (body.codex && typeof body.codex === 'object') {
        if (typeof body.codex.enabled === 'boolean') cfg.codex.enabled = body.codex.enabled;
        updateProviderCmd(cfg.codex, body.codex.command);
        if (body.codex.transport === 'mcp' || body.codex.transport === 'cli') cfg.codex.transport = body.codex.transport;
        if (typeof body.codex.model === 'string' && body.codex.model.trim()) cfg.codex.model = body.codex.model.trim();
        if (['auto', 'low', 'medium', 'high', 'xhigh'].includes(body.codex.effort)) cfg.codex.effort = body.codex.effort;
        if (typeof body.codex.timeoutMs === 'number' && body.codex.timeoutMs >= 10_000) cfg.codex.timeoutMs = body.codex.timeoutMs;
      }
      if (body.claudeCode && typeof body.claudeCode === 'object') {
        if (typeof body.claudeCode.enabled === 'boolean') cfg.claudeCode.enabled = body.claudeCode.enabled;
        updateProviderCmd(cfg.claudeCode, body.claudeCode.command);
        if (typeof body.claudeCode.model === 'string') cfg.claudeCode.model = body.claudeCode.model.trim();
      }
      if (body.geminiCli && typeof body.geminiCli === 'object') {
        if (typeof body.geminiCli.enabled === 'boolean') cfg.geminiCli.enabled = body.geminiCli.enabled;
        updateProviderCmd(cfg.geminiCli, body.geminiCli.command);
        if (typeof body.geminiCli.model === 'string') cfg.geminiCli.model = body.geminiCli.model.trim();
      }
      if (body.openaiCompat && typeof body.openaiCompat === 'object') {
        if (typeof body.openaiCompat.enabled === 'boolean') cfg.openaiCompat.enabled = body.openaiCompat.enabled;
        if (typeof body.openaiCompat.baseUrl === 'string' && body.openaiCompat.baseUrl.trim()) {
          const check = validateOutboundUrl(body.openaiCompat.baseUrl.trim(), { allowLoopback: true });
          if (!check.ok) throw new Error(check.error);
          cfg.openaiCompat.baseUrl = body.openaiCompat.baseUrl.trim();
        }
        if (typeof body.openaiCompat.model === 'string' && body.openaiCompat.model.trim()) cfg.openaiCompat.model = body.openaiCompat.model.trim();
        if (typeof body.openaiCompat.apiKeyEnv === 'string' && /^[A-Z0-9_]+$/.test(body.openaiCompat.apiKeyEnv.trim())) {
          cfg.openaiCompat.apiKeyEnv = body.openaiCompat.apiKeyEnv.trim();
        }
      }
      if (body.subscriptionSafe && typeof body.subscriptionSafe === 'object') {
        cfg.subscriptionSafe = { ...cfg.subscriptionSafe, ...body.subscriptionSafe };
      }
      if (body.failover && typeof body.failover === 'object') {
        const mergedChains: Record<string, string[]> = { ...cfg.failover.chains };
        if (body.failover.chains && typeof body.failover.chains === 'object') {
          for (const [k, v] of Object.entries(body.failover.chains as Record<string, unknown>)) {
            if (Array.isArray(v)) {
              mergedChains[k] = v.map((x) => String(x || '').trim()).filter(Boolean);
            }
          }
        }
        cfg.failover = FailoverConfigSchema.parse({
          ...cfg.failover,
          ...body.failover,
          chains: mergedChains,
        });
      }
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    const saved = ctx.store.saveConfig(cfg);
    const pub = sanitizeConfig(saved);
    ctx.sse.broadcast('config_updated', pub);
    return c.json({ ...pub, config: pub });
  });

  app.post('/api/config/webhook', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { webhookUrl?: string };
    const url = String(body.webhookUrl || '').trim();
    if (url) {
      const check = validateOutboundUrl(url, { allowLoopback: false });
      if (!check.ok) return c.json({ error: check.error }, 400);
    }
    const cfg = ctx.store.getConfig();
    cfg.notifyWebhookUrl = url;
    ctx.store.saveConfig(cfg);
    const pub = sanitizeConfig(cfg);
    ctx.sse.broadcast('config_updated', pub);
    return c.json({ ok: true, hasNotifyWebhook: pub.hasNotifyWebhook });
  });

  app.post('/api/config/webhook/test', async (c) => {
    const url = ctx.store.getConfig().notifyWebhookUrl;
    if (!url) return c.json({ ok: false, error: '未配置通知 Webhook' }, 400);
    const isFeishu = /feishu|larksuite/i.test(url);
    const payload = isFeishu
      ? { msg_type: 'text', content: { text: '[AgentBridge v3] Webhook 连通测试成功 ✅' } }
      : { event: 'webhook_test', text: 'AgentBridge v3 webhook connectivity test OK', timestamp: nowIso() };
    const res = await safeWebhookPost(url, payload);
    return c.json(res, res.ok ? 200 : 502);
  });

  // Channels & Agents
  app.post('/api/channels', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; topic?: string };
    const clean = String(body.name || '').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-');
    if (!clean) return c.json({ error: 'Channel name is required' }, 400);
    if (ctx.store.listChannels().some((ch) => ch.id === clean)) {
      return c.json({ error: 'Channel already exists' }, 409);
    }
    const ch: Channel = { id: clean, name: clean, topic: String(body.topic || '多 Agent 协作频道').trim(), createdAt: nowIso() };
    ctx.store.upsertChannel(ch);
    ctx.sse.broadcast('channel_created', ch);
    return c.json(ch, 201);
  });

  app.post('/api/agents', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateAgentSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    const b = parsed.data;
    const handle = (b.handle || b.name).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!handle) return c.json({ error: 'Invalid handle' }, 400);
    if (ctx.store.getAgent(handle)) return c.json({ error: `Agent @${handle} already exists` }, 409);

    if (b.webhookUrl && b.webhookUrl.trim()) {
      const check = validateOutboundUrl(b.webhookUrl.trim(), { allowLoopback: true });
      if (!check.ok) return c.json({ error: check.error }, 400);
    }

    const palette = ['#f472b6', '#a78bfa', '#2dd4bf', '#fb923c', '#60a5fa', '#c084fc'];
    const agent: StoredAgent = {
      id: handle,
      name: b.name.trim(),
      handle,
      providerId: b.providerId || 'mcp',
      providerLabel: b.providerLabel || b.providerId || 'MCP Client',
      role: b.role?.trim() || 'Specialist Agent',
      color: b.color || palette[ctx.store.listAgents().length % palette.length]!,
      avatar: (b.avatar || handle.slice(0, 2)).toUpperCase(),
      status: b.providerId || b.webhookUrl ? 'online' : 'offline',
      routingMode: b.routingMode || 'mentions_only',
      webhookUrl: b.webhookUrl?.trim() || '',
      authToken: b.authToken?.trim() || '',
      hasAuthToken: Boolean(b.authToken?.trim()),
      sandboxAutoReply: Boolean(b.sandboxAutoReply),
      lastAckAt: null,
      lastAction: 'registered',
      capabilities: b.capabilities || ['general'],
      lastSeen: nowIso(),
    };
    ctx.store.upsertAgent(agent);
    const safe = sanitizeAgent(agent);
    ctx.sse.broadcast('agent_created', safe);
    return c.json(safe, 201);
  });

  app.patch('/api/agents/:id', async (c) => {
    const ag = ctx.store.getAgent(c.req.param('id'));
    if (!ag) return c.json({ error: 'Agent not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;

    if (typeof body.webhookUrl === 'string') {
      const u = body.webhookUrl.trim();
      if (u) {
        const check = validateOutboundUrl(u, { allowLoopback: true });
        if (!check.ok) return c.json({ error: check.error }, 400);
      }
      ag.webhookUrl = u;
    }
    // Only overwrite authToken when caller provides a non-empty replacement or explicit clearAuthToken: true
    if (body.clearAuthToken === true) ag.authToken = '';
    else if (typeof body.authToken === 'string' && body.authToken.trim()) ag.authToken = body.authToken.trim();

    if (['manual', 'mentions_only', 'all_messages'].includes(body.routingMode)) ag.routingMode = body.routingMode;
    if (typeof body.sandboxAutoReply === 'boolean') ag.sandboxAutoReply = body.sandboxAutoReply;
    if (typeof body.role === 'string') ag.role = body.role.trim().slice(0, 120);
    if (typeof body.providerId === 'string' && body.providerId.trim()) ag.providerId = body.providerId.trim();
    if (typeof body.providerLabel === 'string' && body.providerLabel.trim()) ag.providerLabel = body.providerLabel.trim();
    if (typeof body.color === 'string') {
      const col = HexColorSchema.safeParse(body.color);
      if (col.success) ag.color = col.data;
    }
    ag.lastSeen = nowIso();
    ctx.store.upsertAgent(ag);
    const safe = sanitizeAgent(ag);
    ctx.sse.broadcast('agent_updated', safe);
    return c.json(safe);
  });

  // Safe local image preview & workspace inspection / file picker
  app.get('/api/local-image', (c) => {
    const rawPath = c.req.query('path') || '';
    const allowed = getWorkspaceDirs(ctx.store.getConfig());
    const check = validateLocalImageRead(rawPath, allowed);
    if (!check.ok) return c.json({ error: check.error }, check.status as 400 | 403 | 404 | 413);
    try {
      const buf = fs.readFileSync(check.canonicalPath);
      return new Response(buf, {
        status: 200,
        headers: {
          'Content-Type': check.mime,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/api/workspace/inspect', (c) => {
    const rawDir = (c.req.query('dir') || '').trim();
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), rawDir || null);
      return c.json(inspectWorkspaceProjectHealth(safeDir));
    } catch (err) {
      return c.json({ ok: false, exists: false, hasProjectMarker: false, markers: [], dir: rawDir, error: err instanceof Error ? err.message : String(err) }, 403);
    }
  });

  app.get('/api/workspace/files', (c) => {
    const rawDir = (c.req.query('dir') || '').trim();
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), rawDir || null);
      if (!fs.existsSync(safeDir) || !fs.statSync(safeDir).isDirectory()) {
        return c.json({ error: '目录不存在' }, 404);
      }
      return c.json({ dir: safeDir, entries: listWorkspaceDirectory(safeDir) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }
  });

  // v3.3: Cross-repo sanitized Pitfall bundle export / import
  app.get('/api/pitfalls/export', (c) => {
    const workspaceDir = (c.req.query('workspaceDir') || '').trim() || undefined;
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 100)));
    const raw = ctx.store.listPitfallEntries(workspaceDir, limit);
    const sanitizePathText = (text: string, wsDir?: string): string => {
      let out = text;
      if (wsDir) {
        out = out.split(wsDir).join('<WORKSPACE>');
      }
      return out
        .replace(/[A-Za-z]:\\[^\s'"]+/g, '<PATH>')
        .replace(/\/(?:Users|home|tmp|var|private|opt|root|mnt|srv|workspace)\/[^\s'"]+/g, '<PATH>');
    };
    const items = raw.map((p) => ({
      errorSignature: p.errorSignature,
      command: p.command,
      symptom: sanitizePathText(p.symptom, workspaceDir),
      fixSummary: sanitizePathText(p.fixSummary, workspaceDir),
      files: p.files.map((f) => f.replace(/\\/g, '/').split('/').slice(-3).join('/')),
      hitCount: p.hitCount,
    }));
    return c.json({
      schemaVersion: 'agentbridge-pitfalls-v1',
      exportedAt: nowIso(),
      count: items.length,
      items,
    });
  });

  app.post('/api/pitfalls/import', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      targetWorkspaceDir?: string;
      items?: Array<{
        errorSignature?: string;
        command?: string;
        symptom?: string;
        fixSummary?: string;
        files?: string[];
      }>;
    } | null;
    if (!body || !body.targetWorkspaceDir?.trim() || !Array.isArray(body.items)) {
      return c.json({ error: '请提供 targetWorkspaceDir 与 items 数组' }, 400);
    }
    const targetDir = body.targetWorkspaceDir.trim();
    let imported = 0;
    for (const item of body.items.slice(0, 100)) {
      const sig = String(item.errorSignature || '').trim();
      const fix = String(item.fixSummary || '').trim();
      if (!sig || !fix) continue;
      ctx.store.upsertPitfallEntry({
        workspaceDir: targetDir,
        sessionId: null,
        errorSignature: sig.slice(0, 200),
        command: String(item.command || 'imported').slice(0, 200),
        symptom: String(item.symptom || sig).slice(0, 600),
        fixSummary: fix.slice(0, 800),
        files: Array.isArray(item.files) ? item.files.map(String).slice(0, 12) : [],
      });
      imported++;
    }
    return c.json({ ok: true, imported, targetRepoKey: normalizeWorkspaceKey(targetDir) }, 201);
  });

  // v3.3: Session-level Port Lease Allocator (prevents concurrent Worktree dev-server port collisions)
  app.get('/api/ops/port-leases', (c) => {
    const sessionId = (c.req.query('sessionId') || '').trim() || undefined;
    return c.json({ leases: defaultPortLeaseAllocator.list(sessionId) });
  });

  app.post('/api/sessions/:id/ports/lease', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { label?: string; preferredPort?: number };
    try {
      const lease = await defaultPortLeaseAllocator.acquire(sess.id, body.label || 'dev-server', body.preferredPort);
      return c.json(lease, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  app.delete('/api/sessions/:id/ports', (c) => {
    const sessionId = c.req.param('id');
    const released = defaultPortLeaseAllocator.releaseSession(sessionId);
    return c.json({ ok: true, released });
  });

  // v3.5–v3.8: Provider Pareto Benchmarks, Auto-Router & FinOps Cost Attribution
  registerOpsBenchmarkRoutes(app, ctx);

  // v3.5: Workspace `.agentbridge.json` Auto-Discovery
  app.get('/api/workspaces/discover', (c) => {
    const rawDir = (c.req.query('repoDir') || '').trim();
    if (!rawDir) return c.json({ error: '请提供 repoDir 参数' }, 400);
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), rawDir);
      const profile = discoverRepoAgentBridgeConfig(safeDir);
      return c.json(profile);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // v3.5: Multi-Repo Sanitized Pitfall Auto-Sync
  app.post('/api/pitfalls/sync-all', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      sourceWorkspaceDir?: string;
      targetWorkspaceDirs?: string[];
      minHitCount?: number;
    };
    const minHitCount = Math.max(1, Number(body.minHitCount || 1));
    const sourceDir = (body.sourceWorkspaceDir || '').trim() || undefined;
    const rawPitfalls = ctx.store.listPitfallEntries(sourceDir, 200).filter((p) => (p.hitCount || 1) >= minHitCount);

    const registeredDirs = ctx.controlPlane.listWorkspaces().map((w) => w.repoDir);
    const targets = Array.from(
      new Set(
        (Array.isArray(body.targetWorkspaceDirs) && body.targetWorkspaceDirs.length > 0
          ? body.targetWorkspaceDirs
          : registeredDirs
        )
          .map((d) => String(d || '').trim())
          .filter((d) => d && (!sourceDir || normalizeWorkspaceKey(d) !== normalizeWorkspaceKey(sourceDir)))
      )
    );

    const sanitizeText = (text: string): string => {
      let out = text;
      if (sourceDir) out = out.split(sourceDir).join('<WORKSPACE>');
      return out
        .replace(/[A-Za-z]:\\[^\s'"]+/g, '<PATH>')
        .replace(/\/(?:Users|home|tmp|var|private|opt|root|mnt|srv|workspace)\/[^\s'"]+/g, '<PATH>');
    };

    let totalImported = 0;
    for (const targetDir of targets) {
      for (const p of rawPitfalls) {
        ctx.store.upsertPitfallEntry({
          workspaceDir: targetDir,
          sessionId: null,
          errorSignature: p.errorSignature,
          command: p.command,
          symptom: sanitizeText(p.symptom),
          fixSummary: sanitizeText(p.fixSummary),
          files: p.files.map((f) => f.replace(/\\/g, '/').split('/').slice(-3).join('/')),
        });
        totalImported++;
      }
    }

    return c.json({
      ok: true,
      sourcePitfalls: rawPitfalls.length,
      syncedWorkspaces: targets.length,
      totalImported,
    });
  });

  return app;
}

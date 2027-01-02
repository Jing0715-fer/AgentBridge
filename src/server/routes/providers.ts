import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import {
  resolveCodexSandboxCeiling,
  resolveSafeWorkingDir,
  resolveWorkBuddyPermissionCeiling,
} from '../security/policy.js';
import { nowIso, uid } from '../utils/ids.js';

const RunTaskSchema = z.object({
  prompt: z.string().min(1, 'prompt 不能为空').max(200_000),
  cwd: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  fallbackModel: z.string().optional(),
  transport: z.enum(['mcp', 'cli']).optional(),
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
  skipPermissions: z.boolean().optional(),
  json: z.boolean().optional(),
  conversationId: z.string().nullable().optional(),
  timeoutMs: z.number().int().min(10_000).max(1_800_000).optional(),
  sessionId: z.string().nullable().optional(),
  requestedBy: z.string().optional(),
});

export function createProviderRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/providers', async (c) => {
    const cfg = ctx.store.getConfig();
    const list = await Promise.all(
      ctx.providers.list().map(async (p) => ({
        id: p.id,
        displayName: p.displayName,
        capabilities: p.capabilities,
        models: await p.listModels(cfg, cfg.writePolicy.defaultWorkspace).catch(() => []),
        circuit: ctx.resilience.getStatus(p.id),
      }))
    );
    return c.json({ providers: list, failover: cfg.failover });
  });

  app.post('/api/providers/:id/reset-circuit', (c) => {
    const providerId = c.req.param('id');
    const status = ctx.resilience.resetCircuit(providerId);
    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: null,
      messageId: null,
      senderId: 'circuit-breaker',
      targetId: providerId,
      summary: `已人工重置 Provider ${providerId} 熔断器状态 → CLOSED`,
    });
    ctx.sse.broadcast('trace', tr);
    return c.json({ ok: true, circuit: status });
  });

  app.get('/api/providers/:id/health', async (c) => {
    const p = ctx.providers.get(c.req.param('id'));
    if (!p) return c.json({ error: 'Provider not found' }, 404);
    const health = await p.checkHealth(ctx.store.getConfig());
    return c.json(health);
  });

  app.get('/api/providers/:id/models', async (c) => {
    const p = ctx.providers.get(c.req.param('id'));
    if (!p) return c.json({ error: 'Provider not found' }, 404);
    const cfg = ctx.store.getConfig();
    const models = await p.listModels(cfg, c.req.query('workspaceDir') || cfg.writePolicy.defaultWorkspace);
    return c.json({ providerId: p.id, models });
  });

  // Generic provider runner (backs claude-code, gemini-cli, openai-compat, codex, workbuddy)
  app.post('/api/providers/:id/run', async (c) => {
    const providerId = c.req.param('id');
    const provider = ctx.providers.get(providerId);
    if (!provider) return c.json({ error: 'Provider not found' }, 404);

    const raw = await c.req.json().catch(() => null);
    const parsed = RunTaskSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);

    const body = parsed.data;
    const cfg = ctx.store.getConfig();
    const sess = body.sessionId ? ctx.store.getSession(body.sessionId) : null;

    let effectiveCwd: string;
    try {
      effectiveCwd = resolveSafeWorkingDir(cfg, body.cwd, sess?.workspaceDir);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 403);
    }

    const turnId = uid('turn');
    const ctrl = ctx.activeTurns.register({
      turnId,
      sessionId: sess?.id ?? null,
      agentId: providerId,
      providerId,
      roundNumber: null,
      statusText: `Direct run: ${provider.displayName}`,
    });
    ctx.sse.broadcast('turn_started', ctx.activeTurns.list().find((t) => t.turnId === turnId));

    try {
      const result = await provider.runTurn({
        prompt: body.prompt,
        cwd: effectiveCwd,
        config: cfg,
        permissionTier: cfg.writePolicy.mode,
        model: body.model,
        effort: body.effort,
        fallbackModel: body.fallbackModel,
        transport: body.transport,
        sandboxOverride: body.sandbox,
        skipPermissionsOverride: body.skipPermissions,
        jsonOutput: body.json,
        conversationId: body.conversationId ?? null,
        timeoutMs: body.timeoutMs,
        signal: ctrl.signal,
        onStream: (ev) => {
          ctx.sse.broadcast('turn_stream_delta', {
            turnId,
            sessionId: sess?.id ?? null,
            agentId: providerId,
            providerId,
            chunk: ev.text,
            stream: ev.stream || 'delta',
            at: nowIso(),
          });
        },
      });

      ctx.store.addTelemetry({
        sessionId: sess?.id ?? null,
        agentId: providerId,
        providerId,
        ok: result.ok,
        durationMs: result.durationMs,
        contextMode: 'direct',
        contextChars: body.prompt.length,
        estimatedFullChars: body.prompt.length,
        inputTokens: result.inputTokens ?? null,
        outputTokens: result.outputTokens ?? null,
        errorCode: result.ok ? null : `exit_${result.exitCode}`,
      });

      if (sess && result.ok && result.text) {
        const senderId =
          providerId === 'claude-code' ? 'claude' : providerId === 'gemini-web' ? 'gemini' : providerId;
        ctx.orchestrator.createAndRouteMessage({
          channelId: sess.channelId,
          sessionId: sess.id,
          senderId,
          content: result.text,
          sourceTransport: result.transport,
          payload: { protocol: `${result.transport}/v3`, cwd: result.cwd, durationMs: result.durationMs },
          bypassRateLimit: true,
        });
      }

      return c.json(result, result.ok ? 200 : 500);
    } finally {
      ctx.activeTurns.unregister(turnId);
      ctx.sse.broadcast('turn_completed', { turnId, sessionId: sess?.id ?? null, agentId: providerId });
    }
  });

  // ==================== BACKWARD-COMPATIBLE NAMED ENDPOINTS ====================

  app.get('/api/gemini-web/status', async (c) => {
    const health = await ctx.geminiWeb.checkHealth(ctx.store.getConfig());
    return c.json({
      enabled: ctx.geminiWeb.enabled,
      autoStartEnabled: ctx.geminiWeb.autoStartEnabled,
      autoStartState: ctx.geminiWeb.autoStartState,
      url: ctx.geminiWeb.url,
      switchAccountUrl: `${ctx.geminiWeb.url}/api/auth/switch-account`,
      online: health.online,
      data: health.meta?.remote ?? null,
      error: health.error,
    });
  });

  app.post('/api/gemini-web/start', async (c) => {
    const res = await ctx.geminiWeb.ensureRunning(20_000);
    return c.json({ ...res, autoStartState: ctx.geminiWeb.autoStartState }, res.ok ? 200 : 500);
  });

  app.post('/api/gemini-web/reset-room', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { sessionId?: string };
    if (body.sessionId) {
      const sess = ctx.store.getSession(body.sessionId);
      if (sess) {
        delete sess.providerThreads.gemini;
        sess.geminiConversationUrl = null;
        sess.geminiPromptInjectedAt = null;
        sess.updatedAt = nowIso();
        ctx.store.upsertSession(sess);
        ctx.sse.broadcast('session_updated', sess);
      }
    } else {
      for (const sess of ctx.store.listSessions()) {
        delete sess.providerThreads.gemini;
        sess.geminiConversationUrl = null;
        sess.geminiPromptInjectedAt = null;
        sess.updatedAt = nowIso();
        ctx.store.upsertSession(sess);
        ctx.sse.broadcast('session_updated', sess);
      }
    }
    return c.json({ ok: true });
  });

  app.post('/api/gemini-web/control', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      sessionId?: string;
      model?: string;
      mode?: 'task' | 'chat';
    };
    const cfg = ctx.store.getConfig();
    if (body.model && body.model.trim()) cfg.geminiModel = body.model.trim();
    if (body.mode === 'task' || body.mode === 'chat') cfg.geminiMode = body.mode;
    ctx.store.saveConfig(cfg);

    let roomId: string | null = null;
    if (body.sessionId) {
      const sess = ctx.store.getSession(body.sessionId);
      if (sess) {
        if (body.model && body.model.trim()) sess.geminiModel = body.model.trim();
        if (body.mode === 'task' || body.mode === 'chat') sess.geminiMode = body.mode;
        sess.updatedAt = nowIso();
        ctx.store.upsertSession(sess);
        ctx.sse.broadcast('session_updated', sess);
        roomId = sess.providerThreads.gemini ?? null;
      }
    }

    const remoteResult = roomId ? await ctx.geminiWeb.controlRoom(roomId, body.model, body.mode) : null;
    return c.json({
      ok: true,
      geminiModel: body.model || cfg.geminiModel,
      geminiMode: body.mode || cfg.geminiMode,
      roomId,
      remoteResult,
    });
  });

  app.get('/api/workbuddy/status', async (c) => {
    const cfg = ctx.store.getConfig();
    const p = ctx.providers.get('workbuddy')!;
    const [health, models] = await Promise.all([
      p.checkHealth(cfg),
      p.listModels(cfg, cfg.writePolicy.defaultWorkspace),
    ]);
    const policy = resolveWorkBuddyPermissionCeiling(cfg);
    return c.json({
      ...cfg.workbuddy,
      ...health,
      models,
      permissionMode: cfg.writePolicy.mode,
      defaultWorkspace: cfg.writePolicy.defaultWorkspace,
      skipPermissions: policy.skipPermissions,
    });
  });

  app.post('/api/workbuddy/run', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = RunTaskSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);

    const body = parsed.data;
    const cfg = ctx.store.getConfig();
    const sess = body.sessionId ? ctx.store.getSession(body.sessionId) : null;

    let effectiveCwd: string;
    try {
      effectiveCwd = resolveSafeWorkingDir(cfg, body.cwd, sess?.workspaceDir);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 403);
    }

    const p = ctx.providers.get('workbuddy')!;
    const res = await p.runTurn({
      prompt: body.prompt,
      cwd: effectiveCwd,
      config: cfg,
      permissionTier: cfg.writePolicy.mode,
      model: body.model,
      effort: body.effort,
      fallbackModel: body.fallbackModel,
      jsonOutput: body.json,
      skipPermissionsOverride: body.skipPermissions,
      timeoutMs: body.timeoutMs,
    });

    if (sess && res.ok && res.text) {
      ctx.orchestrator.createAndRouteMessage({
        channelId: sess.channelId,
        sessionId: sess.id,
        senderId: 'workbuddy',
        content: res.text,
        sourceTransport: 'workbuddy-mcp',
        payload: { protocol: 'workbuddy-mcp/v3', cwd: res.cwd, durationMs: res.durationMs },
        bypassRateLimit: true,
      });
    }
    return c.json(res, res.ok ? 200 : 500);
  });

  // Pure read (no silent DB mutation on GET!)
  app.get('/api/codex/status', async (c) => {
    const cfg = ctx.store.getConfig();
    const p = ctx.providers.get('codex')!;
    const [health, models] = await Promise.all([
      p.checkHealth(cfg),
      p.listModels(cfg, cfg.writePolicy.defaultWorkspace),
    ]);
    const policy = resolveCodexSandboxCeiling(cfg);
    return c.json({
      ...cfg.codex,
      ...health,
      models,
      permissionMode: cfg.writePolicy.mode,
      defaultWorkspace: cfg.writePolicy.defaultWorkspace,
      sandbox: policy.sandbox,
    });
  });

  app.post('/api/codex/run', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = RunTaskSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);

    const body = parsed.data;
    const cfg = ctx.store.getConfig();
    const sess = body.sessionId ? ctx.store.getSession(body.sessionId) : null;

    let effectiveCwd: string;
    try {
      effectiveCwd = resolveSafeWorkingDir(cfg, body.cwd, sess?.workspaceDir);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 403);
    }

    const p = ctx.providers.get('codex')!;
    const res = await p.runTurn({
      prompt: body.prompt,
      cwd: effectiveCwd,
      config: cfg,
      permissionTier: cfg.writePolicy.mode,
      model: body.model,
      effort: body.effort,
      transport: body.transport,
      sandboxOverride: body.sandbox,
      conversationId: body.conversationId ?? null,
      timeoutMs: body.timeoutMs,
    });

    if (sess && res.ok && res.text) {
      ctx.orchestrator.createAndRouteMessage({
        channelId: sess.channelId,
        sessionId: sess.id,
        senderId: 'codex',
        content: res.text,
        sourceTransport: res.transport,
        payload: { protocol: `${res.transport}/v3`, cwd: res.cwd, durationMs: res.durationMs },
        bypassRateLimit: true,
      });
    }
    return c.json(res, res.ok ? 200 : 500);
  });

  return app;
}

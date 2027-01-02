import type { Hono } from 'hono';
import { z } from 'zod';
import {
  FailoverConfigSchema,
  HexColorSchema,
  PermissionTierSchema,
  type Channel,
} from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { sanitizeAgent, sanitizeConfig } from '../security/auth.js';
import { isSafeExecutableName } from '../security/policy.js';
import { safeWebhookPost, validateOutboundUrl } from '../security/ssrf.js';
import type { StoredAgent } from '../storage/db.js';
import { nowIso } from '../utils/ids.js';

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

interface ConfigPatchBody {
  relayPaused?: boolean;
  maxHops?: number;
  geminiModel?: string;
  geminiMode?: 'task' | 'chat';
  writePolicy?: {
    mode?: unknown;
    defaultWorkspace?: string;
    allowedDirs?: unknown[];
    protectSystemDirs?: boolean;
    verifyCommandAllowlist?: unknown[];
  };
  workbuddy?: {
    enabled?: boolean;
    command?: string;
    model?: string;
    effort?: 'auto' | 'low' | 'medium' | 'high' | 'max';
    fallbackModel?: string;
    timeoutMs?: number;
  };
  codex?: {
    enabled?: boolean;
    command?: string;
    transport?: 'mcp' | 'cli';
    model?: string;
    effort?: 'auto' | 'low' | 'medium' | 'high' | 'xhigh';
    timeoutMs?: number;
  };
  claudeCode?: { enabled?: boolean; command?: string; model?: string };
  geminiCli?: { enabled?: boolean; command?: string; model?: string };
  openaiCompat?: { enabled?: boolean; baseUrl?: string; model?: string; apiKeyEnv?: string };
  subscriptionSafe?: Record<string, unknown>;
  failover?: Record<string, unknown> & { chains?: Record<string, unknown> };
}

export function registerOpsConfigAgentRoutes(app: Hono, ctx: AppContext): void {
  app.patch('/api/config', async (c) => {
    const body = (await c.req.json().catch(() => null)) as ConfigPatchBody | null;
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
        const clean = wp.allowedDirs.map((d) => String(d || '').trim()).filter(Boolean);
        if (
          cfg.writePolicy.defaultWorkspace &&
          !clean.some((d) => d.toLowerCase() === cfg.writePolicy.defaultWorkspace.toLowerCase())
        ) {
          clean.unshift(cfg.writePolicy.defaultWorkspace);
        }
        cfg.writePolicy.allowedDirs = Array.from(new Set(clean));
      }
      if (typeof wp.protectSystemDirs === 'boolean') cfg.writePolicy.protectSystemDirs = wp.protectSystemDirs;
      if (Array.isArray(wp.verifyCommandAllowlist)) {
        cfg.writePolicy.verifyCommandAllowlist = wp.verifyCommandAllowlist.map((s) => String(s || '').trim()).filter(Boolean);
      }
    }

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
        if (body.workbuddy.effort && ['auto', 'low', 'medium', 'high', 'max'].includes(body.workbuddy.effort)) {
          cfg.workbuddy.effort = body.workbuddy.effort;
        }
        if (typeof body.workbuddy.fallbackModel === 'string') cfg.workbuddy.fallbackModel = body.workbuddy.fallbackModel.trim();
        if (typeof body.workbuddy.timeoutMs === 'number' && body.workbuddy.timeoutMs >= 10_000) {
          cfg.workbuddy.timeoutMs = body.workbuddy.timeoutMs;
        }
      }
      if (body.codex && typeof body.codex === 'object') {
        if (typeof body.codex.enabled === 'boolean') cfg.codex.enabled = body.codex.enabled;
        updateProviderCmd(cfg.codex, body.codex.command);
        if (body.codex.transport === 'mcp' || body.codex.transport === 'cli') cfg.codex.transport = body.codex.transport;
        if (typeof body.codex.model === 'string' && body.codex.model.trim()) cfg.codex.model = body.codex.model.trim();
        if (body.codex.effort && ['auto', 'low', 'medium', 'high', 'xhigh'].includes(body.codex.effort)) {
          cfg.codex.effort = body.codex.effort;
        }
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
        if (typeof body.openaiCompat.model === 'string' && body.openaiCompat.model.trim()) {
          cfg.openaiCompat.model = body.openaiCompat.model.trim();
        }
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
          for (const [k, v] of Object.entries(body.failover.chains)) {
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
      ? { msg_type: 'text', content: { text: '[AgentBridge v4.9] Webhook 连通测试成功 ✅' } }
      : { event: 'webhook_test', text: 'AgentBridge v4.9 webhook connectivity test OK', timestamp: nowIso() };
    const res = await safeWebhookPost(url, payload);
    return c.json(res, res.ok ? 200 : 502);
  });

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
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

    if (typeof body.webhookUrl === 'string') {
      const u = body.webhookUrl.trim();
      if (u) {
        const check = validateOutboundUrl(u, { allowLoopback: true });
        if (!check.ok) return c.json({ error: check.error }, 400);
      }
      ag.webhookUrl = u;
    }
    if (body.clearAuthToken === true) ag.authToken = '';
    else if (typeof body.authToken === 'string' && body.authToken.trim()) ag.authToken = body.authToken.trim();

    if (body.routingMode === 'manual' || body.routingMode === 'mentions_only' || body.routingMode === 'all_messages') {
      ag.routingMode = body.routingMode;
    }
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
}

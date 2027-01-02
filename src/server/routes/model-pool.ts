import { Hono } from 'hono';
import { z } from 'zod';
import { HexColorSchema } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import {
  POOL_AUTO_PREFIX,
  toPoolProviderId,
} from '../providers/pool-router.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import {
  VALID_CAPABILITY_TAGS,
  VALID_MODEL_PROTOCOLS,
  VALID_ROUTING_STRATEGIES,
  type ModelCapabilityTag,
  type ModelEndpoint,
  type ModelProtocol,
} from '../storage/db-model-pool.js';
import { nowIso, uid } from '../utils/ids.js';

const BUILTIN_AGENT_IDS = new Set(['you', 'gemini', 'codex', 'workbuddy', 'claude']);

const CapabilityEnum = z.enum(VALID_CAPABILITY_TAGS as [ModelCapabilityTag, ...ModelCapabilityTag[]]);
const StrategyEnum = z.enum(VALID_ROUTING_STRATEGIES as [
  'cost_first',
  'latency_first',
  'balanced',
  'quality_first',
]);

const ProtocolEnum = z.enum(VALID_MODEL_PROTOCOLS as [ModelProtocol, ...ModelProtocol[]]);

const CreateEndpointSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{1,39}$/, '端点 ID 需为 2-40 位小写字母/数字/连字符')
    .optional(),
  name: z.string().min(1, '端点名称不能为空').max(80),
  enabled: z.boolean().default(true),
  protocol: ProtocolEnum.default('openai_compat'),
  baseUrl: z.string().min(1, 'baseUrl 不能为空').max(500),
  apiKeyEnv: z
    .string()
    .max(80)
    .regex(/^$|^[A-Z_][A-Z0-9_]*$/, 'apiKeyEnv 必须是环境变量名（如 DEEPSEEK_API_KEY），禁止直接填密钥明文')
    .default(''),
  defaultModel: z.string().min(1, '默认模型名不能为空').max(120),
  models: z.array(z.string().min(1).max(120)).max(200).default([]),
  capabilities: z.array(CapabilityEnum).default(['coding']),
  costInputPer1m: z.number().min(0).max(500).default(0),
  costOutputPer1m: z.number().min(0).max(500).default(0),
  priority: z.number().int().min(1).max(1000).default(100),
  timeoutMs: z.number().int().min(5_000).max(600_000).default(180_000),
  supportsVision: z.boolean().default(false),
  supportsTools: z.boolean().default(true),
  enableBuiltinTools: z.boolean().default(true),
});

const PatchEndpointSchema = CreateEndpointSchema.partial().omit({ id: true });

const RoutingPolicySchema = z.object({
  name: z.string().min(1).max(80).optional(),
  strategy: StrategyEnum.optional(),
  capabilityRules: z.record(z.string(), z.array(z.string())).optional(),
  fallbackOrder: z.array(z.string()).optional(),
});

const ResolveSchema = z.object({
  requiredCapabilities: z.array(CapabilityEnum).optional(),
  preferredStrategy: StrategyEnum.optional(),
  excludeProviderIds: z.array(z.string()).optional(),
});

const CustomAgentSchema = z.object({
  handle: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9_-]{1,23}$/, 'handle 需为 2-24 位小写字母/数字/下划线/连字符'),
  name: z.string().min(1, '名称不能为空').max(60),
  role: z.string().max(400).default('自定义模型池智能体'),
  color: HexColorSchema.optional(),
  providerId: z.string().min(1, '请绑定模型池端点或自动路由'),
  routingMode: z.enum(['mentions_only', 'all_messages']).default('mentions_only'),
});

const PatchCustomAgentSchema = CustomAgentSchema.partial().omit({ handle: true });

function serializeEndpoint(ctx: AppContext, ep: ModelEndpoint) {
  const providerId = toPoolProviderId(ep.id);
  return {
    ...ep,
    providerId,
    hasApiKey: ep.apiKeyEnv ? Boolean(process.env[ep.apiKeyEnv]) : false,
    circuit: ctx.resilience.getStatus(providerId),
  };
}

export function createModelPoolRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/model-pool/endpoints', (c) => {
    const endpoints = ctx.store.modelPool.listEndpoints().map((ep) => serializeEndpoint(ctx, ep));
    const routing = ctx.store.modelPool.getRoutingPolicy('default');
    const customAgents = ctx.store
      .listAgents()
      .filter((a) => !BUILTIN_AGENT_IDS.has(a.id))
      .map((a) => ({ ...a, authToken: undefined }));
    return c.json({ endpoints, routing, customAgents });
  });

  app.post('/api/model-pool/endpoints', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateEndpointSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '端点参数无效' }, 400);

    const data = parsed.data;
    const urlCheck = validateOutboundUrl(data.baseUrl, { allowLoopback: true });
    if (!urlCheck.ok) return c.json({ error: urlCheck.error }, 400);

    const ts = nowIso();
    const id = data.id || uid('ep');
    if (ctx.store.modelPool.getEndpoint(id)) {
      return c.json({ error: `端点 ID 已存在: ${id}` }, 409);
    }

    const saved = ctx.store.modelPool.upsertEndpoint({
      id,
      name: data.name.trim(),
      enabled: data.enabled,
      protocol: data.protocol,
      baseUrl: data.baseUrl.trim().replace(/\/+$/, ''),
      apiKeyEnv: data.apiKeyEnv.trim(),
      defaultModel: data.defaultModel.trim(),
      models: data.models.length > 0 ? data.models : [data.defaultModel.trim()],
      capabilities: data.supportsVision
        ? Array.from(new Set([...data.capabilities, 'vision']))
        : data.capabilities,
      costInputPer1m: data.costInputPer1m,
      costOutputPer1m: data.costOutputPer1m,
      priority: data.priority,
      timeoutMs: data.timeoutMs,
      supportsVision: data.supportsVision || data.capabilities.includes('vision'),
      supportsTools: data.supportsTools,
      enableBuiltinTools: data.enableBuiltinTools,
      lastLatencyMs: null,
      lastHealthOk: null,
      lastCheckedAt: null,
      createdAt: ts,
      updatedAt: ts,
    });
    ctx.modelPool.syncRegistry();
    ctx.sse.broadcast('model_pool_updated', { action: 'created', endpointId: saved.id });
    return c.json(serializeEndpoint(ctx, saved), 201);
  });

  app.patch('/api/model-pool/endpoints/:id', async (c) => {
    const id = c.req.param('id');
    const existing = ctx.store.modelPool.getEndpoint(id);
    if (!existing) return c.json({ error: '模型池端点不存在' }, 404);

    const raw = await c.req.json().catch(() => null);
    const parsed = PatchEndpointSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '更新参数无效' }, 400);

    const d = parsed.data;
    const nextUrl = d.baseUrl ? d.baseUrl.trim().replace(/\/+$/, '') : existing.baseUrl;
    const urlCheck = validateOutboundUrl(nextUrl, { allowLoopback: true });
    if (!urlCheck.ok) return c.json({ error: urlCheck.error }, 400);

    const nextCaps = d.capabilities ?? existing.capabilities;
    const nextVision =
      d.supportsVision !== undefined ? d.supportsVision : nextCaps.includes('vision') || existing.supportsVision;
    const mergedCaps = nextVision ? Array.from(new Set([...nextCaps, 'vision' as const])) : nextCaps;

    const updated = ctx.store.modelPool.upsertEndpoint({
      ...existing,
      name: d.name?.trim() ?? existing.name,
      enabled: d.enabled ?? existing.enabled,
      protocol: d.protocol ?? existing.protocol,
      baseUrl: nextUrl,
      apiKeyEnv: d.apiKeyEnv !== undefined ? d.apiKeyEnv.trim() : existing.apiKeyEnv,
      defaultModel: d.defaultModel?.trim() ?? existing.defaultModel,
      models: d.models ?? existing.models,
      capabilities: mergedCaps,
      costInputPer1m: d.costInputPer1m ?? existing.costInputPer1m,
      costOutputPer1m: d.costOutputPer1m ?? existing.costOutputPer1m,
      priority: d.priority ?? existing.priority,
      timeoutMs: d.timeoutMs ?? existing.timeoutMs,
      supportsVision: nextVision,
      supportsTools: d.supportsTools ?? existing.supportsTools,
      enableBuiltinTools: d.enableBuiltinTools ?? existing.enableBuiltinTools,
      updatedAt: nowIso(),
    });
    ctx.modelPool.syncRegistry();
    ctx.sse.broadcast('model_pool_updated', { action: 'updated', endpointId: updated.id });
    return c.json(serializeEndpoint(ctx, updated));
  });

  app.delete('/api/model-pool/endpoints/:id', (c) => {
    const id = c.req.param('id');
    const deleted = ctx.store.modelPool.deleteEndpoint(id);
    if (!deleted) return c.json({ error: '模型池端点不存在' }, 404);
    ctx.modelPool.syncRegistry();
    ctx.sse.broadcast('model_pool_updated', { action: 'deleted', endpointId: id });
    return c.json({ ok: true, id });
  });

  app.post('/api/model-pool/endpoints/:id/probe', async (c) => {
    const id = c.req.param('id');
    try {
      const probe = await ctx.modelPool.probeEndpoint(id);
      const ep = ctx.store.modelPool.getEndpoint(id);
      ctx.sse.broadcast('model_pool_updated', { action: 'probed', endpointId: id, ok: probe.ok });
      return c.json({ ...probe, endpoint: ep ? serializeEndpoint(ctx, ep) : null });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '探活失败' }, 404);
    }
  });

  app.put('/api/model-pool/routing', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = RoutingPolicySchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '路由策略无效' }, 400);
    const saved = ctx.store.modelPool.saveRoutingPolicy({ id: 'default', ...parsed.data });
    ctx.sse.broadcast('model_pool_updated', { action: 'routing_updated', strategy: saved.strategy });
    return c.json(saved);
  });

  app.post('/api/model-pool/resolve', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = ResolveSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '解析参数无效' }, 400);
    const res = ctx.modelPool.resolveEndpoint(parsed.data);
    return c.json({
      ...res,
      selected: res.selected ? serializeEndpoint(ctx, res.selected) : null,
    });
  });

  // Custom virtual @agent CRUD bound to pool:<endpointId> or pool:auto[:capability]
  app.post('/api/agents/custom', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CustomAgentSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '自定义 Agent 参数无效' }, 400);

    const d = parsed.data;
    if (BUILTIN_AGENT_IDS.has(d.handle)) {
      return c.json({ error: `禁止占用内置 Agent handle: ${d.handle}` }, 400);
    }
    if (ctx.store.getAgent(d.handle)) {
      return c.json({ error: `Agent @${d.handle} 已存在` }, 409);
    }
    const validTarget =
      d.providerId.startsWith(POOL_AUTO_PREFIX) ||
      Boolean(ctx.providers.get(d.providerId)) ||
      Boolean(ctx.store.modelPool.getEndpoint(d.providerId.replace(/^pool:/, '')));
    if (!validTarget) {
      return c.json({ error: `绑定的 providerId 不存在: ${d.providerId}` }, 400);
    }

    const saved = ctx.store.upsertAgent({
      id: d.handle,
      handle: d.handle,
      name: d.name.trim(),
      providerLabel: `Model Pool (${d.providerId})`,
      role: d.role.trim() || '自定义模型池智能体',
      color: d.color || '#38bdf8',
      avatar: d.handle.slice(0, 2).toUpperCase(),
      providerId: d.providerId,
      status: 'online',
      routingMode: d.routingMode,
      webhookUrl: '',
      authToken: '',
      hasAuthToken: false,
      sandboxAutoReply: false,
      capabilities: ['custom', 'model_pool'],
      lastSeen: nowIso(),
      lastAction: 'custom_created',
      lastAckAt: null,
    });
    const pub = { ...saved, authToken: undefined };
    ctx.sse.broadcast('agent_created', pub);
    return c.json(pub, 201);
  });

  app.patch('/api/agents/custom/:id', async (c) => {
    const id = c.req.param('id').toLowerCase();
    if (BUILTIN_AGENT_IDS.has(id)) {
      return c.json({ error: '内置 Agent 不可通过此接口修改' }, 403);
    }
    const existing = ctx.store.getAgent(id);
    if (!existing) return c.json({ error: '自定义 Agent 不存在' }, 404);

    const raw = await c.req.json().catch(() => null);
    const parsed = PatchCustomAgentSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '更新参数无效' }, 400);

    const d = parsed.data;
    const saved = ctx.store.upsertAgent({
      ...existing,
      name: d.name?.trim() ?? existing.name,
      role: d.role?.trim() ?? existing.role,
      color: d.color ?? existing.color,
      providerId: d.providerId ?? existing.providerId,
      routingMode: d.routingMode ?? existing.routingMode,
      lastSeen: nowIso(),
    });
    const pub = { ...saved, authToken: undefined };
    ctx.sse.broadcast('agent_updated', pub);
    return c.json(pub);
  });

  app.delete('/api/agents/custom/:id', (c) => {
    const id = c.req.param('id').toLowerCase();
    if (BUILTIN_AGENT_IDS.has(id)) {
      return c.json({ error: '禁止删除内置 Agent' }, 403);
    }
    const ok = ctx.store.deleteAgent(id);
    if (!ok) return c.json({ error: '自定义 Agent 不存在' }, 404);
    ctx.sse.broadcast('agent_deleted', { id });
    return c.json({ ok: true, id });
  });

  return app;
}

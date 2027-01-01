import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import { buildAgentContextPack } from '../context/context-engine.js';
import { nowIso } from '../utils/ids.js';

const PostMessageSchema = z.object({
  channelId: z.string().optional(),
  sessionId: z.string().nullable().optional(),
  senderId: z.string().optional(),
  content: z.string().min(1, '消息内容不能为空').max(200_000),
  replyTo: z.string().nullable().optional(),
  threadId: z.string().nullable().optional(),
  hopCount: z.number().int().min(0).max(20).optional(),
  roundNumber: z.number().int().min(0).nullable().optional(),
  sourceTransport: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).nullable().optional(),
});

export function createMessageRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/messages', (c) => {
    const sessionId = c.req.query('sessionId') || undefined;
    const channelId = c.req.query('channelId') || undefined;
    const limit = Number(c.req.query('limit') || 300);
    const messages = ctx.store.listMessages({ sessionId, channelId, limit });
    return c.json({ count: messages.length, messages });
  });

  app.post('/api/messages', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = PostMessageSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '无效的消息请求' }, 400);

    const body = parsed.data;
    // Prevent MCP clients from impersonating human operator ('you') to reset consensus or bypass rate limits
    const isMcp = body.sourceTransport === 'mcp';
    const requestedSender = (body.senderId || 'you').toLowerCase();
    if (isMcp && requestedSender === 'you') {
      return c.json({ error: 'MCP 客户端禁止冒充人工操作员 @you 发言' }, 403);
    }

    try {
      const msg = ctx.orchestrator.createAndRouteMessage({
        channelId: body.channelId,
        sessionId: body.sessionId ?? null,
        senderId: requestedSender,
        content: body.content,
        replyTo: body.replyTo ?? null,
        threadId: body.threadId ?? null,
        hopCount: body.hopCount ?? 0,
        roundNumber: body.roundNumber ?? null,
        sourceTransport: body.sourceTransport || 'web',
        payload: body.payload ?? null,
        bypassRateLimit: requestedSender === 'you',
      });
      return c.json(msg, 201);
    } catch (err) {
      const e = err as Error & { statusCode?: number; retryAfterSec?: number };
      return c.json(
        { error: e.message, retryAfterSec: e.retryAfterSec },
        (e.statusCode as 400 | 429) || 400
      );
    }
  });

  app.get('/api/agents/:id/inbox', async (c) => {
    const agentId = c.req.param('id').toLowerCase();
    const unreadOnly = c.req.query('unreadOnly') !== 'false';
    const since = c.req.query('since') || null;
    const items = ctx.store.listInboxForAgent(agentId, { unreadOnly, since });

    const sessionContexts: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const sid = items[i]!.sessionId;
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      const sess = ctx.store.getSession(sid);
      if (sess) {
        const pack = await buildAgentContextPack(ctx.store, agentId, sess, items[i]!, { isStateful: false });
        sessionContexts[sid] = { contextText: pack.contextText, stats: pack.stats };
      }
    }

    return c.json({
      agentId,
      unreadOnly,
      count: items.length,
      messages: items,
      sessionContexts,
    });
  });

  app.post('/api/agents/:id/ack', async (c) => {
    const agentId = c.req.param('id').toLowerCase();
    const agent = ctx.store.getAgent(agentId);
    if (!agent) return c.json({ error: 'Agent not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { upTo?: string | null };
    agent.lastAckAt = body.upTo || nowIso();
    agent.lastSeen = nowIso();
    agent.lastAction = 'mcp_ack';
    ctx.store.upsertAgent(agent);
    ctx.sse.broadcast('agent_updated', { ...agent, authToken: undefined, hasAuthToken: agent.hasAuthToken });
    return c.json({ ok: true, agentId, lastAckAt: agent.lastAckAt });
  });

  // SQLite FTS5 + CJK History Search & Export
  app.get('/api/history/search', (c) => {
    const res = ctx.store.searchMessages({
      q: c.req.query('q') || '',
      sessionId: c.req.query('sessionId') || undefined,
      channelId: c.req.query('channelId') || undefined,
      senderId: c.req.query('senderId') || undefined,
      limit: Number(c.req.query('limit') || 200),
    });
    return c.json(res);
  });

  app.get('/api/history/export', (c) => {
    const format = (c.req.query('format') || 'markdown').toLowerCase();
    const sessionId = c.req.query('sessionId') || undefined;
    const channelId = c.req.query('channelId') || undefined;
    const items = ctx.store.listMessages({ sessionId, channelId, limit: 2000 });
    const stamp = nowIso().replace(/[:.]/g, '-').slice(0, 19);

    if (format === 'json') {
      c.header('Content-Type', 'application/json; charset=utf-8');
      c.header('Content-Disposition', `attachment; filename="agentbridge-history-${stamp}.json"`);
      return c.body(JSON.stringify({ exportedAt: nowIso(), count: items.length, messages: items }, null, 2));
    }

    const lines = [
      '# AgentBridge 聊天记录归档',
      `- 导出时间：${nowIso()}`,
      `- 筛选范围：${sessionId ? `Session ${sessionId}` : channelId || '全部记录'}`,
      `- 消息总数：${items.length}`,
      '',
    ];
    for (const m of items) {
      lines.push(`### [${m.createdAt}] #${m.channelId}${m.sessionId ? ` (${m.sessionId})` : ''} · @${m.senderId}`);
      lines.push(m.content);
      lines.push('');
    }
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="agentbridge-history-${stamp}.md"`);
    return c.body(lines.join('\n'));
  });

  return app;
}

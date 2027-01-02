import { Hono } from 'hono';
import { z } from 'zod';
import { ExternalMcpTransportSchema } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';

const CreateExternalMcpSchema = z.object({
  name: z.string().min(1, '名称不能为空').max(80),
  transport: ExternalMcpTransportSchema,
  command: z.string().max(300).optional(),
  args: z.array(z.string().max(500)).max(32).optional(),
  url: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
  readOnly: z.boolean().optional(),
});

const PatchExternalMcpSchema = CreateExternalMcpSchema.partial();

const CallExternalToolSchema = z.object({
  toolName: z.string().min(1, 'toolName 不能为空').max(120),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

export function createExternalMcpRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/mcp/external', (c) => {
    return c.json({ servers: ctx.externalMcp.list() });
  });

  app.post('/api/mcp/external', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateExternalMcpSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    }
    try {
      const server = ctx.externalMcp.register(parsed.data);
      return c.json(server, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch('/api/mcp/external/:id', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = PatchExternalMcpSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    }
    try {
      const server = ctx.externalMcp.update(c.req.param('id'), parsed.data);
      return c.json(server);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/mcp/external/:id', (c) => {
    const ok = ctx.externalMcp.delete(c.req.param('id'));
    return ok ? c.json({ deleted: c.req.param('id') }) : c.json({ error: 'Not found' }, 404);
  });

  app.post('/api/mcp/external/:id/probe', async (c) => {
    try {
      const server = await ctx.externalMcp.probe(c.req.param('id'));
      return c.json(server, server.lastStatus === 'online' ? 200 : 502);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.post('/api/mcp/external/:id/call', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CallExternalToolSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    }
    try {
      const res = await ctx.externalMcp.callTool(
        c.req.param('id'),
        parsed.data.toolName,
        parsed.data.arguments || {}
      );
      return c.json(res, res.ok ? 200 : 502);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /安全护栏拦截/.test(msg) ? 403 : 400;
      return c.json({ error: msg }, status);
    }
  });

  return app;
}

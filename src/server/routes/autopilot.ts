import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import {
  finalizeIssueAutopilot,
  getAutopilotRun,
  launchIssueAutopilot,
  listAutopilotRuns,
} from '../git/issue-autopilot.js';

const LaunchAutopilotSchema = z.object({
  issueRef: z.string().max(300).optional(),
  title: z.string().max(160).optional(),
  body: z.string().max(12_000).optional(),
  issueNumber: z.number().int().positive().optional(),
  issueUrl: z.string().max(400).optional(),
  labels: z.array(z.string().max(60)).max(20).optional(),
  repoDir: z.string().max(400).optional(),
  participants: z.array(z.string().max(40)).max(8).optional(),
  verifyCmd: z.string().max(500).optional(),
  skipPlanGate: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  dedupeKey: z.string().max(160).optional(),
});

const FinalizeAutopilotSchema = z.object({
  allowUnverified: z.boolean().optional(),
  confirmPrPush: z.boolean().optional(),
  baseBranch: z.string().max(80).optional(),
});

export function createAutopilotRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/autopilot/runs', (c) => {
    const limit = Number(c.req.query('limit') || 30);
    const runs = listAutopilotRuns(ctx.store, limit).map((run) => {
      const sess = ctx.store.getSession(run.sessionId);
      return {
        ...run,
        sessionStatus: sess?.status ?? 'missing',
        branchName: sess?.worktree?.branchName ?? null,
      };
    });
    return c.json({ count: runs.length, runs });
  });

  app.get('/api/autopilot/runs/:id', (c) => {
    const run = getAutopilotRun(ctx.store, c.req.param('id'));
    if (!run) return c.json({ error: 'Autopilot 运行记录不存在' }, 404);
    const sess = ctx.store.getSession(run.sessionId);
    return c.json({ run, session: sess });
  });

  app.post('/api/autopilot/issue', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = LaunchAutopilotSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '启动参数无效' }, 400);
    }
    try {
      const result = await launchIssueAutopilot(ctx, { ...parsed.data, source: parsed.data.issueRef ? 'github_issue' : 'api' });
      return c.json(result, result.deduplicated ? 200 : 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '启动 Autopilot 失败';
      return c.json({ error: msg }, msg.includes('越界') ? 403 : 400);
    }
  });

  app.post('/api/autopilot/runs/:id/finalize', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = FinalizeAutopilotSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数无效' }, 400);
    }
    try {
      const result = await finalizeIssueAutopilot(ctx, c.req.param('id'), parsed.data);
      return c.json(result, result.blocked ? 409 : 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Autopilot 终局核验失败';
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : msg.includes('禁止') ? 403 : 400);
    }
  });

  return app;
}

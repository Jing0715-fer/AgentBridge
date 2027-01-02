import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import { EvalSuiteInputSchema, syncRepoEvalSuites } from '../evals/eval-engine.js';
import { autoJudgeArena } from '../evals/judge.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import { nowIso, uid } from '../utils/ids.js';

const AutoJudgeSchema = z.object({
  applyWinner: z.boolean().default(false),
  judgeProviderId: z.string().max(80).nullable().optional(),
  judgeModel: z.string().max(120).nullable().optional(),
});

export function createEvalRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/evals/suites', (c) => {
    const suites = ctx.store.evals.listSuites();
    const recentRuns = ctx.store.evals.listRuns(15);
    return c.json({ count: suites.length, suites, recentRuns });
  });

  app.post('/api/evals/suites', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = EvalSuiteInputSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '套件参数无效' }, 400);

    const d = parsed.data;
    const cfg = ctx.store.getConfig();
    let repoDir: string | null = null;
    if (d.repoDir) {
      try {
        repoDir = resolveSafeWorkingDir(cfg, d.repoDir, cfg.writePolicy.defaultWorkspace);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : '路径越界' }, 403);
      }
    }

    const ts = nowIso();
    const id = d.id || uid('eval');
    const saved = ctx.store.evals.upsertSuite({
      id,
      name: d.name.trim(),
      description: d.description.trim(),
      source: 'manual',
      repoDir,
      cases: d.cases,
      candidates: d.candidates,
      rubric: d.rubric,
      judgeProviderId: d.judgeProviderId ?? null,
      judgeModel: d.judgeModel ?? null,
      createdAt: ts,
      updatedAt: ts,
    });
    return c.json(saved, 201);
  });

  app.delete('/api/evals/suites/:id', (c) => {
    const ok = ctx.store.evals.deleteSuite(c.req.param('id'));
    if (!ok) return c.json({ error: 'Eval 套件不存在' }, 404);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.post('/api/evals/suites/sync-repo', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repoDir?: string };
    const cfg = ctx.store.getConfig();
    let repoDir: string;
    try {
      repoDir = resolveSafeWorkingDir(cfg, body.repoDir, cfg.writePolicy.defaultWorkspace);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '路径越界' }, 403);
    }
    const res = syncRepoEvalSuites(ctx.store, repoDir);
    return c.json({ ok: true, repoDir: res.repoDir, count: res.synced.length, suites: res.synced });
  });

  app.post('/api/evals/suites/:id/run', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { sync?: boolean };
    const sync = body.sync ?? c.req.query('sync') === 'true';
    try {
      const detail = await ctx.evals.runSuite(c.req.param('id'), { sync });
      return c.json(detail, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '运行评测失败';
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });

  app.get('/api/evals/runs', (c) => {
    const runs = ctx.store.evals.listRuns(Number(c.req.query('limit') || 30));
    return c.json({ count: runs.length, runs });
  });

  app.get('/api/evals/runs/:id', (c) => {
    const detail = ctx.evals.getRunDetail(c.req.param('id'));
    if (!detail) return c.json({ error: 'Eval 运行记录不存在' }, 404);
    return c.json(detail);
  });

  app.post('/api/arenas/:id/auto-judge', async (c) => {
    const arenaId = c.req.param('id');
    const raw = await c.req.json().catch(() => ({}));
    const parsed = AutoJudgeSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: '参数无效' }, 400);

    try {
      const report = await autoJudgeArena({
        store: ctx.store,
        providers: ctx.providers,
        modelPool: ctx.modelPool,
        arenaId,
        judgeProviderId: parsed.data.judgeProviderId,
        judgeModel: parsed.data.judgeModel,
      });

      if (parsed.data.applyWinner) {
        const arena = ctx.store.listArenas().find((a) => a.id === arenaId);
        if (arena) {
          arena.winner = report.recommendedWinner;
          ctx.store.upsertArena(arena);
          ctx.sse.broadcast('arena_updated', arena);
        }
      }

      return c.json(report);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '自动裁决失败';
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });

  return app;
}

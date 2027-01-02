import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import { distillSkillPreview, proposeDistilledSkillWrite } from '../workflows/skill-distiller.js';
import { loadWorkspaceSkills, matchSkillsForContext } from '../workflows/skill-loader.js';

const DistillPreviewSchema = z.object({
  sessionId: z.string().optional(),
  repoDir: z.string().optional(),
  skillId: z.string().max(48).optional(),
  polishWithPool: z.boolean().optional(),
});

const DistillProposeSchema = z.object({
  skillId: z.string().min(2, '请提供有效的 Skill ID').max(48),
  markdown: z.string().min(20, 'Skill 内容不能为空').max(25_000),
  repoDir: z.string().optional(),
  sessionId: z.string().optional(),
});

const MatchSkillsSchema = z.object({
  repoDir: z.string().optional(),
  text: z.string().min(1).max(20_000),
  changedFiles: z.array(z.string()).max(100).optional(),
  explicitIds: z.array(z.string()).max(10).optional(),
});

const RunWorkflowSchema = z.object({
  input: z.string().min(1, '请提供任务输入说明').max(20_000),
  repoDir: z.string().optional(),
  isolateWorktree: z.boolean().optional(),
  sync: z.boolean().optional(),
});

const GateActionSchema = z.object({
  note: z.string().max(4000).optional(),
  feedback: z.string().max(4000).optional(),
  sync: z.boolean().optional(),
});

export function createSkillsWorkflowRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/skills', (c) => {
    const cfg = ctx.store.getConfig();
    let repoDir: string | null = null;
    const rawRepo = c.req.query('repoDir');
    try {
      repoDir = resolveSafeWorkingDir(cfg, rawRepo, cfg.writePolicy.defaultWorkspace);
    } catch {
      repoDir = cfg.writePolicy.defaultWorkspace || null;
    }
    const skills = loadWorkspaceSkills(repoDir);
    return c.json({ count: skills.length, repoDir, skills });
  });

  app.post('/api/skills/match', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = MatchSkillsSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数无效' }, 400);

    const cfg = ctx.store.getConfig();
    let repoDir: string;
    try {
      repoDir = resolveSafeWorkingDir(cfg, parsed.data.repoDir, cfg.writePolicy.defaultWorkspace);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '路径越界' }, 403);
    }

    const res = matchSkillsForContext({
      repoDir,
      text: parsed.data.text,
      changedFiles: parsed.data.changedFiles,
      explicitIds: parsed.data.explicitIds,
    });
    return c.json({
      count: res.matched.length,
      matched: res.matched.map((m) => ({
        id: m.skill.id,
        name: m.skill.name,
        source: m.skill.source,
        reason: m.reason,
        score: m.score,
      })),
      promptBlock: res.promptBlock,
    });
  });

  app.post('/api/skills/distill/preview', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = DistillPreviewSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数无效' }, 400);
    try {
      const result = await distillSkillPreview({
        store: ctx.store,
        modelPool: ctx.modelPool,
        providers: ctx.providers,
        sessionId: parsed.data.sessionId,
        repoDir: parsed.data.repoDir,
        skillId: parsed.data.skillId,
        polishWithPool: parsed.data.polishWithPool,
      });
      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '蒸馏预览失败';
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : msg.includes('越界') ? 403 : 400);
    }
  });

  app.post('/api/skills/distill/propose', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = DistillProposeSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '提交参数无效' }, 400);
    try {
      const out = proposeDistilledSkillWrite({
        store: ctx.store,
        writes: ctx.writes,
        skillId: parsed.data.skillId,
        markdown: parsed.data.markdown,
        repoDir: parsed.data.repoDir,
        sessionId: parsed.data.sessionId,
      });
      return c.json(out, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '提交 Skill 写入提案失败';
      return c.json({ error: msg }, msg.includes('越界') ? 403 : 400);
    }
  });

  app.get('/api/workflows', (c) => {
    const cfg = ctx.store.getConfig();
    let repoDir: string | null = null;
    try {
      repoDir = resolveSafeWorkingDir(cfg, c.req.query('repoDir'), cfg.writePolicy.defaultWorkspace);
    } catch {
      repoDir = cfg.writePolicy.defaultWorkspace || null;
    }
    const workflows = ctx.workflows.listWorkflows(repoDir);
    return c.json({ count: workflows.length, repoDir, workflows });
  });

  app.get('/api/workflows/runs', (c) => {
    const limit = Number(c.req.query('limit') || 30);
    const runs = ctx.store.workflows.listRuns(limit).map((r) => ({
      run: r,
      stages: ctx.store.workflows.listStageRuns(r.id),
    }));
    return c.json({ count: runs.length, runs });
  });

  app.get('/api/workflows/runs/:id', (c) => {
    const detail = ctx.workflows.getRunDetail(c.req.param('id'));
    if (!detail) return c.json({ error: 'Workflow 运行记录不存在' }, 404);
    return c.json(detail);
  });

  app.post('/api/workflows/:id/run', async (c) => {
    const workflowId = c.req.param('id');
    const raw = await c.req.json().catch(() => null);
    const parsed = RunWorkflowSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '启动参数无效' }, 400);

    try {
      const detail = await ctx.workflows.startWorkflow({
        workflowId,
        input: parsed.data.input,
        repoDir: parsed.data.repoDir,
        isolateWorktree: parsed.data.isolateWorktree,
        sync: parsed.data.sync ?? c.req.query('sync') === 'true',
      });
      return c.json(detail, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '启动失败';
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });

  app.post('/api/workflows/runs/:runId/approve', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = GateActionSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: '参数无效' }, 400);
    try {
      const detail = await ctx.workflows.approveGate(
        c.req.param('runId'),
        parsed.data.note,
        parsed.data.sync ?? true
      );
      return c.json(detail);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '审批放行失败' }, 400);
    }
  });

  app.post('/api/workflows/runs/:runId/reject', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = GateActionSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: '参数无效' }, 400);
    try {
      const detail = await ctx.workflows.rejectGate(
        c.req.param('runId'),
        parsed.data.feedback || '请重新优化本阶段产出',
        parsed.data.sync ?? true
      );
      return c.json(detail);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '驳回失败' }, 400);
    }
  });

  app.post('/api/workflows/runs/:runId/abort', (c) => {
    try {
      const detail = ctx.workflows.abortRun(c.req.param('runId'));
      return c.json(detail);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '中止失败' }, 404);
    }
  });

  return app;
}

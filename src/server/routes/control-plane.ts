import { Hono } from 'hono';
import { z } from 'zod';
import {
  BudgetPolicySchema,
  DebatePresetIdSchema,
  IsolationModeSchema,
  TriggerKindSchema,
} from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';

const RegisterWorkspaceSchema = z.object({
  name: z.string().min(1).max(80),
  repoDir: z.string().min(1),
  defaultVerifyCmd: z.string().max(500).optional(),
  defaultPreset: DebatePresetIdSchema.optional(),
  defaultIsolation: IsolationModeSchema.optional(),
  enabled: z.boolean().optional(),
});

const CreateRuleSchema = z.object({
  name: z.string().min(1).max(80),
  workspaceId: z.string().min(1),
  kind: TriggerKindSchema,
  eventFilter: z.string().max(120).optional(),
  verifyCmd: z.string().max(500).optional(),
  preset: DebatePresetIdSchema.optional(),
  participants: z.array(z.string()).optional(),
  autoStart: z.boolean().optional(),
  cooldownSec: z.number().int().min(60).max(86400).optional(),
  budgetPolicy: BudgetPolicySchema.partial().optional(),
  enabled: z.boolean().optional(),
});

const IngestEventSchema = z.object({
  kind: TriggerKindSchema,
  workspaceId: z.string().optional(),
  repoDir: z.string().optional(),
  eventName: z.string().optional(),
  branchName: z.string().optional(),
  commitHash: z.string().optional(),
  commitMessage: z.string().optional(),
  author: z.string().optional(),
  summary: z.string().optional(),
  errorOutput: z.string().optional(),
  dedupeKey: z.string().optional(),
  internal: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()).nullable().optional(),
});

export function createControlPlaneRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  // Workspaces registry
  app.get('/api/control-plane/workspaces', (c) => {
    return c.json({ workspaces: ctx.controlPlane.listWorkspaces() });
  });

  app.post('/api/control-plane/workspaces', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = RegisterWorkspaceSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const ws = ctx.controlPlane.registerWorkspace(parsed.data);
      return c.json(ws, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }
  });

  app.patch('/api/control-plane/workspaces/:id', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = RegisterWorkspaceSchema.partial().safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const ws = ctx.controlPlane.updateWorkspace(c.req.param('id'), parsed.data);
      return c.json(ws);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/control-plane/workspaces/:id', (c) => {
    const ok = ctx.controlPlane.deleteWorkspace(c.req.param('id'));
    return ok ? c.json({ deleted: c.req.param('id') }) : c.json({ error: 'Workspace not found' }, 404);
  });

  // Git Hook preview / install
  app.post('/api/control-plane/workspaces/:id/install-hook', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      hookType?: 'post-commit' | 'pre-push';
      apply?: boolean;
    };
    const hookType = body.hookType === 'pre-push' ? 'pre-push' : 'post-commit';
    try {
      const res = await ctx.controlPlane.installGitHook(c.req.param('id'), {
        hookType,
        token: ctx.auth.controlPlaneToken,
        apply: Boolean(body.apply),
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Trigger rules
  app.get('/api/control-plane/rules', (c) => {
    const workspaceId = c.req.query('workspaceId') || undefined;
    return c.json({ rules: ctx.controlPlane.listRules(workspaceId) });
  });

  app.post('/api/control-plane/rules', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateRuleSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const rule = ctx.controlPlane.createRule(parsed.data);
      return c.json(rule, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch('/api/control-plane/rules/:id', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = CreateRuleSchema.partial().safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const { budgetPolicy, ...rest } = parsed.data;
      const existing = ctx.store.getTriggerRule(c.req.param('id'));
      const rule = ctx.controlPlane.updateRule(c.req.param('id'), {
        ...rest,
        ...(budgetPolicy && existing ? { budgetPolicy: { ...existing.budgetPolicy, ...budgetPolicy } } : {}),
      });
      return c.json(rule);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/control-plane/rules/:id', (c) => {
    const ok = ctx.controlPlane.deleteRule(c.req.param('id'));
    return ok ? c.json({ deleted: c.req.param('id') }) : c.json({ error: 'Rule not found' }, 404);
  });

  // Inbound Event Ingestion (Git Hooks / CI Webhooks / Watchdogs)
  app.get('/api/control-plane/events', (c) => {
    const limit = Number(c.req.query('limit') || 60);
    return c.json({ events: ctx.store.listControlPlaneEvents(limit) });
  });

  app.post('/api/control-plane/events', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = IngestEventSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '事件载荷无效' }, 400);

    const internalHeader = c.req.header('x-agentbridge-internal') === '1';
    const result = await ctx.controlPlane.ingestEvent({
      ...parsed.data,
      internal: Boolean(parsed.data.internal || internalHeader),
    });
    return c.json(result, result.triggered ? 201 : 200);
  });

  // Delivery Approval Queue (Desktop + /mobile)
  app.get('/api/control-plane/delivery-queue', async (c) => {
    const queue = await ctx.controlPlane.listDeliveryQueue();
    return c.json({
      queue,
      recentDeliveries: ctx.store.listDeliveryRecords({ limit: 30 }),
    });
  });

  // v3.4: Batch-merge eligible LOW-risk, green-verified, conflict-free deliveries
  app.post('/api/control-plane/delivery-queue/batch-merge', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      confirmed?: boolean;
      sessionIds?: string[];
      cleanup?: boolean;
    };
    if (!body.confirmed) {
      return c.json({ error: '批量合并必须显式确认 (confirmed: true)' }, 400);
    }
    const queue = await ctx.controlPlane.listDeliveryQueue();
    const allowSet =
      Array.isArray(body.sessionIds) && body.sessionIds.length > 0 ? new Set(body.sessionIds.map(String)) : null;

    const merged: Array<{ sessionId: string; branchName: string; commitHash: string }> = [];
    const skipped: Array<{ sessionId: string; reason: string }> = [];

    for (const item of queue) {
      if (allowSet && !allowSet.has(item.sessionId)) continue;
      if (item.riskTier !== 'low') {
        skipped.push({ sessionId: item.sessionId, reason: `风险等级为 ${item.riskTier.toUpperCase()}，需人工单独审批` });
        continue;
      }
      if (!item.latestVerification?.ok) {
        skipped.push({ sessionId: item.sessionId, reason: '最新命令验证未通过或尚未运行' });
        continue;
      }
      if (item.diff?.hasConflicts) {
        skipped.push({ sessionId: item.sessionId, reason: '存在合并冲突' });
        continue;
      }
      try {
        const res = await ctx.worktrees.merge(item.sessionId, {
          strategy: 'squash',
          cleanup: body.cleanup !== false,
          confirmed: true,
        });
        merged.push({
          sessionId: item.sessionId,
          branchName: item.worktree.branchName,
          commitHash: res.commitHash,
        });
      } catch (err) {
        skipped.push({ sessionId: item.sessionId, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    return c.json({ ok: true, merged, skipped });
  });

  // Control Plane Token Rotation (immediately invalidates prior abcp_ token)
  app.post('/api/control-plane/token/rotate', (c) => {
    const rotated = ctx.auth.rotateControlPlaneToken();
    const tr = ctx.store.addTrace({
      level: 'warn',
      sessionId: null,
      messageId: null,
      senderId: 'security',
      targetId: 'control_plane_token',
      summary: `Control Plane 最小权限令牌已轮换 (${rotated.tokenPrefix})，旧凭证已立即失效`,
    });
    ctx.sse.broadcast('trace', tr);
    return c.json({
      ok: true,
      ...rotated,
      note: '旧凭证已立即失效，请对使用中的 Git Hook 重新执行 install-hook 以更新凭证',
    });
  });

  // Orphan Worktree Scanner & Cleaner
  app.post('/api/control-plane/worktrees/orphans', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repoDir?: string; apply?: boolean };
    const repoDir = String(body.repoDir || '').trim();
    if (!repoDir) return c.json({ error: '请提供目标 Git 仓库路径 (repoDir)' }, 400);
    try {
      const result = await ctx.worktrees.pruneOrphanWorktrees(repoDir, { apply: Boolean(body.apply) });
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  return app;
}

import type { Hono } from 'hono';
import { z } from 'zod';
import { bindMemorySourceFiles } from '../memory/memory-drift-guard.js';
import {
  BudgetPolicySchema,
  DebatePresetIdSchema,
  LedgerCategorySchema,
  PendingPlanTaskSchema,
  SessionTaskStatusSchema,
  type LedgerEntry,
  type SessionTask,
} from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { buildSessionDigest } from '../orchestrator/digest-adr.js';
import { sanitizeTaskDag } from '../orchestrator/directive-parser.js';
import {
  fanOutSubSessions,
  harvestSubSessionToParent,
  MAX_CHILDREN_PER_SESSION,
  MAX_SUBSESSION_DEPTH,
  spawnSubSession,
} from '../orchestrator/subsession-manager.js';
import { normalizeWorkspaceKey, nowIso, uid } from '../utils/ids.js';

const ApprovePlanSchema = z.object({
  summary: z.string().max(1600).optional(),
  tasks: z.array(PendingPlanTaskSchema).max(20).optional(),
  note: z.string().max(1000).optional(),
});

const RejectPlanSchema = z.object({
  feedback: z.string().min(1, '请填写退回修改意见').max(1500),
});

const CreateTaskSchema = z.object({
  id: z.string().max(60).optional(),
  title: z.string().min(1, '任务标题不能为空').max(160),
  description: z.string().max(1200).optional(),
  ownerAgent: z.string().min(1).max(40).optional(),
  dependsOn: z.array(z.string()).max(12).optional(),
  files: z.array(z.string()).max(12).optional(),
  status: SessionTaskStatusSchema.optional(),
});

const PatchTaskSchema = z.object({
  title: z.string().min(1).max(160).optional(),
  description: z.string().max(1200).optional(),
  ownerAgent: z.string().min(1).max(40).optional(),
  dependsOn: z.array(z.string()).max(12).optional(),
  files: z.array(z.string()).max(12).optional(),
  status: SessionTaskStatusSchema.optional(),
  resultSummary: z.string().max(600).optional(),
});

const DistillLedgerSchema = z.object({
  category: LedgerCategorySchema.optional(),
  tags: z.array(z.string().max(32)).max(8).optional(),
  maxEntries: z.number().int().min(1).max(6).optional(),
});

const SpawnSubSessionSchema = z.object({
  title: z.string().min(1, '子会话标题不能为空').max(120),
  goal: z.string().max(4000).optional(),
  participants: z.array(z.string().max(40)).max(8).optional(),
  debatePreset: DebatePresetIdSchema.optional(),
  maxRounds: z.number().int().min(1).max(10).optional(),
  isolateWorktree: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  budgetPolicy: BudgetPolicySchema.partial().optional(),
  triggeredByTool: z.boolean().optional(),
});

const FanOutSchema = z.object({
  specs: z.array(SpawnSubSessionSchema).min(1, '请至少提供 1 条子任务').max(MAX_CHILDREN_PER_SESSION),
  triggeredByTool: z.boolean().optional(),
});

/**
 * Registers v4.1 Plan Approval Gate, Session Task DAG CRUD, and Digest-to-Ledger distillation routes.
 */
export function registerSessionPlanTaskRoutes(app: Hono, ctx: AppContext): void {
  // ==================== M6: PLAN APPROVAL GATE ====================

  app.post('/api/sessions/:id/plan/approve', async (c) => {
    const id = c.req.param('id');
    const raw = await c.req.json().catch(() => ({}));
    const parsed = ApprovePlanSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    }
    try {
      const sess = ctx.orchestrator.approveSessionPlan(id, parsed.data);
      return c.json({ ok: true, session: sess, tasks: ctx.store.listSessionTasks(id) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/plan/reject', async (c) => {
    const id = c.req.param('id');
    const raw = await c.req.json().catch(() => null);
    const parsed = RejectPlanSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '请填写修改意见' }, 400);
    }
    try {
      const sess = ctx.orchestrator.rejectSessionPlan(id, parsed.data.feedback);
      return c.json({ ok: true, session: sess });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // ==================== M6: SESSION TASK DAG BOARD ====================

  app.get('/api/sessions/:id/tasks', (c) => {
    const id = c.req.param('id');
    const sess = ctx.store.getSession(id);
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    return c.json({ sessionId: id, tasks: ctx.store.listSessionTasks(id) });
  });

  app.post('/api/sessions/:id/tasks', async (c) => {
    const id = c.req.param('id');
    const sess = ctx.store.getSession(id);
    if (!sess) return c.json({ error: 'Session not found' }, 404);

    const raw = await c.req.json().catch(() => null);
    const parsed = CreateTaskSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    }
    const existing = ctx.store.listSessionTasks(id);
    const nonHuman = sess.participants.filter((p) => p !== 'you');
    const requestedOwner = (parsed.data.ownerAgent || nonHuman[0] || 'codex').replace(/^@/, '').toLowerCase();
    const ts = nowIso();
    const taskId = parsed.data.id?.trim() || uid('task');

    // Sanitize dependencies including existing tasks so cycles are prevented
    const candidateList = [
      ...existing.map((t) => ({
        id: t.id,
        title: t.title,
        description: t.description,
        ownerAgent: t.ownerAgent,
        dependsOn: t.dependsOn,
        files: t.files,
      })),
      {
        id: taskId,
        title: parsed.data.title.trim(),
        description: parsed.data.description?.trim() || '',
        ownerAgent: requestedOwner,
        dependsOn: parsed.data.dependsOn || [],
        files: parsed.data.files || [],
      },
    ];
    const sanitized = sanitizeTaskDag(candidateList, nonHuman.length ? nonHuman : ['codex']);
    const cleanNew = sanitized.find((t) => t.id === taskId) || sanitized[sanitized.length - 1]!;

    const task: SessionTask = {
      id: cleanNew.id,
      sessionId: id,
      title: cleanNew.title,
      description: cleanNew.description,
      ownerAgent: cleanNew.ownerAgent,
      dependsOn: cleanNew.dependsOn,
      files: cleanNew.files,
      status: parsed.data.status || 'pending',
      resultSummary: '',
      createdAt: ts,
      updatedAt: ts,
    };
    ctx.store.upsertSessionTask(task);
    const tasks = ctx.store.listSessionTasks(id);
    ctx.sse.broadcast('tasks_updated', { sessionId: id, tasks });
    return c.json({ task, tasks }, 201);
  });

  app.patch('/api/sessions/:id/tasks/:taskId', async (c) => {
    const id = c.req.param('id');
    const taskId = c.req.param('taskId');
    const sess = ctx.store.getSession(id);
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const existing = ctx.store.getSessionTask(id, taskId);
    if (!existing) return c.json({ error: 'Task not found' }, 404);

    const raw = await c.req.json().catch(() => null);
    const parsed = PatchTaskSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    }
    const b = parsed.data;
    const updated: SessionTask = {
      ...existing,
      title: b.title !== undefined ? b.title.trim() : existing.title,
      description: b.description !== undefined ? b.description.trim() : existing.description,
      ownerAgent: b.ownerAgent !== undefined ? b.ownerAgent.replace(/^@/, '').toLowerCase() : existing.ownerAgent,
      dependsOn: b.dependsOn !== undefined ? b.dependsOn.filter((d) => d !== taskId) : existing.dependsOn,
      files: b.files !== undefined ? b.files : existing.files,
      status: b.status ?? existing.status,
      resultSummary: b.resultSummary !== undefined ? b.resultSummary : existing.resultSummary,
      updatedAt: nowIso(),
    };
    ctx.store.upsertSessionTask(updated);
    const tasks = ctx.store.listSessionTasks(id);
    ctx.sse.broadcast('tasks_updated', { sessionId: id, tasks });
    return c.json({ task: updated, tasks });
  });

  app.delete('/api/sessions/:id/tasks/:taskId', (c) => {
    const id = c.req.param('id');
    const taskId = c.req.param('taskId');
    const ok = ctx.store.deleteSessionTask(id, taskId);
    if (!ok) return c.json({ error: 'Task not found' }, 404);
    const tasks = ctx.store.listSessionTasks(id);
    ctx.sse.broadcast('tasks_updated', { sessionId: id, tasks });
    return c.json({ deleted: taskId, tasks });
  });

  // ==================== M7: ONE-CLICK DIGEST-TO-LEDGER DISTILLATION ====================

  app.post('/api/sessions/:id/digest-to-ledger', async (c) => {
    const id = c.req.param('id');
    const sess = ctx.store.getSession(id);
    if (!sess) return c.json({ error: 'Session not found' }, 404);

    const raw = await c.req.json().catch(() => ({}));
    const parsed = DistillLedgerSchema.safeParse(raw);
    const opts = parsed.success ? parsed.data : {};
    const maxEntries = opts.maxEntries ?? 3;

    const digest = sess.digest ?? buildSessionDigest(ctx.store, sess);
    const ws = sess.worktree?.baseRepoDir || sess.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace;
    const wsKey = normalizeWorkspaceKey(ws);
    const existing = ctx.store.listLedger(ws, 200);
    const existingTitles = new Set(existing.map((e) => e.title.toLowerCase()));

    const candidates: Array<{ title: string; summary: string; category: LedgerEntry['category']; tags: string[] }> = [];
    const baseTags = Array.from(new Set([...(opts.tags || []), sess.debatePreset, 'digest']));

    if (digest.consensus.length > 0) {
      candidates.push({
        title: `${sess.title.slice(0, 88)} · 共识结论`,
        summary: digest.consensus.slice(0, 4).join('；').slice(0, 580),
        category: opts.category || (sess.debatePreset === 'dev_pipeline' ? 'architecture' : 'decision'),
        tags: [...baseTags, 'consensus'],
      });
    }
    if (digest.actionItems.length > 0) {
      candidates.push({
        title: `${sess.title.slice(0, 88)} · 约定与动作`,
        summary: digest.actionItems.slice(0, 4).join('；').slice(0, 580),
        category: opts.category || 'convention',
        tags: [...baseTags, 'action'],
      });
    }
    if (digest.openDivergences.length > 0) {
      candidates.push({
        title: `${sess.title.slice(0, 88)} · 风险与避坑`,
        summary: digest.openDivergences.slice(0, 4).join('；').slice(0, 580),
        category: opts.category || 'pitfall',
        tags: [...baseTags, 'risk'],
      });
    }

    // Always distill at least one summary entry even if messages didn't match heuristic buckets
    if (candidates.length === 0) {
      const checksText =
        digest.verifiedChecks.length > 0
          ? `已执行验证 ${digest.verifiedChecks.length} 次（通过 ${digest.verifiedChecks.filter((v) => v.passed).length} 次）。`
          : '';
      candidates.push({
        title: `${sess.title.slice(0, 96)}`,
        summary: `${sess.goal || sess.title}（${digest.rounds} 轮，参与方 ${digest.participants.join(', ')}）。${checksText}`.slice(
          0,
          580
        ),
        category: opts.category || 'decision',
        tags: baseTags,
      });
    }

    const created: LedgerEntry[] = [];
    for (const cand of candidates.slice(0, maxEntries)) {
      if (existingTitles.has(cand.title.toLowerCase())) continue;
      const entry: LedgerEntry = {
        id: uid('ldg'),
        title: cand.title.slice(0, 120),
        summary: cand.summary.slice(0, 600),
        category: cand.category || 'decision',
        tags: Array.from(new Set(cand.tags)).slice(0, 8),
        workspaceDir: ws,
        workspaceKey: wsKey,
        sourceSessionId: sess.id,
        active: true,
        createdAt: nowIso(),
      };
      ctx.store.insertLedgerEntry(entry);
      // M41: Auto-bind mentioned workspace files for FTS5 memory drift guard
      if (ws && (entry.category === 'architecture' || entry.category === 'pitfall')) {
        try {
          const matches = Array.from(
            new Set(
              `${entry.title} ${entry.summary}`.match(/[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|mjs|json|py|md|yml|yaml)/g) || []
            )
          ).slice(0, 6);
          if (matches.length > 0) {
            bindMemorySourceFiles(ctx.store.db, entry.id, ws, matches);
          }
        } catch {}
      }
      existingTitles.add(entry.title.toLowerCase());
      created.push(entry);
    }

    ctx.sse.broadcast('ledger_updated', ctx.store.listLedger(undefined, 100));
    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: sess.id,
      messageId: null,
      senderId: 'memory-distill',
      targetId: null,
      summary: `已从会话「${sess.title}」蒸馏 ${created.length} 条记忆至跨会话账本`,
    });
    ctx.sse.broadcast('trace', tr);

    return c.json({ ok: true, created, skippedDuplicates: candidates.length - created.length }, created.length > 0 ? 201 : 200);
  });

  // ==================== M29: CONTROLLED PARENT-CHILD SUB-SESSIONS & FAN-OUT ====================

  app.get('/api/sessions/:id/children', (c) => {
    const id = c.req.param('id');
    const sess = ctx.store.getSession(id);
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const children = ctx.store.listChildSessions(id);
    return c.json({
      parentId: id,
      depth: sess.depth ?? 0,
      maxDepth: MAX_SUBSESSION_DEPTH,
      maxChildren: MAX_CHILDREN_PER_SESSION,
      allowAutoSpawnSubsessions: sess.allowAutoSpawnSubsessions !== false,
      count: children.length,
      children,
    });
  });

  app.post('/api/sessions/:id/spawn-subsession', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = SpawnSubSessionSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数无效' }, 400);
    try {
      const res = await spawnSubSession(ctx, c.req.param('id'), parsed.data);
      return c.json({ ok: true, ...res }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '派生子会话失败';
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });

  app.post('/api/sessions/:id/fan-out', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = FanOutSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '扇出参数无效' }, 400);
    try {
      const res = await fanOutSubSessions(ctx, c.req.param('id'), parsed.data.specs, {
        triggeredByTool: parsed.data.triggeredByTool,
      });
      return c.json({ ok: true, ...res }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '并发扇出子会话失败';
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });

  app.post('/api/sessions/:id/harvest', async (c) => {
    const child = ctx.store.getSession(c.req.param('id'));
    if (!child) return c.json({ error: 'Session not found' }, 404);
    if (!child.parentSessionId) return c.json({ error: '该会话不是子会话，无法向父会话回收摘要' }, 400);
    const raw = (await c.req.json().catch(() => ({}))) as { force?: boolean };
    const harvested = harvestSubSessionToParent(ctx.store, ctx.sse, child, { force: Boolean(raw.force) });
    if (!harvested) return c.json({ ok: true, alreadyHarvested: true });
    return c.json({ ok: true, alreadyHarvested: false, harvested });
  });
}

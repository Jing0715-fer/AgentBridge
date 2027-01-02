import { Hono } from 'hono';
import { z } from 'zod';
import { DEBATE_PRESETS, SESSION_MODE_PRESETS } from '../../shared/constants.js';
import {
  BudgetPolicySchema,
  DEFAULT_BUDGET_POLICY,
  DebatePresetIdSchema,
  ExecutionEngineSchema,
  IsolationModeSchema,
  SessionModeIdSchema,
  VisualVerifyConfigSchema,
  type Session,
} from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { resolveRepoBudgetPolicy } from '../control-plane/workspace-profile.js';
import { deriveQuickTitle } from '../orchestrator/orchestrator.js';
import { evaluateSessionBudget } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import { registerSessionAuditRoutes } from './sessions-audit.js';
import { registerSessionPlanTaskRoutes } from './sessions-plan-tasks.js';
import { registerSessionVisualPrRoutes } from './sessions-visual-pr.js';
import { registerSessionLifecycleRoutes } from './sessions-lifecycle.js';
import { registerSessionWorktreeRoutes } from './sessions-worktree.js';

const CreateSessionSchema = z.object({
  title: z.string().optional(),
  autoTitle: z.boolean().optional(),
  goal: z.string().optional(),
  firstMessage: z.string().optional(),
  workspaceDir: z.string().optional(),
  channelId: z.string().optional(),
  participants: z.array(z.string()).optional(),
  sessionMode: SessionModeIdSchema.optional(),
  geminiModel: z.string().optional(),
  geminiMode: z.enum(['task', 'chat']).optional(),
  systemPrompt: z.string().optional(),
  mode: z.enum(['manual_mcp', 'unattended']).optional(),
  executionEngine: ExecutionEngineSchema.optional(),
  debatePreset: DebatePresetIdSchema.optional(),
  autoVerifyCmd: z.string().optional(),
  requireVerifyBeforeConsensus: z.boolean().optional(),
  requirePlanApproval: z.boolean().optional(),
  allowAutoSpawnSubsessions: z.boolean().optional(),
  silentContract: z.boolean().optional(),
  maxRounds: z.number().int().min(1).max(30).optional(),
  cooldownSec: z.number().int().min(1).max(120).optional(),
  isolationMode: IsolationModeSchema.optional(),
  budgetPolicy: BudgetPolicySchema.partial().optional(),
  visualVerify: VisualVerifyConfigSchema.partial().nullable().optional(),
  autoStart: z.boolean().optional(),
});

const PatchSessionSchema = CreateSessionSchema.omit({ autoStart: true, firstMessage: true }).partial();

export function createSessionRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/sessions', (c) => {
    return c.json({ sessions: ctx.store.listSessions() });
  });

  app.post('/api/sessions', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateSessionSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);

    const body = parsed.data;
    const cfg = ctx.store.getConfig();
    const knownAgentIds = new Set(ctx.store.listAgents().map((a) => a.id));
    const participants = (
      body.participants && body.participants.length > 0
        ? body.participants.map((p) => p.toLowerCase()).filter((id) => knownAgentIds.has(id))
        : body.sessionMode === 'multi_agent'
          ? ['gemini', 'codex', 'workbuddy']
          : ['gemini']
    );
    if (participants.length < 1) {
      return c.json({ error: '请至少选择 1 个有效参与 Agent' }, 400);
    }

    const rawTitle = (body.title || '').trim();
    const rawGoal = (body.goal || '').trim();
    const title = rawTitle || deriveQuickTitle(body.firstMessage || rawGoal) || '新对话';
    const sessionMode =
      body.sessionMode ?? (participants.length === 1 && participants[0] === 'gemini' ? 'solo_gemini' : 'multi_agent');
    const debatePreset = body.debatePreset ?? 'balanced';
    const executionEngine = body.executionEngine ?? 'autonomous';
    const ts = nowIso();

    const session: Session = {
      id: uid('sess'),
      title,
      autoTitle: body.autoTitle !== undefined ? body.autoTitle : !rawTitle,
      goal: rawGoal,
      workspaceDir: (body.workspaceDir || '').trim(),
      channelId: body.channelId || 'general-hub',
      participants,
      sessionMode,
      geminiModel: (body.geminiModel || cfg.geminiModel || 'Helium').trim(),
      geminiMode: body.geminiMode ?? cfg.geminiMode,
      systemPrompt: (body.systemPrompt || '').trim(),
      mode: body.mode ?? 'unattended',
      executionEngine,
      debatePreset,
      autoVerifyCmd: (body.autoVerifyCmd || '').trim(),
      requireVerifyBeforeConsensus: body.requireVerifyBeforeConsensus ?? debatePreset === 'dev_pipeline',
      requirePlanApproval: Boolean(body.requirePlanApproval),
      allowAutoSpawnSubsessions: body.allowAutoSpawnSubsessions !== false,
      pendingPlan: null,
      silentContract: Boolean(body.silentContract),
      maxRounds: body.maxRounds ?? 6,
      currentRound: 0,
      cooldownSec: body.cooldownSec ?? (executionEngine === 'sandbox' ? 2 : 3),
      status: 'idle',
      currentSpeaker: null,
      turnEpoch: 0,
      stepOnly: false,
      consecutiveErrors: 0,
      consensusVotes: [],
      consensusScores: {},
      providerThreads: {},
      geminiConversationUrl: null,
      geminiPromptInjectedAt: null,
      agentCursors: {},
      activeBlindBatch: null,
      lastAutoVerifyFingerprint: null,
      forkedFromSessionId: null,
      forkedAtMessageId: null,
      digest: null,
      isolationMode: body.isolationMode ?? 'shared',
      worktree: null,
      budgetPolicy: BudgetPolicySchema.parse({
        ...DEFAULT_BUDGET_POLICY,
        ...resolveRepoBudgetPolicy(body.workspaceDir, body.budgetPolicy),
      }),
      visualVerify: body.visualVerify ? VisualVerifyConfigSchema.parse(body.visualVerify) : null,
      createdAt: ts,
      updatedAt: ts,
    };

    ctx.store.upsertSession(session);
    ctx.sse.broadcast('session_created', session);

    let effectiveSession = session;
    if (body.isolationMode === 'git_worktree') {
      try {
        const prov = await ctx.worktrees.provision(session.id, {
          baseRepoDir: session.workspaceDir || cfg.writePolicy.defaultWorkspace,
        });
        effectiveSession = prov.session;
      } catch (err) {
        ctx.store.deleteSession(session.id);
        ctx.sse.broadcast('session_deleted', { id: session.id });
        return c.json({ error: err instanceof Error ? err.message : 'Worktree 沙盒创建失败' }, 400);
      }
    }

    const beh = ctx.store.addBehavior({
      agentId: 'you',
      action: 'session_created',
      channelId: effectiveSession.channelId,
      sessionId: effectiveSession.id,
      targetId: null,
      level: 'info',
      detail: `新建会话「${effectiveSession.title}」[${SESSION_MODE_PRESETS[sessionMode].label}] (${participants.map((p) => '@' + p).join(' ↔ ')})`,
      meta: null,
    });
    ctx.sse.broadcast('behavior', beh);

    // Clean single-path autoStart (fixes legacy double-trigger bug!)
    if (body.autoStart) {
      const started = ctx.orchestrator.startSession(effectiveSession.id);
      return c.json(started, 201);
    }

    return c.json(effectiveSession, 201);
  });

  app.patch('/api/sessions/:id', async (c) => {
    const id = c.req.param('id');
    const sess = ctx.store.getSession(id);
    if (!sess) return c.json({ error: 'Session not found' }, 404);

    const raw = await c.req.json().catch(() => null);
    const parsed = PatchSessionSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);

    const b = parsed.data;
    if (b.title !== undefined && b.title.trim()) {
      sess.title = b.title.trim();
      sess.autoTitle = false;
    }
    if (b.goal !== undefined) sess.goal = b.goal.trim();
    if (b.sessionMode !== undefined) sess.sessionMode = b.sessionMode;
    if (b.geminiModel !== undefined && b.geminiModel.trim()) sess.geminiModel = b.geminiModel.trim();
    if (b.geminiMode !== undefined) sess.geminiMode = b.geminiMode;
    if (b.systemPrompt !== undefined) sess.systemPrompt = b.systemPrompt.trim();
    if (b.workspaceDir !== undefined) sess.workspaceDir = b.workspaceDir.trim();
    if (b.maxRounds !== undefined) sess.maxRounds = b.maxRounds;
    if (b.cooldownSec !== undefined) sess.cooldownSec = b.cooldownSec;
    if (b.executionEngine !== undefined) sess.executionEngine = b.executionEngine;
    if (b.debatePreset !== undefined) sess.debatePreset = b.debatePreset;
    if (b.autoVerifyCmd !== undefined) sess.autoVerifyCmd = b.autoVerifyCmd.trim();
    if (b.requireVerifyBeforeConsensus !== undefined) sess.requireVerifyBeforeConsensus = b.requireVerifyBeforeConsensus;
    if (b.requirePlanApproval !== undefined) sess.requirePlanApproval = b.requirePlanApproval;
    if (b.allowAutoSpawnSubsessions !== undefined) sess.allowAutoSpawnSubsessions = b.allowAutoSpawnSubsessions;
    if (b.silentContract !== undefined) sess.silentContract = b.silentContract;
    if (b.participants && b.participants.length >= 1) sess.participants = b.participants.map((p) => p.toLowerCase());
    if (b.isolationMode !== undefined) sess.isolationMode = b.isolationMode;
    if (b.budgetPolicy !== undefined) {
      sess.budgetPolicy = BudgetPolicySchema.parse({ ...sess.budgetPolicy, ...b.budgetPolicy });
    }
    if (b.visualVerify !== undefined) {
      sess.visualVerify = b.visualVerify
        ? VisualVerifyConfigSchema.parse({ ...(sess.visualVerify || {}), ...b.visualVerify })
        : null;
    }

    sess.updatedAt = nowIso();
    ctx.store.upsertSession(sess);
    ctx.sse.broadcast('session_updated', sess);
    return c.json(sess);
  });

  app.delete('/api/sessions/:id', async (c) => {
    const id = c.req.param('id');
    const sess = ctx.store.getSession(id);
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    ctx.activeTurns.abortSession(id);
    ctx.orchestrator.stopSession(id);
    if (sess.worktree && sess.worktree.status === 'active') {
      try {
        await ctx.worktrees.remove(id, { deleteBranch: true, status: 'removed' });
      } catch {}
    }
    ctx.store.deleteSession(id);
    ctx.sse.broadcast('session_deleted', { id });
    return c.json({ deleted: id });
  });

  // Session orchestration actions
  app.post('/api/sessions/:id/start', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      participants?: string[];
      maxRounds?: number;
      cooldownSec?: number;
      goal?: string;
      debatePreset?: keyof typeof DEBATE_PRESETS;
      executionEngine?: Session['executionEngine'];
      autoVerifyCmd?: string;
      requireVerifyBeforeConsensus?: boolean;
    };
    try {
      const sess = ctx.orchestrator.startSession(id, {
        participants: Array.isArray(body.participants) ? body.participants : undefined,
        maxRounds: typeof body.maxRounds === 'number' ? body.maxRounds : undefined,
        cooldownSec: typeof body.cooldownSec === 'number' ? body.cooldownSec : undefined,
        goal: typeof body.goal === 'string' ? body.goal : undefined,
        debatePreset: body.debatePreset && body.debatePreset in DEBATE_PRESETS ? body.debatePreset : undefined,
        executionEngine: body.executionEngine,
        autoVerifyCmd: typeof body.autoVerifyCmd === 'string' ? body.autoVerifyCmd : undefined,
        requireVerifyBeforeConsensus:
          typeof body.requireVerifyBeforeConsensus === 'boolean' ? body.requireVerifyBeforeConsensus : undefined,
      });
      return c.json(sess);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/pause', (c) => {
    try {
      return c.json(ctx.orchestrator.pauseSession(c.req.param('id')));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.post('/api/sessions/:id/resume', (c) => {
    try {
      return c.json(ctx.orchestrator.resumeSession(c.req.param('id')));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/stop', (c) => {
    try {
      return c.json(ctx.orchestrator.stopSession(c.req.param('id')));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.post('/api/sessions/:id/step', (c) => {
    try {
      return c.json(ctx.orchestrator.stepSession(c.req.param('id')));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/abort', (c) => {
    const id = c.req.param('id');
    const sess = ctx.store.getSession(id);
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const abortedCount = ctx.orchestrator.abortSessionTurns(id);
    return c.json({ ok: true, sessionId: id, abortedCount, activeTurns: ctx.activeTurns.list() });
  });

  // M17: Dual-mode Live Steering (queue_next / interrupt_now)
  app.get('/api/sessions/:id/steer', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    return c.json(ctx.orchestrator.listSteerings(sess.id));
  });

  app.post('/api/sessions/:id/steer', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => null)) as {
      mode?: 'queue_next' | 'interrupt_now';
      instruction?: string;
      targetAgent?: string | null;
    } | null;
    if (!body || typeof body.instruction !== 'string' || !body.instruction.trim()) {
      return c.json({ error: '请提供非空的纠偏指令 instruction' }, 400);
    }
    const mode = body.mode === 'interrupt_now' ? 'interrupt_now' : 'queue_next';
    try {
      const res = ctx.orchestrator.steerSession(sess.id, {
        mode,
        instruction: body.instruction.trim(),
        targetAgent: body.targetAgent ?? null,
      });
      return c.json({ ok: true, ...res }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '提交纠偏失败' }, 400);
    }
  });

  app.delete('/api/sessions/:id/steer/:steerId', (c) => {
    const ok = ctx.orchestrator.cancelSteering(c.req.param('id'), c.req.param('steerId'));
    return ok ? c.json({ ok: true, cancelled: c.req.param('steerId') }) : c.json({ error: '纠偏指令不存在或已消费' }, 404);
  });

  app.get('/api/sessions/:id/budget', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    return c.json(evaluateSessionBudget(ctx.store, sess));
  });

  // ==================== M1: SESSION GIT WORKTREE SANDBOX (modularized in sessions-worktree.ts) ====================
  registerSessionWorktreeRoutes(app, ctx);

  // Modular sub-routes: Delivery (Commit/PR Draft), Arena, Failure Snapshots, Visual Verify Gate & PR Bridge
  registerSessionVisualPrRoutes(app, ctx);

  app.post('/api/turns/:turnId/abort', (c) => {
    const ok = ctx.orchestrator.abortTurn(c.req.param('turnId'));
    return c.json({ ok, activeTurns: ctx.activeTurns.list() }, ok ? 200 : 404);
  });

  app.get('/api/turns/active', (c) => {
    return c.json({ activeTurns: ctx.activeTurns.list() });
  });

  // Blackboard
  registerSessionLifecycleRoutes(app, ctx);
  registerSessionAuditRoutes(app, ctx);
  // v4.1: Plan Approval Gate, Session Task DAG & Digest-to-Ledger Distillation
  registerSessionPlanTaskRoutes(app, ctx);

  return app;
}

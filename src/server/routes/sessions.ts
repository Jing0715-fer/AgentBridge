import path from 'node:path';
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
  type BlackboardPin,
  type Session,
} from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { buildSessionBrief } from '../context/context-engine.js';
import { resolveRepoBudgetPolicy } from '../control-plane/workspace-profile.js';
import { buildAdrProposalContent, buildSessionDigest } from '../orchestrator/digest-adr.js';
import { deriveQuickTitle } from '../orchestrator/orchestrator.js';
import { executeVerificationCommand } from '../orchestrator/verification-gate.js';
import { evaluateSessionBudget } from '../telemetry/metrics-budget.js';
import { recordSessionSpan } from '../telemetry/otlp-exporter.js';
import { nowIso, uid } from '../utils/ids.js';
import { registerSessionAuditRoutes } from './sessions-audit.js';
import { registerSessionPlanTaskRoutes } from './sessions-plan-tasks.js';
import { registerSessionVisualPrRoutes } from './sessions-visual-pr.js';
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
    const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;
    try {
      const sess = ctx.orchestrator.startSession(id, {
        participants: Array.isArray(body.participants) ? body.participants : undefined,
        maxRounds: typeof body.maxRounds === 'number' ? body.maxRounds : undefined,
        cooldownSec: typeof body.cooldownSec === 'number' ? body.cooldownSec : undefined,
        goal: typeof body.goal === 'string' ? body.goal : undefined,
        debatePreset: body.debatePreset in DEBATE_PRESETS ? body.debatePreset : undefined,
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
  app.get('/api/sessions/:id/blackboard', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const brief = buildSessionBrief(ctx.store, sess);
    const ws = sess.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace;
    return c.json({
      sessionId: sess.id,
      brief,
      pinned: ctx.store.listBlackboardPins(sess.id),
      verificationRuns: ctx.store.listVerificationRuns(sess.id),
      visualVerifyRuns: ctx.store.listVisualVerifyRuns(sess.id, 10),
      failureSnapshots: ctx.store.listFailureSnapshots(sess.id, 10),
      stateTransitions: ctx.store.listStateTransitions(sess.id),
      tasks: ctx.store.listSessionTasks(sess.id),
      digest: sess.digest,
      workspaceLedger: ctx.store.listLedger(ws, 12),
      pitfalls: ws ? ctx.store.listPitfallEntries(sess.worktree?.baseRepoDir || ws, 10) : [],
    });
  });

  app.patch('/api/sessions/:id/blackboard', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;

    if (body.action === 'add' && String(body.text || '').trim()) {
      const pin: BlackboardPin = {
        id: uid('pin'),
        sessionId: sess.id,
        text: String(body.text).trim().slice(0, 320),
        kind: ['consensus', 'constraint', 'verification'].includes(body.kind) ? body.kind : 'consensus',
        by: String(body.by || 'you'),
        createdAt: nowIso(),
      };
      ctx.store.addBlackboardPin(pin);
    } else if (body.action === 'remove' && body.pinId) {
      ctx.store.removeBlackboardPin(sess.id, String(body.pinId));
    } else if (Array.isArray(body.pinned)) {
      const pins: BlackboardPin[] = body.pinned
        .filter((p: any) => p && String(p.text || '').trim())
        .map((p: any) => ({
          id: String(p.id || uid('pin')),
          sessionId: sess.id,
          text: String(p.text).trim().slice(0, 320),
          kind: ['consensus', 'constraint', 'verification'].includes(p.kind) ? p.kind : 'consensus',
          by: String(p.by || 'you'),
          createdAt: String(p.createdAt || nowIso()),
        }));
      ctx.store.replaceBlackboardPins(sess.id, pins);
    }

    sess.updatedAt = nowIso();
    ctx.store.upsertSession(sess);
    ctx.sse.broadcast('session_updated', sess);
    return c.json({
      sessionId: sess.id,
      pinned: ctx.store.listBlackboardPins(sess.id),
      brief: buildSessionBrief(ctx.store, sess),
    });
  });

  // Verification Gate
  app.post('/api/sessions/:id/verify', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;
    const command = String(body.command || '').trim();
    if (!command) return c.json({ error: '请提供要执行的本地验证命令' }, 400);

    const turnId = uid('ver_turn');
    const ctrl = ctx.activeTurns.register({
      turnId,
      sessionId: sess.id,
      agentId: 'verify-gate',
      providerId: 'shell',
      roundNumber: sess.currentRound,
      statusText: `Verify: ${command}`,
    });
    ctx.sse.broadcast('turn_started', ctx.activeTurns.list().find((t) => t.turnId === turnId));

    try {
      const run = await executeVerificationCommand({
        sessionId: sess.id,
        command,
        cwd: typeof body.cwd === 'string' ? body.cwd : null,
        sessionWorkspaceDir: sess.workspaceDir,
        config: ctx.store.getConfig(),
        timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : 45_000,
        confirmed: Boolean(body.confirmed),
        signal: ctrl.signal,
        onChunk: ({ stream, text }) => {
          ctx.sse.broadcast('verify_stream_chunk', {
            sessionId: sess.id,
            runId: turnId,
            chunk: text,
            stream,
            at: nowIso(),
          });
        },
      });

      ctx.store.addVerificationRun(run);
      const vEnd = Date.now();
      recordSessionSpan(ctx.store, {
        sessionId: sess.id,
        kind: 'verify_gate',
        name: `verify: ${command.slice(0, 48)}`,
        status: run.ok ? 'ok' : 'error',
        startMs: Math.max(0, vEnd - Math.max(1, run.durationMs || 1)),
        endMs: vEnd,
        attributes: { command: command.slice(0, 120), exitCode: run.exitCode, ok: run.ok },
      });
      ctx.orchestrator.recordTransition(sess, sess.status, `验证门禁 ${run.ok ? 'PASS' : 'FAIL'}: ${command.slice(0, 60)}`);
      const tr = ctx.store.addTrace({
        level: run.ok ? 'info' : 'warn',
        sessionId: sess.id,
        messageId: null,
        senderId: 'verify-gate',
        targetId: null,
        summary: `🧪 验证门禁 ${run.ok ? 'PASS (exit 0)' : `FAIL (exit ${run.exitCode})`} (${run.durationMs}ms): ${command}`,
      });
      ctx.sse.broadcast('trace', tr);

      if (body.postToChat !== false) {
        const outPreview = [run.stdout, run.stderr].filter(Boolean).join('\n').slice(0, 1200) || '(无输出)';
        ctx.orchestrator.createAndRouteMessage({
          channelId: sess.channelId,
          sessionId: sess.id,
          senderId: 'you',
          content: `[验证门禁 · ${run.ok ? '✅ PASS' : `❌ FAIL (exit ${run.exitCode})`}]\n命令：\`${command}\`（目录：\`${run.cwd}\`，耗时 ${run.durationMs}ms）\n\`\`\`text\n${outPreview}\n\`\`\``,
          sourceTransport: 'system-banner',
          bypassRateLimit: true,
        });
      }

      if (body.continueDiscussion && ['paused', 'idle', 'completed'].includes(sess.status)) {
        if (sess.currentRound >= sess.maxRounds) sess.maxRounds = Math.min(30, sess.currentRound + 2);
        sess.consensusVotes = [];
        ctx.store.upsertSession(sess);
        ctx.orchestrator.resumeSession(sess.id);
      }

      const refreshed = ctx.store.getSession(sess.id)!;
      ctx.sse.broadcast('session_updated', refreshed);
      return c.json({ run, session: refreshed });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    } finally {
      ctx.activeTurns.unregister(turnId);
      ctx.sse.broadcast('turn_completed', { turnId, sessionId: sess.id });
    }
  });

  // Digest, ADR & Fork
  app.post('/api/sessions/:id/digest', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const digest = buildSessionDigest(ctx.store, sess);
    ctx.sse.broadcast('session_updated', sess);
    return c.json({ digest });
  });

  app.post('/api/sessions/:id/propose-adr', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;
    const cfg = ctx.store.getConfig();
    const wsBase = sess.workspaceDir || cfg.writePolicy.defaultWorkspace || cfg.writePolicy.allowedDirs[0] || process.cwd();
    const slug = String(sess.title || 'decision').replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-').slice(0, 36) || 'decision';
    const defaultPath = path.join(wsBase, 'docs', `ADR-${nowIso().slice(0, 10)}-${slug}.md`);
    const targetPath = String(body.targetPath || defaultPath).trim();
    const adrContent = buildAdrProposalContent(ctx.store, sess);
    try {
      const proposal = ctx.writes.propose({
        targetPath,
        content: adrContent,
        kind: 'overwrite',
        requestedBy: 'orchestrator',
        sessionId: sess.id,
        reason: `由自主讨论「${sess.title}」一键生成的架构决策记录 (ADR)`,
      });
      return c.json({ proposal, targetPath: proposal.targetPath }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/fork', async (c) => {
    const src = ctx.store.getSession(c.req.param('id'));
    if (!src) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;
    const srcMsgs = ctx.store.listMessages({ sessionId: src.id, limit: 500 });
    let cutIdx = srcMsgs.length - 1;
    if (body.upToMessageId) {
      const idx = srcMsgs.findIndex((m) => m.id === body.upToMessageId);
      if (idx !== -1) cutIdx = idx;
    } else if (typeof body.upToRound === 'number') {
      let lastMatch = -1;
      srcMsgs.forEach((m, i) => {
        if (Number(m.roundNumber || 0) <= body.upToRound) lastMatch = i;
      });
      if (lastMatch !== -1) cutIdx = lastMatch;
    }

    const copiedMsgs = cutIdx >= 0 ? srcMsgs.slice(0, cutIdx + 1) : [];
    const ts = nowIso();
    const forked: Session = {
      ...src,
      id: uid('sess'),
      title: String(body.title || `${src.title} (分叉)`).trim(),
      autoTitle: false,
      debatePreset: body.debatePreset in DEBATE_PRESETS ? body.debatePreset : src.debatePreset,
      participants:
        Array.isArray(body.participants) && body.participants.length >= 1
          ? body.participants.map(String)
          : [...src.participants],
      maxRounds: Math.min(30, Math.max(2, Number(body.maxRounds) || src.maxRounds)),
      currentRound: copiedMsgs.filter((m) => m.senderId !== 'you' && m.roundNumber).length,
      status: 'idle',
      currentSpeaker: null,
      turnEpoch: 0,
      stepOnly: false,
      consecutiveErrors: 0,
      consensusVotes: [],
      consensusScores: {},
      // Strictly clear ALL provider threads (fixes legacy codexConversationId leak!)
      providerThreads: {},
      geminiConversationUrl: null,
      geminiPromptInjectedAt: null,
      agentCursors: {},
      activeBlindBatch: null,
      lastAutoVerifyFingerprint: null,
      forkedFromSessionId: src.id,
      forkedAtMessageId: copiedMsgs[copiedMsgs.length - 1]?.id ?? null,
      digest: null,
      isolationMode: 'shared',
      worktree: null,
      budgetPolicy: { ...DEFAULT_BUDGET_POLICY, ...(src.budgetPolicy || {}) },
      createdAt: ts,
      updatedAt: ts,
    };

    ctx.store.transaction(() => {
      ctx.store.upsertSession(forked);
      for (const m of copiedMsgs) {
        ctx.store.insertMessage({
          ...m,
          id: uid('msg'),
          sessionId: forked.id,
          threadId: forked.id,
          deliveries: [],
        });
      }
      for (const pin of ctx.store.listBlackboardPins(src.id)) {
        ctx.store.addBlackboardPin({ ...pin, id: uid('pin'), sessionId: forked.id });
      }
    });

    ctx.orchestrator.recordTransition(forked, 'idle', `从「${src.title}」第 ${forked.currentRound} 轮分叉创建`);
    ctx.sse.broadcast('session_created', forked);
    return c.json({ session: forked, copiedMessages: copiedMsgs.length }, 201);
  });

  // v3.5–v3.7: Replay, Blast-Radius, Checkpoints, Fork & Delivery Attestation
  registerSessionAuditRoutes(app, ctx);
  // v4.1: Plan Approval Gate, Session Task DAG & Digest-to-Ledger Distillation
  registerSessionPlanTaskRoutes(app, ctx);

  return app;
}

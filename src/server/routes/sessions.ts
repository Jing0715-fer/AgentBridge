import fs from 'node:fs';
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
import { buildPrDraftPayload, createDraftPrViaGh, formatPrFeedbackPrompt } from '../git/pr-bridge.js';
import type { WorktreeMergeStrategy } from '../git/worktree-manager.js';
import { buildAdrProposalContent, buildSessionDigest } from '../orchestrator/digest-adr.js';
import { evaluateBlastRadius, type BlastRadiusPolicy } from '../orchestrator/blast-radius-guard.js';
import {
  createSessionCheckpoint,
  listSessionCheckpoints,
  resumeSessionFromCheckpoint,
} from '../orchestrator/checkpoint.js';
import { deriveQuickTitle } from '../orchestrator/orchestrator.js';
import { startManagedPreviewServer, type ManagedPreviewHandle } from '../orchestrator/preview-server.js';
import { buildSessionReplay, renderReplayHtml } from '../orchestrator/replay-builder.js';
import {
  buildVisualVerifyMultimodalFeedback,
  executeVerificationCommand,
  executeVisualVerification,
} from '../orchestrator/verification-gate.js';
import { validateVerificationCommand } from '../security/policy.js';
import { evaluateSessionBudget } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';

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
      budgetPolicy: BudgetPolicySchema.parse({ ...DEFAULT_BUDGET_POLICY, ...(body.budgetPolicy || {}) }),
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

  app.get('/api/sessions/:id/budget', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    return c.json(evaluateSessionBudget(ctx.store, sess));
  });

  // ==================== M1: SESSION GIT WORKTREE SANDBOX ====================

  app.post('/api/sessions/:id/worktree/provision', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { baseRepoDir?: string; baseRef?: string };
    try {
      const res = await ctx.worktrees.provision(c.req.param('id'), {
        baseRepoDir: body.baseRepoDir,
        baseRef: body.baseRef,
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/sessions/:id/worktree/diff', async (c) => {
    try {
      const diff = await ctx.worktrees.getDiff(c.req.param('id'));
      return c.json(diff);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/worktree/merge', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      strategy?: WorktreeMergeStrategy;
      commitMessage?: string;
      cleanup?: boolean;
      confirmed?: boolean;
      autoCommitDirty?: boolean;
    };
    const strategy: WorktreeMergeStrategy =
      body.strategy === 'cherry_pick' || body.strategy === 'ff_only' ? body.strategy : 'squash';
    try {
      const res = await ctx.worktrees.merge(c.req.param('id'), {
        strategy,
        commitMessage: body.commitMessage,
        cleanup: body.cleanup,
        confirmed: Boolean(body.confirmed),
        autoCommitDirty: body.autoCommitDirty,
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/sessions/:id/worktree', async (c) => {
    const deleteBranch = c.req.query('deleteBranch') === 'true' || c.req.query('deleteBranch') === '1';
    const status = c.req.query('status') === 'abandoned' ? 'abandoned' : 'removed';
    try {
      const res = await ctx.worktrees.remove(c.req.param('id'), { deleteBranch, status });
      return c.json(res);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // ==================== M2: GREEN-LIGHT DELIVERY (VERIFY -> COMMIT / PR DRAFT) ====================

  app.post('/api/sessions/:id/deliver/preview', async (c) => {
    try {
      const preview = await ctx.delivery.preview(c.req.param('id'));
      return c.json(preview);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/deliver/commit', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      message?: string;
      files?: string[];
      allowUnverified?: boolean;
    };
    try {
      const res = await ctx.delivery.commit(c.req.param('id'), body);
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/deliver/pr-draft', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      body?: string;
      baseBranch?: string;
      allowUnverified?: boolean;
      confirmed?: boolean;
    };
    try {
      const res = await ctx.delivery.createPrDraft(c.req.param('id'), body);
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // ==================== v3.2: FAILURE SNAPSHOTS & FORK-FROM-FAILURE ====================

  app.get('/api/sessions/:id/failure-snapshots', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const limit = Number(c.req.query('limit') || 20);
    return c.json({ snapshots: ctx.store.listFailureSnapshots(sess.id, limit) });
  });

  app.post('/api/sessions/:id/fork-from-failure', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      snapshotId?: string;
      title?: string;
      isolationMode?: 'shared' | 'git_worktree';
      autoStart?: boolean;
    };

    const snap = body.snapshotId
      ? ctx.store.getFailureSnapshot(body.snapshotId)
      : ctx.store.listFailureSnapshots(sess.id, 1)[0] || null;
    if (!snap || snap.sessionId !== sess.id) {
      return c.json({ error: '未找到该会话对应的失败现场快照' }, 404);
    }

    const baseRepoDir = sess.worktree?.baseRepoDir || sess.workspaceDir;
    const isolationMode = body.isolationMode ?? (baseRepoDir ? 'git_worktree' : 'shared');
    const ts = nowIso();
    const forkedTitle =
      (body.title || '').trim() || `[失败回放 · R${snap.round}] ${sess.title}`.slice(0, 64);

    const replayGoal = [
      `从会话 ${sess.id} 第 ${snap.round} 轮失败现场快照 (${snap.id}) 分叉重试。`,
      `原始目标：${sess.goal || sess.title}`,
      `失败原因：${snap.reason} (sig=${snap.errorSignature})`,
      snap.gitHead ? `基线提交：${snap.gitHead}` : '',
      snap.errorExcerpt ? `失败摘录：\n${snap.errorExcerpt.slice(0, 900)}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    let forked: Session = {
      ...sess,
      id: uid('sess'),
      title: forkedTitle,
      autoTitle: false,
      goal: replayGoal,
      workspaceDir: baseRepoDir,
      silentContract: true,
      requireVerifyBeforeConsensus: Boolean(sess.autoVerifyCmd),
      currentRound: 0,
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
      forkedFromSessionId: sess.id,
      forkedAtMessageId: null,
      digest: null,
      isolationMode,
      worktree: null,
      createdAt: ts,
      updatedAt: ts,
    };

    ctx.store.upsertSession(forked);
    ctx.sse.broadcast('session_created', forked);

    let worktreeProvisioned = false;
    if (isolationMode === 'git_worktree' && baseRepoDir) {
      try {
        const prov = await ctx.worktrees.provision(forked.id, {
          baseRepoDir,
          baseRef: snap.gitHead || undefined,
        });
        forked = prov.session;
        worktreeProvisioned = true;
      } catch {
        // Non-git workspace or unavailable ref: keep shared workspace fallback
      }
    }

    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: forked.id,
      messageId: null,
      senderId: 'replay',
      targetId: snap.id,
      summary: `已从失败快照 ${snap.id} 分叉新会话 ${forked.id} (worktree=${worktreeProvisioned})`,
    });
    ctx.sse.broadcast('trace', tr);

    if (body.autoStart) {
      try {
        ctx.orchestrator.startSession(forked.id);
      } catch {}
    }

    return c.json({ session: forked, snapshot: snap, worktreeProvisioned }, 201);
  });

  // ==================== v3.2: PLAYWRIGHT VISUAL VERIFY GATE ====================

  app.get('/api/sessions/:id/visual-verify', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const limit = Number(c.req.query('limit') || 15);
    return c.json({ runs: ctx.store.listVisualVerifyRuns(sess.id, limit) });
  });

  app.post('/api/sessions/:id/visual-verify', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      url?: string;
      viewportWidth?: number;
      viewportHeight?: number;
      assertSelectors?: string[];
      maskSelectors?: string[];
      previewCmd?: string;
      previewReadyTimeoutMs?: number;
      confirmed?: boolean;
      forbidConsoleErrors?: boolean;
      forbidHorizontalOverflow?: boolean;
      compareBaseline?: boolean;
      diffThreshold?: number;
      waitAfterLoadMs?: number;
      timeoutMs?: number;
      pythonBin?: string;
      postToTimeline?: boolean;
    };
    const rawUrl = (body.url || sess.visualVerify?.url || '').trim();
    const previewCmd = (body.previewCmd ?? sess.visualVerify?.previewCmd ?? '').trim();
    if (!rawUrl) return c.json({ error: '请提供要验收的本机页面地址' }, 400);

    let previewHandle: ManagedPreviewHandle | null = null;
    let effectiveUrl = rawUrl;
    try {
      if (previewCmd) {
        const check = validateVerificationCommand(ctx.store.getConfig(), previewCmd, {
          allowConfirmedNonAllowlist: Boolean(body.confirmed),
        });
        if (!check.ok) return c.json({ error: check.error }, 403);
        const cwd =
          sess.worktree?.worktreePath || sess.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace;
        previewHandle = await startManagedPreviewServer({
          sessionId: sess.id,
          cwd,
          previewCmd,
          urlTemplate: rawUrl,
          readyTimeoutMs: body.previewReadyTimeoutMs ?? sess.visualVerify?.previewReadyTimeoutMs ?? 12_000,
        });
        effectiveUrl = previewHandle.url;
      }

      const effectiveWidth = body.viewportWidth ?? sess.visualVerify?.viewportWidth ?? 1440;
      const effectiveHeight = body.viewportHeight ?? sess.visualVerify?.viewportHeight ?? 900;
      const compareBaseline = body.compareBaseline ?? sess.visualVerify?.compareBaseline ?? true;
      const pinnedId = sess.visualVerify?.pinnedBaselineRunId || null;
      const pinned = pinnedId ? ctx.store.getVisualVerifyRun(pinnedId) : null;
      const baseline = compareBaseline
        ? pinned && pinned.sessionId === sess.id && pinned.screenshotPath
          ? pinned
          : ctx.store.findLatestPassVisualVerifyRun(sess.id, effectiveUrl, effectiveWidth, effectiveHeight)
        : null;

      const vRun = await executeVisualVerification({
        sessionId: sess.id,
        dataDir: ctx.store.dataDir,
        baselineRunId: baseline?.id ?? null,
        baselinePath: baseline?.screenshotPath ?? null,
        config: {
          ...(sess.visualVerify || {}),
          ...body,
          enabled: true,
          url: effectiveUrl,
          viewportWidth: effectiveWidth,
          viewportHeight: effectiveHeight,
          compareBaseline,
        },
      });
      ctx.store.addVisualVerifyRun(vRun);
      ctx.sse.broadcast('visual_verify_completed', vRun);

      if (body.postToTimeline !== false) {
        ctx.orchestrator.createAndRouteMessage({
          channelId: sess.channelId,
          sessionId: sess.id,
          senderId: 'you',
          content: buildVisualVerifyMultimodalFeedback(vRun),
          sourceTransport: 'system-banner',
          bypassRateLimit: true,
        });
      }

      return c.json(vRun, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    } finally {
      if (previewHandle) {
        await previewHandle.dispose();
      }
    }
  });

  // v3.4: Pin a visual verify run as the session's golden baseline
  app.post('/api/sessions/:id/visual-verify/:runId/baseline', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const run = ctx.store.getVisualVerifyRun(c.req.param('runId'));
    if (!run || run.sessionId !== sess.id || !run.screenshotPath) {
      return c.json({ error: 'Visual verify run or screenshot not found' }, 404);
    }
    sess.visualVerify = VisualVerifyConfigSchema.parse({
      ...(sess.visualVerify || {}),
      enabled: true,
      url: sess.visualVerify?.url || run.url,
      viewportWidth: run.viewport.width,
      viewportHeight: run.viewport.height,
      pinnedBaselineRunId: run.id,
    });
    sess.updatedAt = nowIso();
    ctx.store.upsertSession(sess);
    ctx.sse.broadcast('session_updated', sess);
    return c.json({ ok: true, pinnedBaselineRunId: run.id, session: sess });
  });

  // v3.4: PR-Native Draft PR preview/creation & PR feedback ingestion
  app.post('/api/sessions/:id/pr/draft', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { baseBranch?: string; apply?: boolean };
    const draft = buildPrDraftPayload({
      session: sess,
      verifications: ctx.store.listVerificationRuns(sess.id, 10),
      visualRuns: ctx.store.listVisualVerifyRuns(sess.id, 10),
      baseBranch: body.baseBranch,
    });
    if (!body.apply) {
      return c.json({ ok: true, applied: false, draft });
    }
    const repoDir = sess.worktree?.baseRepoDir || sess.workspaceDir;
    if (!repoDir) return c.json({ error: '当前会话未绑定 Git 仓库路径' }, 400);
    const res = await createDraftPrViaGh({ repoDir, payload: draft });
    return c.json({ ok: res.ok, applied: true, prUrl: res.prUrl, output: res.output, draft }, res.ok ? 201 : 400);
  });

  app.post('/api/sessions/:id/pr/ingest-feedback', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => null)) as {
      prNumber?: number | string;
      source?: 'review_comment' | 'ci_failure' | 'pr_review';
      author?: string;
      checkName?: string;
      comments?: Array<{ path?: string; line?: number; body: string }>;
    } | null;
    if (!body || !Array.isArray(body.comments) || body.comments.length === 0) {
      return c.json({ error: '请提供至少一条 PR 评审或 CI 失败反馈 (comments)' }, 400);
    }
    const prompt = formatPrFeedbackPrompt({
      prNumber: body.prNumber,
      source: body.source,
      author: body.author,
      checkName: body.checkName,
      comments: body.comments,
    });
    const msg = ctx.orchestrator.createAndRouteMessage({
      channelId: sess.channelId,
      sessionId: sess.id,
      senderId: 'you',
      content: prompt,
      sourceTransport: 'system-banner',
      bypassRateLimit: true,
    });
    return c.json({ ok: true, messageId: msg.id, prompt }, 201);
  });

  app.get('/api/sessions/:id/visual-verify/:runId/screenshot', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const run = ctx.store.getVisualVerifyRun(c.req.param('runId'));
    if (!run || run.sessionId !== sess.id || !run.screenshotPath) {
      return c.json({ error: 'Visual verify screenshot not found' }, 404);
    }
    const artifactsRoot = path.resolve(ctx.store.dataDir, 'visual-artifacts');
    const resolved = path.resolve(run.screenshotPath);
    if (!resolved.startsWith(artifactsRoot + path.sep) || !fs.existsSync(resolved)) {
      return c.json({ error: 'Screenshot file unavailable' }, 404);
    }
    const buf = fs.readFileSync(resolved);
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.get('/api/sessions/:id/visual-verify/:runId/diff', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const run = ctx.store.getVisualVerifyRun(c.req.param('runId'));
    if (!run || run.sessionId !== sess.id || !run.diffPath) {
      return c.json({ error: 'Visual verify diff image not found' }, 404);
    }
    const artifactsRoot = path.resolve(ctx.store.dataDir, 'visual-artifacts');
    const resolved = path.resolve(run.diffPath);
    if (!resolved.startsWith(artifactsRoot + path.sep) || !fs.existsSync(resolved)) {
      return c.json({ error: 'Diff image file unavailable' }, 404);
    }
    const buf = fs.readFileSync(resolved);
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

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

  app.post('/api/sessions/:id/arena', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;
    try {
      const result = await ctx.arenas.createArena(c.req.param('id'), {
        labelA: body.labelA,
        labelB: body.labelB,
        presetA: body.presetA,
        presetB: body.presetB,
        executionEngine: body.executionEngine,
        isolateWorktrees: Boolean(body.isolateWorktrees),
      });
      return c.json(result, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // v3.5: Session Replay Timeline (JSON & zero-dependency offline HTML export)
  app.get('/api/sessions/:id/replay', (c) => {
    const report = buildSessionReplay(ctx.store, c.req.param('id'));
    if (!report) return c.json({ error: 'Session not found' }, 404);
    return c.json(report);
  });

  app.get('/api/sessions/:id/replay.html', (c) => {
    const report = buildSessionReplay(ctx.store, c.req.param('id'));
    if (!report) return c.text('Session not found', 404);
    c.header('Content-Type', 'text/html; charset=utf-8');
    return c.body(renderReplayHtml(report));
  });

  // v3.5: Pre-Commit Blast-Radius & Anti-Tampering Guard
  app.post('/api/sessions/:id/blast-radius-check', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      changedFiles?: string[];
      diffText?: string;
      policy?: BlastRadiusPolicy;
    };

    let changedFiles = Array.isArray(body.changedFiles) ? body.changedFiles.map(String) : [];
    let diffText = typeof body.diffText === 'string' ? body.diffText : '';

    if (changedFiles.length === 0 && !diffText && sess.worktree) {
      try {
        const diff = await ctx.worktrees.getDiff(sess.id);
        changedFiles = diff.files.map((f) => f.path);
        diffText = diff.diffText || '';
      } catch {
        // fallback to empty diff if worktree not active
      }
    }

    const evaluation = evaluateBlastRadius({
      changedFiles,
      diffText,
      policy: body.policy,
    });
    return c.json(evaluation, evaluation.ok ? 200 : 422);
  });

  // v3.6: Session Checkpoint & Deterministic Resume State Machine
  app.post('/api/sessions/:id/checkpoint', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { label?: string };
    const cp = createSessionCheckpoint(ctx.store, c.req.param('id'), body.label);
    if (!cp) return c.json({ error: 'Session not found' }, 404);
    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: cp.sessionId,
      messageId: null,
      senderId: 'checkpoint',
      targetId: cp.id,
      summary: `已保存断点检查点 ${cp.id} (Round ${cp.round}${cp.gitHead ? ` · ${cp.gitHead.slice(0, 7)}` : ''})`,
    });
    ctx.sse.broadcast('trace', tr);
    return c.json(cp, 201);
  });

  app.get('/api/sessions/:id/checkpoints', (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    return c.json({ checkpoints: listSessionCheckpoints(ctx.store, sess.id) });
  });

  app.post('/api/sessions/:id/resume-checkpoint', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { checkpointId?: string };
    const resumed = resumeSessionFromCheckpoint(ctx.store, c.req.param('id'), body.checkpointId);
    if (!resumed) return c.json({ error: '未找到可恢复的会话或检查点' }, 404);
    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: resumed.session.id,
      messageId: null,
      senderId: 'checkpoint',
      targetId: resumed.checkpoint.id,
      summary: `已从检查点 ${resumed.checkpoint.id} 恢复会话 (Round ${resumed.checkpoint.round})`,
    });
    ctx.sse.broadcast('trace', tr);
    ctx.sse.broadcast('session_updated', resumed.session);
    return c.json({ ok: true, ...resumed });
  });

  return app;
}

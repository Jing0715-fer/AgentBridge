import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import { VisualVerifyConfigSchema, type Session } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { buildPrDraftPayload, createDraftPrViaGh, formatPrFeedbackPrompt } from '../git/pr-bridge.js';
import { startManagedPreviewServer, type ManagedPreviewHandle } from '../orchestrator/preview-server.js';
import {
  buildVisualVerifyMultimodalFeedback,
  executeVisualVerification,
} from '../orchestrator/verification-gate.js';
import { validateVerificationCommand } from '../security/policy.js';
import { nowIso, uid } from '../utils/ids.js';

export function registerSessionVisualPrRoutes(app: Hono, ctx: AppContext): void {
  // ==================== M2: GREEN-LIGHT DELIVERY & ARENA ====================
  app.post('/api/sessions/:id/deliver/preview', async (c) => {
    try {
      return c.json(await ctx.delivery.preview(c.req.param('id')));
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
      return c.json(await ctx.delivery.commit(c.req.param('id'), body), 201);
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
      return c.json(await ctx.delivery.createPrDraft(c.req.param('id'), body), 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/sessions/:id/arena', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as NonNullable<Parameters<typeof ctx.arenas.createArena>[1]>;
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

  const serveVisualPng = (sessionId: string, runId: string, kind: 'screenshot' | 'diff') => {
    const sess = ctx.store.getSession(sessionId);
    if (!sess) return null;
    const run = ctx.store.getVisualVerifyRun(runId);
    const filePath = kind === 'screenshot' ? run?.screenshotPath : run?.diffPath;
    if (!run || run.sessionId !== sess.id || !filePath) return null;
    const artifactsRoot = path.resolve(ctx.store.dataDir, 'visual-artifacts');
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(artifactsRoot + path.sep) || !fs.existsSync(resolved)) return null;
    return fs.readFileSync(resolved);
  };

  app.get('/api/sessions/:id/visual-verify/:runId/screenshot', (c) => {
    const buf = serveVisualPng(c.req.param('id'), c.req.param('runId'), 'screenshot');
    if (!buf) return c.json({ error: 'Visual verify screenshot not found' }, 404);
    return new Response(buf, {
      status: 200,
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' },
    });
  });

  app.get('/api/sessions/:id/visual-verify/:runId/diff', (c) => {
    const buf = serveVisualPng(c.req.param('id'), c.req.param('runId'), 'diff');
    if (!buf) return c.json({ error: 'Visual verify diff image not found' }, 404);
    return new Response(buf, {
      status: 200,
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' },
    });
  });
}

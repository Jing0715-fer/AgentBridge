import type { Hono } from 'hono';
import type { AppContext } from '../app-context.js';
import { compactSessionContext, getLatestSessionCompaction, listSessionCompactions } from '../context/context-compactor.js';
import { buildAgentContextPack } from '../context/context-engine.js';
import { resolveRepoBlastRadiusPolicy } from '../control-plane/workspace-profile.js';
import { evaluateBlastRadius, type BlastRadiusPolicy } from '../orchestrator/blast-radius-guard.js';
import {
  createSessionCheckpoint,
  forkSessionFromCheckpoint,
  listSessionCheckpoints,
  resumeSessionFromCheckpoint,
} from '../orchestrator/checkpoint.js';
import { buildDeliveryAttestation, formatAttestationMarkdown } from '../orchestrator/delivery-attestation.js';
import { buildSessionReplay, renderReplayHtml } from '../orchestrator/replay-builder.js';

export function registerSessionAuditRoutes(app: Hono, ctx: AppContext): void {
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

    const effectivePolicy = resolveRepoBlastRadiusPolicy(sess.workspaceDir, body.policy);
    const evaluation = evaluateBlastRadius({
      changedFiles,
      diffText,
      policy: effectivePolicy,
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

  // v3.7: Fork a new parallel session branch from a saved checkpoint
  app.post('/api/sessions/:id/fork-checkpoint', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { checkpointId?: string; title?: string };
    const forked = forkSessionFromCheckpoint(ctx.store, c.req.param('id'), body.checkpointId, body.title);
    if (!forked) return c.json({ error: '未找到可分叉的会话或检查点' }, 404);
    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: forked.forkedSession.id,
      messageId: null,
      senderId: 'checkpoint',
      targetId: forked.checkpoint.id,
      summary: `已从检查点 ${forked.checkpoint.id} Fork 新会话 ${forked.forkedSession.title}`,
    });
    ctx.sse.broadcast('trace', tr);
    ctx.sse.broadcast('session_created', forked.forkedSession);
    return c.json({ ok: true, ...forked }, 201);
  });

  // v3.7: Tamper-evident SHA-256 Delivery Attestation Manifest
  app.get('/api/sessions/:id/attestation', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    let changedFiles: string[] | undefined;
    let diffText: string | undefined;
    if (sess.worktree) {
      try {
        const diff = await ctx.worktrees.getDiff(sess.id);
        changedFiles = diff.files.map((f) => f.path);
        diffText = diff.diffText || '';
      } catch {
        // ignore if worktree unavailable
      }
    }
    const manifest = buildDeliveryAttestation(ctx.store, sess.id, { changedFiles, diffText });
    if (!manifest) return c.json({ error: 'Session not found' }, 404);
    return c.json(manifest);
  });

  // v3.8: Markdown PR Comment Attestation Summary
  app.get('/api/sessions/:id/attestation.md', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.text('Session not found', 404);
    let changedFiles: string[] | undefined;
    let diffText: string | undefined;
    if (sess.worktree) {
      try {
        const diff = await ctx.worktrees.getDiff(sess.id);
        changedFiles = diff.files.map((f) => f.path);
        diffText = diff.diffText || '';
      } catch {
        // ignore if worktree unavailable
      }
    }
    const manifest = buildDeliveryAttestation(ctx.store, sess.id, { changedFiles, diffText });
    if (!manifest) return c.text('Session not found', 404);
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    return c.body(formatAttestationMarkdown(manifest));
  });

  // v4.4 M24: Context X-Ray 7-Layer Budget Inspector & Hybrid Rolling Compaction
  app.get('/api/sessions/:id/context-xray', async (c) => {
    const sess = ctx.store.getSession(c.req.param('id'));
    if (!sess) return c.json({ error: 'Session not found' }, 404);
    const agentId = (c.req.query('agentId') || 'codex').trim().toLowerCase();
    const msgs = ctx.store.listMessages({ sessionId: sess.id, limit: 300 });
    const pack = await buildAgentContextPack(ctx.store, agentId, sess, msgs[msgs.length - 1] ?? null, { isStateful: false });
    const latestCompaction = pack.compaction || getLatestSessionCompaction(ctx.store, sess.id);
    const savingPct =
      pack.stats.estimatedFullChars > 0
        ? Math.max(0, Math.round(((pack.stats.estimatedFullChars - pack.stats.contextChars) / pack.stats.estimatedFullChars) * 100))
        : 0;
    return c.json({
      sessionId: sess.id,
      agentId,
      mode: pack.mode,
      contextChars: pack.stats.contextChars,
      estimatedTokens: Math.max(0, Math.ceil(pack.stats.contextChars / 3.2)),
      estimatedFullChars: pack.stats.estimatedFullChars,
      savingPct,
      foldedBlocks: pack.stats.foldedBlocks,
      includedCount: pack.stats.includedCount,
      totalSessionMessages: pack.stats.totalSessionMessages,
      breakdown: pack.breakdown,
      latestCompaction,
      compactions: listSessionCompactions(ctx.store, sess.id, 5),
    });
  });

  app.post('/api/sessions/:id/compact', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { useModelPool?: boolean; keepRecentCount?: number };
    try {
      const res = await compactSessionContext({
        store: ctx.store,
        sessionId: c.req.param('id'),
        useModelPool: Boolean(body.useModelPool),
        keepRecentCount: body.keepRecentCount,
        modelPool: ctx.modelPool,
        providers: ctx.providers,
      });
      const tr = ctx.store.addTrace({
        level: 'info',
        sessionId: c.req.param('id'),
        messageId: null,
        senderId: 'context-compactor',
        targetId: res.snapshot.id,
        summary: `已生成滚动压缩快照 (${res.snapshot.mode})：覆盖 ${res.snapshot.messageCount} 条消息，节省 ${res.savedPct}%`,
      });
      ctx.sse.broadcast('trace', tr);
      return c.json({ ok: true, ...res }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '压缩失败';
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });
}

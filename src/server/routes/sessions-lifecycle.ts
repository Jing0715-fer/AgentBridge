import path from 'node:path';
import type { Hono } from 'hono';
import { DEBATE_PRESETS } from '../../shared/constants.js';
import { DEFAULT_BUDGET_POLICY, type BlackboardPin, type Session } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { buildSessionBrief } from '../context/context-engine.js';
import { buildAdrProposalContent, buildSessionDigest } from '../orchestrator/digest-adr.js';
import { executeVerificationCommand } from '../orchestrator/verification-gate.js';
import { recordSessionSpan } from '../telemetry/otlp-exporter.js';
import { nowIso, uid } from '../utils/ids.js';

export function registerSessionLifecycleRoutes(app: Hono, ctx: AppContext): void {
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
    const body = (await c.req.json().catch(() => ({}))) as {
      action?: string;
      text?: string;
      kind?: BlackboardPin['kind'];
      by?: string;
      pinId?: string;
      pinned?: Array<{ id?: string; text?: string; kind?: BlackboardPin['kind']; by?: string; createdAt?: string }>;
    };

    const validKinds = new Set<BlackboardPin['kind']>(['consensus', 'constraint', 'verification']);
    if (body.action === 'add' && String(body.text || '').trim()) {
      const pin: BlackboardPin = {
        id: uid('pin'),
        sessionId: sess.id,
        text: String(body.text).trim().slice(0, 320),
        kind: body.kind && validKinds.has(body.kind) ? body.kind : 'consensus',
        by: String(body.by || 'you'),
        createdAt: nowIso(),
      };
      ctx.store.addBlackboardPin(pin);
    } else if (body.action === 'remove' && body.pinId) {
      ctx.store.removeBlackboardPin(sess.id, String(body.pinId));
    } else if (Array.isArray(body.pinned)) {
      const pins: BlackboardPin[] = body.pinned
        .filter((p) => p && String(p.text || '').trim())
        .map((p) => ({
          id: String(p.id || uid('pin')),
          sessionId: sess.id,
          text: String(p.text).trim().slice(0, 320),
          kind: p.kind && validKinds.has(p.kind) ? p.kind : 'consensus',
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
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
    const body = (await c.req.json().catch(() => ({}))) as {
      upToMessageId?: string;
      upToRound?: number;
      title?: string;
      maxRounds?: number;
      debatePreset?: keyof typeof DEBATE_PRESETS;
      participants?: string[];
    };
    const srcMsgs = ctx.store.listMessages({ sessionId: src.id, limit: 500 });
    let cutIdx = srcMsgs.length - 1;
    if (body.upToMessageId) {
      const idx = srcMsgs.findIndex((m) => m.id === body.upToMessageId);
      if (idx !== -1) cutIdx = idx;
    } else if (typeof body.upToRound === 'number') {
      const limitRound = body.upToRound;
      let lastMatch = -1;
      srcMsgs.forEach((m, i) => {
        if (Number(m.roundNumber || 0) <= limitRound) lastMatch = i;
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
      debatePreset: body.debatePreset && body.debatePreset in DEBATE_PRESETS ? body.debatePreset : src.debatePreset,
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
}

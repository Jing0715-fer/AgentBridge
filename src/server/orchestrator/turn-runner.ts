import type { Message, Session } from '../../shared/schemas.js';
import { getGitDiffContext, getGitWorkspaceContext } from '../git/git-context.js';
import type { ActiveTurnRegistry } from '../runners/process-runner.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { dispatchOutboundEvent } from '../control-plane/outbound-webhook.js';
import { evaluateSessionBudget, recommendParetoProvider } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import { computeVerifyErrorSignature, type AutoVerifyController } from './auto-verify-controller.js';
import { createSessionCheckpoint, resumeSessionFromCheckpoint } from './checkpoint.js';
import { parseOrchestrationDirectives } from './directive-parser.js';
import { buildSessionDigest } from './digest-adr.js';
import { recordStateTransition } from './state-machine.js';
import type { OrchestrationStrategy } from './strategies/types.js';
import { buildVisualVerifyMultimodalFeedback, executeVisualVerification } from './verification-gate.js';

const BLIND_BATCH_TIMEOUT_MS = 10 * 60 * 1000;

export interface TurnRunnerDeps {
  store: AgentBridgeStore;
  activeTurns: ActiveTurnRegistry;
  sse: SseBroker;
  autoVerify: AutoVerifyController;
  selectStrategy: (sess: Session) => OrchestrationStrategy;
  createAndRouteMessage: (input: {
    channelId?: string;
    sessionId?: string | null;
    senderId?: string;
    content: string;
    roundNumber?: number | null;
    sourceTransport?: string;
    bypassRateLimit?: boolean;
    expectedEpoch?: number;
  }) => Message;
  pauseSession: (sessionId: string, reason?: string) => Session;
}

export class SessionTurnRunner {
  private readonly sessionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly blindTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failoverAttemptedEpoch = new Map<string, number>();

  constructor(private readonly deps: TurnRunnerDeps) {}

  clearAllTimers(): void {
    for (const t of this.sessionTimers.values()) clearTimeout(t);
    this.sessionTimers.clear();
    for (const t of this.blindTimers.values()) clearTimeout(t);
    this.blindTimers.clear();
  }

  clearSessionTimers(sessionId: string): void {
    const t = this.sessionTimers.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.sessionTimers.delete(sessionId);
    }
    const bt = this.blindTimers.get(sessionId);
    if (bt) {
      clearTimeout(bt);
      this.blindTimers.delete(sessionId);
    }
  }

  scheduleNextTurn(sessionId: string, expectedEpoch: number, delayMs?: number, forcedSpeaker?: string): void {
    this.clearSessionTimers(sessionId);
    const sess = this.deps.store.getSession(sessionId);
    if (!sess || sess.status !== 'running' || sess.turnEpoch !== expectedEpoch) return;
    const ms = delayMs ?? Math.max(500, sess.cooldownSec * 1000);
    const timer = setTimeout(() => {
      this.sessionTimers.delete(sessionId);
      void this.executeSessionTurn(sessionId, expectedEpoch, forcedSpeaker);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    this.sessionTimers.set(sessionId, timer);
  }

  async executeSessionTurn(sessionId: string, expectedEpoch: number, forcedSpeaker?: string): Promise<void> {
    const { store, sse, selectStrategy, createAndRouteMessage, pauseSession } = this.deps;
    const sess = store.getSession(sessionId);
    if (!sess || sess.status !== 'running' || sess.turnEpoch !== expectedEpoch) return;

    // M3 Hard Budget Circuit Breaker
    const budget = evaluateSessionBudget(store, sess);
    if (!budget.ok) {
      const detail = budget.exceededReasons.join('；');
      this.clearSessionTimers(sess.id);
      recordStateTransition(store, sess, 'paused', 'budget_exceeded');
      sess.status = 'paused';
      sess.stepOnly = false;
      sess.turnEpoch += 1;
      sess.updatedAt = nowIso();
      store.upsertSession(sess);
      sse.broadcast('budget_exceeded', { sessionId: sess.id, ...budget, at: nowIso() });
      sse.broadcast('session_updated', sess);
      const tr = store.addTrace({
        level: 'warn',
        sessionId: sess.id,
        messageId: null,
        senderId: 'budget-guard',
        targetId: null,
        summary: `预算硬熔断已暂停会话：${detail}`,
      });
      sse.broadcast('trace', tr);
      void dispatchOutboundEvent(store, 'budget.exceeded', {
        sessionId: sess.id,
        title: sess.title,
        exceededReasons: budget.exceededReasons,
        usage: budget.usage,
      }).catch(() => {});
      createAndRouteMessage({
        channelId: sess.channelId,
        sessionId: sess.id,
        senderId: 'you',
        content: `[预算硬熔断 · 已自动暂停]\n${detail}\n如需继续，请在会话配置中调高预算上限后点击恢复。`,
        sourceTransport: 'system-banner',
        bypassRateLimit: true,
      });
      return;
    }

    const participants = sess.participants.filter((p) => p !== 'you');
    const nextRound = sess.currentRound + 1;
    const quorum = Math.max(1, Math.min(2, participants.length));

    // v3.7: Automatic pre-turn checkpoint for deterministic crash/regression rollback
    if (nextRound === 1 || Boolean(sess.autoVerifyCmd) || nextRound % 2 === 0) {
      try {
        createSessionCheckpoint(store, sess.id, `auto-round-${nextRound}`);
      } catch {
        // non-blocking auto checkpoint
      }
    }

    // v3.7: Live Pareto provider auto-routing for dynamic_router sessions
    let recommendedSpeaker: string | undefined;
    if (sess.executionEngine === 'dynamic_router' && !forcedSpeaker && participants.length > 1) {
      try {
        const agents = store.listAgents();
        const participantAgents = participants
          .map((handle) => ({ handle, agent: agents.find((a) => a.handle === handle || a.id === handle) }))
          .filter((x) => Boolean(x.agent));
        const candidateProviders = participantAgents.map((x) => x.agent!.providerId);
        if (candidateProviders.length > 0) {
          const rec = recommendParetoProvider(store, candidateProviders);
          const matched = participantAgents.find((x) => x.agent!.providerId === rec.recommendedProviderId);
          if (matched) recommendedSpeaker = matched.handle;
        }
      } catch {
        // fallback to default round-robin order
      }
    }

    const decision = selectStrategy(sess).planNextTurn({
      session: sess,
      participants,
      nextRound,
      quorum,
      forcedSpeaker,
      recommendedSpeaker,
    });

    if (decision.action === 'finalize') {
      this.finalizeSession(sess, decision.reason);
      return;
    }
    if (decision.action === 'pause') {
      pauseSession(sess.id, decision.reason);
      return;
    }

    if (decision.action === 'dispatch_parallel' && decision.speakers && decision.speakers.length >= 2) {
      const batchId = uid('blind');
      sess.activeBlindBatch = {
        id: batchId,
        round: nextRound,
        expected: [...decision.speakers],
        received: [],
        failed: [],
        startedAt: nowIso(),
        completedAt: null,
      };
      sess.status = 'waiting_agent';
      sess.currentSpeaker = null;
      sess.updatedAt = nowIso();
      store.upsertSession(sess);
      sse.broadcast('session_updated', sess);

      const bt = setTimeout(() => {
        this.blindTimers.delete(sess.id);
        const latest = store.getSession(sess.id);
        if (!latest || latest.turnEpoch !== expectedEpoch || latest.activeBlindBatch?.id !== batchId) return;
        for (const p of latest.activeBlindBatch.expected) {
          if (!latest.activeBlindBatch.received.includes(p) && !latest.activeBlindBatch.failed.includes(p)) {
            latest.activeBlindBatch.failed.push(p);
          }
        }
        this.completeBlindBatch(latest, expectedEpoch);
      }, BLIND_BATCH_TIMEOUT_MS);
      if (typeof bt.unref === 'function') bt.unref();
      this.blindTimers.set(sess.id, bt);

      for (const p of decision.speakers) {
        createAndRouteMessage({
          channelId: sess.channelId,
          sessionId: sess.id,
          senderId: 'you',
          content: decision.promptBySpeaker?.[p] || `@${p} 请独立作答`,
          roundNumber: nextRound,
          sourceTransport: 'orchestrator-blind',
          bypassRateLimit: true,
          expectedEpoch,
        });
      }
      return;
    }

    const speaker = decision.speakers?.[0] || participants[(nextRound - 1) % participants.length]!;
    if (sess.executionEngine === 'sandbox') {
      sess.currentSpeaker = speaker;
      sess.status = 'waiting_agent';
      sess.updatedAt = nowIso();
      store.upsertSession(sess);
      createAndRouteMessage({
        channelId: sess.channelId,
        sessionId: sess.id,
        senderId: speaker,
        content: `[沙箱演示 · 第 ${nextRound}/${sess.maxRounds} 轮] @${speaker} 已完成对「${sess.goal || sess.title}」的阶段评估。${nextRound >= sess.maxRounds ? '\n[CONSENSUS]' : ''}`,
        roundNumber: nextRound,
        sourceTransport: 'sandbox',
        bypassRateLimit: true,
        expectedEpoch,
      });
      return;
    }

    sess.currentSpeaker = speaker;
    sess.status = 'waiting_agent';
    sess.updatedAt = nowIso();
    store.upsertSession(sess);
    sse.broadcast('session_updated', sess);

    createAndRouteMessage({
      channelId: sess.channelId,
      sessionId: sess.id,
      senderId: 'you',
      content: decision.promptBySpeaker?.[speaker] || `@${speaker} 请推进当前议题`,
      roundNumber: nextRound,
      sourceTransport: 'orchestrator',
      bypassRateLimit: true,
      expectedEpoch,
    });
  }

  completeBlindBatch(sess: Session, expectedEpoch: number): void {
    const { store, sse } = this.deps;
    const bt = this.blindTimers.get(sess.id);
    if (bt) {
      clearTimeout(bt);
      this.blindTimers.delete(sess.id);
    }
    if (sess.turnEpoch !== expectedEpoch) return;
    sess.activeBlindBatch = null;
    sess.currentRound += 1;
    sess.updatedAt = nowIso();

    if (sess.stepOnly) {
      recordStateTransition(store, sess, 'paused', '并行盲审单步完成');
      sess.status = 'paused';
      sess.stepOnly = false;
      store.upsertSession(sess);
      sse.broadcast('session_updated', sess);
      return;
    }
    if (sess.currentRound >= sess.maxRounds) {
      this.finalizeSession(sess, '并行盲审达到轮数上限');
      return;
    }

    recordStateTransition(store, sess, 'running', '并行盲审首轮集齐，进入交叉综合裁决');
    sess.status = 'running';
    store.upsertSession(sess);
    sse.broadcast('session_updated', sess);
    this.scheduleNextTurn(sess.id, expectedEpoch);
  }

  finalizeSession(sess: Session, reason: string): void {
    const { store, sse } = this.deps;
    this.clearSessionTimers(sess.id);
    recordStateTransition(store, sess, 'completed', reason);
    sess.status = 'completed';
    sess.currentSpeaker = null;
    sess.stepOnly = false;
    sess.activeBlindBatch = null;
    sess.updatedAt = nowIso();
    store.upsertSession(sess);
    buildSessionDigest(store, sess);
    sse.broadcast('session_updated', sess);
    const tr = store.addTrace({
      level: 'info',
      sessionId: sess.id,
      messageId: null,
      senderId: 'orchestrator',
      targetId: null,
      summary: `✅ 会话「${sess.title}」已完成收尾：${reason}`,
    });
    sse.broadcast('trace', tr);
    void dispatchOutboundEvent(store, 'session.completed', {
      sessionId: sess.id,
      title: sess.title,
      reason,
      rounds: sess.currentRound,
      workspaceDir: sess.workspaceDir,
    }).catch(() => {});
  }

  async onAgentReply(sessionId: string, msg: Message, expectedEpoch?: number): Promise<void> {
    const { store, sse, selectStrategy } = this.deps;
    const sess = store.getSession(sessionId);
    if (!sess) return;
    if (expectedEpoch !== undefined && sess.turnEpoch !== expectedEpoch) return;

    if (sess.activeBlindBatch) {
      const batch = sess.activeBlindBatch;
      if (batch.expected.includes(msg.senderId) && !batch.received.includes(msg.senderId)) {
        batch.received.push(msg.senderId);
      }
      if (new Set([...batch.received, ...batch.failed]).size >= batch.expected.length) {
        this.completeBlindBatch(sess, sess.turnEpoch);
      } else {
        sess.updatedAt = nowIso();
        store.upsertSession(sess);
        sse.broadcast('session_updated', sess);
      }
      return;
    }

    if (sess.status !== 'waiting_agent' && sess.status !== 'running') return;
    if (sess.currentSpeaker && sess.currentSpeaker !== msg.senderId) return;

    const capturedEpoch = sess.turnEpoch;
    sess.currentRound += 1;
    sess.consecutiveErrors = 0;

    const directives = parseOrchestrationDirectives(msg.content, sess.participants);
    if (directives.votedConsensus && !sess.consensusVotes.includes(msg.senderId)) {
      sess.consensusVotes.push(msg.senderId);
    }
    if (directives.consensusScore !== null) {
      sess.consensusScores[msg.senderId] = directives.consensusScore;
    }
    sess.updatedAt = nowIso();
    store.upsertSession(sess);
    sse.broadcast('session_updated', sess);

    const participants = sess.participants.filter((p) => p !== 'you');
    const quorum = Math.max(1, Math.min(2, participants.length));
    const decision = selectStrategy(sess).onAgentReply(
      { session: sess, participants, nextRound: sess.currentRound + 1, quorum },
      {
        senderId: msg.senderId,
        content: msg.content,
        votedConsensus: directives.votedConsensus,
        consensusScore: directives.consensusScore,
        nextSpeaker: directives.nextSpeaker,
        roundNumber: msg.roundNumber,
      }
    );

    if (decision.action === 'pause') {
      recordStateTransition(store, sess, 'paused', decision.reason);
      sess.status = 'paused';
      sess.stepOnly = false;
      sess.updatedAt = nowIso();
      store.upsertSession(sess);
      sse.broadcast('session_updated', sess);
      return;
    }

    if (decision.action === 'verify_gate') {
      const handled = await this.runAutoVerifyGate(sess, capturedEpoch, quorum, decision.nextForcedSpeaker);
      if (handled) return;
    }

    if (decision.action === 'finalize') {
      this.finalizeSession(sess, decision.reason);
      return;
    }

    const latest = store.getSession(sess.id);
    if (!latest || latest.turnEpoch !== capturedEpoch) return;
    if (latest.consensusVotes.length >= quorum) {
      this.finalizeSession(latest, `达成多方共识 (${latest.consensusVotes.map((v) => '@' + v).join(', ')})`);
      return;
    }
    if (latest.currentRound >= latest.maxRounds) {
      this.finalizeSession(latest, `已达到设定轮数上限 (${latest.maxRounds} 轮)`);
      return;
    }

    latest.status = 'running';
    latest.updatedAt = nowIso();
    store.upsertSession(latest);
    sse.broadcast('session_updated', latest);
    this.scheduleNextTurn(latest.id, capturedEpoch, undefined, decision.nextForcedSpeaker);
  }

  private async runAutoVerifyGate(
    sess: Session,
    capturedEpoch: number,
    quorum: number,
    nextForcedSpeaker?: string
  ): Promise<boolean> {
    const { store, sse, activeTurns, autoVerify, createAndRouteMessage, pauseSession } = this.deps;
    const config = store.getConfig();
    const consensusClaimed = sess.consensusVotes.length >= quorum;

    recordStateTransition(store, sess, 'verifying', `运行自动验证门禁: ${sess.autoVerifyCmd}`);
    sess.status = 'verifying';
    sess.updatedAt = nowIso();
    store.upsertSession(sess);
    sse.broadcast('session_updated', sess);

    const verifyTurnId = uid('ver_turn');
    const ctrl = activeTurns.register({
      turnId: verifyTurnId,
      sessionId: sess.id,
      agentId: 'verify-gate',
      providerId: 'shell',
      roundNumber: sess.currentRound,
      statusText: `Verifying: ${sess.autoVerifyCmd}`,
    });
    sse.broadcast('turn_started', activeTurns.list().find((t) => t.turnId === verifyTurnId));

    try {
      const outcome = await autoVerify.evaluate({
        session: sess,
        config,
        consensusClaimed,
        signal: ctrl.signal,
        onChunk: ({ stream, text }) => {
          sse.broadcast('verify_stream_chunk', {
            sessionId: sess.id,
            runId: verifyTurnId,
            chunk: text,
            stream,
            at: nowIso(),
          });
        },
      });

      const latest = store.getSession(sess.id);
      if (!latest || latest.turnEpoch !== capturedEpoch || latest.status !== 'verifying') return true;

      if (outcome.status === 'skipped') {
        latest.status = 'running';
        store.upsertSession(latest);
        sse.broadcast('session_updated', latest);
        return false;
      }

      const run = outcome.run;
      const priorRuns = store.listVerificationRuns(latest.id, 10);
      store.addVerificationRun(run);
      store.markLatestTurnTelemetryVerify(latest.id, run.ok);
      latest.lastAutoVerifyFingerprint = outcome.fingerprint;

      const outPreview = [run.stdout, run.stderr].filter(Boolean).join('\n').slice(0, 1200) || '(无输出)';
      createAndRouteMessage({
        channelId: latest.channelId,
        sessionId: latest.id,
        senderId: 'you',
        content: `[自动验证门禁 · ${run.ok ? '✅ PASS' : `❌ FAIL (exit ${run.exitCode})`}]\n命令：\`${run.command}\`（耗时 ${run.durationMs}ms）\n\`\`\`text\n${outPreview}\n\`\`\``,
        sourceTransport: 'system-banner',
        bypassRateLimit: true,
      });

      // v3.2: Capture FailureSnapshot on failed verify, or auto-extract Pitfall on FAIL -> PASS
      const activeWs = latest.workspaceDir || config.writePolicy.defaultWorkspace;
      if (outcome.status !== 'passed') {
        const gitCtx = activeWs ? await getGitWorkspaceContext(activeWs).catch(() => null) : null;
        const diffCtx = activeWs ? await getGitDiffContext(activeWs, { maxChars: 16_000 }).catch(() => null) : null;
        const headCommit =
          gitCtx?.recentCommits?.[0]?.split(/\s+/)[0]?.trim() || latest.worktree?.baseCommit || null;
        const snap = store.addFailureSnapshot({
          sessionId: latest.id,
          round: latest.currentRound,
          reason:
            outcome.status === 'circuit_break'
              ? `连续 ${outcome.repeatCount} 次相同报错熔断`
              : `验证门禁失败 (exit ${run.exitCode})`,
          gitHead: headCommit,
          dirtyDiff: diffCtx?.diffText || '',
          verifyRunId: run.id,
          errorSignature: outcome.errorSignature,
          errorExcerpt: outPreview,
        });
        const tr = store.addTrace({
          level: 'warn',
          sessionId: latest.id,
          messageId: null,
          senderId: 'verify-gate',
          targetId: snap.id,
          summary: `已捕获失败现场快照 ${snap.id} (round=${snap.round}, sig=${snap.errorSignature})`,
        });
        sse.broadcast('trace', tr);
      } else {
        const lastFailed = priorRuns.find((r) => !r.ok);
        if (lastFailed && activeWs) {
          const pitfallRepo = latest.worktree?.baseRepoDir || activeWs;
          const diffCtx = await getGitDiffContext(activeWs, { maxChars: 4000 }).catch(() => null);
          const recentWrites = store
            .listWriteProposals({ sessionId: latest.id, limit: 12 })
            .filter((w) => w.status === 'approved' || w.status === 'auto_approved');
          const touchedFiles = Array.from(
            new Set([
              ...recentWrites.map((w) => w.targetPath),
              ...(diffCtx?.stat
                ? diffCtx.stat
                    .split(/\r?\n/)
                    .map((l) => l.split('|')[0]?.trim() || '')
                    .filter(Boolean)
                : []),
            ])
          ).slice(0, 12);
          const symptom =
            [lastFailed.stderr, lastFailed.stdout].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 300) ||
            `命令 ${lastFailed.command} 退出码 ${lastFailed.exitCode}`;
          const fixSummary = `第 ${latest.currentRound} 轮修复后 \`${run.command}\` 验证通过${touchedFiles.length > 0 ? `，涉及文件：${touchedFiles.slice(0, 5).join(', ')}` : ''}`;
          const pitfall = store.upsertPitfallEntry({
            workspaceDir: pitfallRepo,
            sessionId: latest.id,
            errorSignature: computeVerifyErrorSignature(lastFailed),
            command: lastFailed.command,
            symptom,
            fixSummary,
            files: touchedFiles,
          });
          const tr = store.addTrace({
            level: 'info',
            sessionId: latest.id,
            messageId: null,
            senderId: 'pitfall-memory',
            targetId: pitfall.id,
            summary: `已从 FAIL → PASS 闭环自动沉淀仓库级 Pitfall 经验 (${pitfall.id}, hits=${pitfall.hitCount})`,
          });
          sse.broadcast('trace', tr);
        }
      }

      if (outcome.status === 'circuit_break') {
        recordStateTransition(store, latest, 'paused', `验证门禁连续 ${outcome.repeatCount} 次相同报错熔断`);
        latest.status = 'paused';
        latest.consensusVotes = [];
        latest.updatedAt = nowIso();
        store.upsertSession(latest);
        sse.broadcast('session_updated', latest);
        return true;
      }

      if (outcome.status === 'failed_reject_consensus') {
        latest.consensusVotes = [];
        latest.status = 'running';
        recordStateTransition(store, latest, 'running', '验证门禁失败，打回继续修复');
        latest.updatedAt = nowIso();
        store.upsertSession(latest);
        sse.broadcast('session_updated', latest);
        if (latest.currentRound < latest.maxRounds) {
          this.scheduleNextTurn(latest.id, capturedEpoch, undefined, nextForcedSpeaker);
        } else {
          this.finalizeSession(latest, '达到轮数上限（验证未通过）');
        }
        return true;
      }

      // v3.2: Optional Playwright Visual Verify Gate Plugin after CLI verification passes
      if (outcome.status === 'passed' && latest.visualVerify?.enabled && latest.visualVerify.url.trim()) {
        try {
          const vRun = await executeVisualVerification({
            sessionId: latest.id,
            dataDir: store.dataDir,
            config: latest.visualVerify,
            signal: ctrl.signal,
          });
          store.addVisualVerifyRun(vRun);
          sse.broadcast('visual_verify_completed', vRun);
          createAndRouteMessage({
            channelId: latest.channelId,
            sessionId: latest.id,
            senderId: 'you',
            content: buildVisualVerifyMultimodalFeedback(vRun),
            sourceTransport: 'system-banner',
            bypassRateLimit: true,
          });
          if (!vRun.ok) {
            const snap = store.addFailureSnapshot({
              sessionId: latest.id,
              round: latest.currentRound,
              reason: vRun.summary,
              gitHead: latest.worktree?.baseCommit || null,
              dirtyDiff: '',
              verifyRunId: run.id,
              errorSignature: `visual_${vRun.id}`,
              errorExcerpt: buildVisualVerifyMultimodalFeedback(vRun),
            });
            const tr = store.addTrace({
              level: 'warn',
              sessionId: latest.id,
              messageId: null,
              senderId: 'visual-verify-gate',
              targetId: snap.id,
              summary: `视觉门禁拦截：${vRun.summary} (snapshot=${snap.id})`,
            });
            sse.broadcast('trace', tr);
            if (latest.requireVerifyBeforeConsensus) {
              latest.consensusVotes = [];
              latest.status = 'running';
              recordStateTransition(store, latest, 'running', '视觉验证门禁失败，打回多模态修复');
              latest.updatedAt = nowIso();
              store.upsertSession(latest);
              sse.broadcast('session_updated', latest);
              if (latest.currentRound < latest.maxRounds) {
                this.scheduleNextTurn(latest.id, capturedEpoch, undefined, nextForcedSpeaker);
              } else {
                this.finalizeSession(latest, '达到轮数上限（视觉验证未通过）');
              }
              return true;
            }
          }
        } catch (vErr) {
          const tr = store.addTrace({
            level: 'warn',
            sessionId: latest.id,
            messageId: null,
            senderId: 'visual-verify-gate',
            targetId: null,
            summary: `视觉门禁执行异常（已跳过阻断）：${vErr instanceof Error ? vErr.message : String(vErr)}`,
          });
          sse.broadcast('trace', tr);
        }
      }

      const stillConsensus = latest.consensusVotes.length >= quorum;
      if (stillConsensus || latest.currentRound >= latest.maxRounds) {
        this.finalizeSession(
          latest,
          stillConsensus
            ? `共识达成 (${latest.consensusVotes.join(', ')}) 且验证通过`
            : `达到最大轮数 (${latest.maxRounds})`
        );
        return true;
      }

      latest.status = 'running';
      latest.updatedAt = nowIso();
      store.upsertSession(latest);
      sse.broadcast('session_updated', latest);
      this.scheduleNextTurn(latest.id, capturedEpoch, undefined, nextForcedSpeaker);
      return true;
    } catch (err) {
      const latest = store.getSession(sess.id);
      if (!latest || latest.turnEpoch !== capturedEpoch) return true;
      const tr = store.addTrace({
        level: 'error',
        sessionId: latest.id,
        messageId: null,
        senderId: 'verify-gate',
        targetId: null,
        summary: `自动验证门禁阻断: ${err instanceof Error ? err.message : String(err)}`,
      });
      sse.broadcast('trace', tr);
      pauseSession(latest.id, '自动验证门禁阻断');
      return true;
    } finally {
      activeTurns.unregister(verifyTurnId);
      sse.broadcast('turn_completed', { turnId: verifyTurnId, sessionId: sess.id });
    }
  }

  onAgentTurnFailure(sessionId: string | null, failedAgentId: string, errorMsg: string, expectedEpoch?: number): void {
    const { store, sse } = this.deps;
    if (!sessionId) return;
    const sess = store.getSession(sessionId);
    if (!sess) return;
    if (expectedEpoch !== undefined && sess.turnEpoch !== expectedEpoch) return;

    if (sess.activeBlindBatch) {
      const batch = sess.activeBlindBatch;
      if (batch.expected.includes(failedAgentId) && !batch.failed.includes(failedAgentId)) {
        batch.failed.push(failedAgentId);
      }
      if (new Set([...batch.received, ...batch.failed]).size >= batch.expected.length) {
        this.completeBlindBatch(sess, sess.turnEpoch);
      } else {
        sess.updatedAt = nowIso();
        store.upsertSession(sess);
        sse.broadcast('session_updated', sess);
      }
      return;
    }

    if (sess.status !== 'waiting_agent' && sess.status !== 'running') return;
    if (sess.currentSpeaker && sess.currentSpeaker !== failedAgentId) return;

    sess.consecutiveErrors += 1;
    const maxFailures = sess.budgetPolicy?.maxConsecutiveFailures ?? 3;
    if (sess.consecutiveErrors >= maxFailures || sess.stepOnly) {
      // v3.8 Self-Healing Failover: auto-restore latest checkpoint & fail over to alternate Pareto provider once
      const canAutoHeal = !sess.stepOnly && sess.consecutiveErrors >= maxFailures && this.failoverAttemptedEpoch.get(sess.id) !== sess.turnEpoch;
      if (canAutoHeal) {
        const altParticipants = sess.participants.filter((p) => p !== 'you' && p !== failedAgentId);
        if (altParticipants.length > 0) {
          let altSpeaker = altParticipants[0]!;
          try {
            const agents = store.listAgents();
            const mapped = altParticipants
              .map((h) => ({ h, ag: agents.find((a) => a.handle === h || a.id === h) }))
              .filter((x) => Boolean(x.ag));
            if (mapped.length > 0) {
              const rec = recommendParetoProvider(store, mapped.map((x) => x.ag!.providerId));
              const found = mapped.find((x) => x.ag!.providerId === rec.recommendedProviderId);
              if (found) altSpeaker = found.h;
            }
          } catch {
            // keep default altSpeaker
          }
          const restored = resumeSessionFromCheckpoint(store, sess.id);
          const nextEpoch = sess.turnEpoch + 1;
          this.failoverAttemptedEpoch.set(sess.id, nextEpoch);
          sess.status = 'running';
          sess.consecutiveErrors = 0;
          sess.turnEpoch = nextEpoch;
          sess.currentSpeaker = altSpeaker;
          sess.updatedAt = nowIso();
          store.upsertSession(sess);
          const tr = store.addTrace({
            level: 'warn',
            sessionId: sess.id,
            messageId: null,
            senderId: 'self-heal',
            targetId: altSpeaker,
            summary: `自愈降级：@${failedAgentId} 连续失败 ${maxFailures} 次，已${restored ? `回滚检查点 ${restored.checkpoint.id} 并` : ''}切换至备选 @${altSpeaker}`,
          });
          sse.broadcast('trace', tr);
          sse.broadcast('session_updated', sess);
          this.scheduleNextTurn(sess.id, sess.turnEpoch, 500, altSpeaker);
          return;
        }
      }

      recordStateTransition(store, sess, 'paused', `因 @${failedAgentId} 连续失败/单步失败暂停：${errorMsg.slice(0, 100)}`);
      sess.status = 'paused';
      sess.stepOnly = false;
      sess.updatedAt = nowIso();
      store.upsertSession(sess);
      sse.broadcast('session_updated', sess);
      return;
    }

    sess.currentRound += 1;
    if (sess.currentRound >= sess.maxRounds) {
      this.finalizeSession(sess, `达到轮数上限 (末尾 @${failedAgentId} 失败)`);
      return;
    }
    sess.status = 'running';
    sess.updatedAt = nowIso();
    store.upsertSession(sess);
    sse.broadcast('session_updated', sess);
    this.scheduleNextTurn(sess.id, sess.turnEpoch);
  }
}

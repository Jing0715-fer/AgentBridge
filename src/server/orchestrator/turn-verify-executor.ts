import type { Message, Session } from '../../shared/schemas.js';
import { getGitDiffContext, getGitWorkspaceContext } from '../git/git-context.js';
import type { ActiveTurnRegistry } from '../runners/process-runner.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';
import { computeVerifyErrorSignature, type AutoVerifyController } from './auto-verify-controller.js';
import { recordStateTransition } from './state-machine.js';
import { buildVisualVerifyMultimodalFeedback, executeVisualVerification } from './verification-gate.js';

export interface TurnVerifyDeps {
  store: AgentBridgeStore;
  sse: SseBroker;
  activeTurns: ActiveTurnRegistry;
  autoVerify: AutoVerifyController;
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
  finalizeSession: (sess: Session, reason: string) => void;
  scheduleNextTurn: (sessionId: string, expectedEpoch: number, delayMs?: number, forcedSpeaker?: string) => void;
}

export async function executeTurnAutoVerifyGate(
  deps: TurnVerifyDeps,
  sess: Session,
  capturedEpoch: number,
  quorum: number,
  nextForcedSpeaker?: string
): Promise<boolean> {
  const { store, sse, activeTurns, autoVerify, createAndRouteMessage, pauseSession, finalizeSession, scheduleNextTurn } = deps;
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
    // M41: Closed-loop Bandit feedback & Replay snapshot capture on verification completion
    try {
      const recentTel = store.listTurnTelemetry({ sessionId: latest.id, limit: 1 })[0];
      const armId = recentTel?.providerId || latest.participants[0] || 'unknown';
      const estCost = recentTel ? Number((((recentTel.estInputTokens + recentTel.estOutputTokens) / 1_000_000) * 3).toFixed(6)) : 0;
      store.bandit.recordFeedback({
        armId,
        taskClass: 'code_fix',
        reward: run.ok ? 1 : 0,
        costUsd: estCost,
        latencyMs: run.durationMs,
      });
      store.replay.capture({
        sessionId: latest.id,
        turnIndex: latest.currentRound,
        agentId: recentTel?.agentId || 'verifier',
        modelId: recentTel?.model || armId,
        promptText: `verify:${run.command}`,
        outputText: [run.stdout, run.stderr].filter(Boolean).join('\n').slice(0, 6000) || (run.ok ? 'PASS' : 'FAIL'),
        verifyOk: run.ok,
        estimatedUsd: estCost,
        durationMs: run.durationMs,
      });
    } catch {}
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
        scheduleNextTurn(latest.id, capturedEpoch, undefined, nextForcedSpeaker);
      } else {
        finalizeSession(latest, '达到轮数上限（验证未通过）');
      }
      return true;
    }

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
              scheduleNextTurn(latest.id, capturedEpoch, undefined, nextForcedSpeaker);
            } else {
              finalizeSession(latest, '达到轮数上限（视觉验证未通过）');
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
      finalizeSession(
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
    scheduleNextTurn(latest.id, capturedEpoch, undefined, nextForcedSpeaker);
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

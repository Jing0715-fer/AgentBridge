import type { Message, PendingPlanTask, Session } from '../../shared/schemas.js';
import { dispatchOutboundEvent } from '../control-plane/outbound-webhook.js';
import type { ActiveTurnRegistry } from '../runners/process-runner.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { evaluateSessionBudget, recommendParetoProvider } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import type { AutoVerifyController } from './auto-verify-controller.js';
import { createSessionCheckpoint, resumeSessionFromCheckpoint } from './checkpoint.js';
import { buildSessionDigest } from './digest-adr.js';
import { harvestSubSessionToParent } from './subsession-manager.js';
import { parseOrchestrationDirectives } from './directive-parser.js';
import {
  approvePlanAndSchedule,
  dispatchPendingTaskDagWave,
  pauseForPlanApproval,
  rejectPlanAndReplan,
  selectConflictFreeTaskWave,
  type PlanDagDeps,
} from './plan-dag-controller.js';
import { recordStateTransition } from './state-machine.js';
import type { SteeringController } from './steering-controller.js';
import type { OrchestrationStrategy } from './strategies/types.js';
import { executeTurnAutoVerifyGate } from './turn-verify-executor.js';

export { selectConflictFreeTaskWave };

const BLIND_BATCH_TIMEOUT_MS = 10 * 60 * 1000;

export interface TurnRunnerDeps {
  store: AgentBridgeStore;
  activeTurns: ActiveTurnRegistry;
  sse: SseBroker;
  autoVerify: AutoVerifyController;
  steering?: SteeringController;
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

  private buildPlanDagDeps(): PlanDagDeps {
    return {
      store: this.deps.store,
      sse: this.deps.sse,
      clearSessionTimers: (sid) => this.clearSessionTimers(sid),
      scheduleNextTurn: (sid, epoch, delayMs, speaker) => this.scheduleNextTurn(sid, epoch, delayMs, speaker),
      createAndRouteMessage: this.deps.createAndRouteMessage,
      pauseSession: this.deps.pauseSession,
      finalizeSession: (sess, reason) => this.finalizeSession(sess, reason),
      setBlindTimer: (sid, timer) => this.blindTimers.set(sid, timer),
      clearBlindTimer: (sid) => this.blindTimers.delete(sid),
      completeBlindBatch: (sess, epoch) => this.completeBlindBatch(sess, epoch),
    };
  }

  private saveAndBroadcast(sess: Session): void {
    sess.updatedAt = nowIso();
    this.deps.store.upsertSession(sess);
    this.deps.sse.broadcast('session_updated', sess);
  }

  private pickParetoSpeaker(candidates: string[]): string | undefined {
    try {
      const agents = this.deps.store.listAgents();
      const mapped = candidates
        .map((h) => ({ h, ag: agents.find((a) => a.handle === h || a.id === h) }))
        .filter((x) => Boolean(x.ag));
      if (mapped.length === 0) return undefined;
      const rec = recommendParetoProvider(this.deps.store, mapped.map((x) => x.ag!.providerId));
      return mapped.find((x) => x.ag!.providerId === rec.recommendedProviderId)?.h;
    } catch {
      return undefined;
    }
  }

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

    // M17: Consume pending Live Steering directives with top priority
    const steerRes = this.deps.steering?.consumeAndNotify(store, sse, sess.id, participants, nextRound, forcedSpeaker);
    const steeringBatch = steerRes?.batch ?? null;
    forcedSpeaker = steerRes?.forcedSpeaker ?? forcedSpeaker;
    const prependSteer = (raw: string) => (steeringBatch ? `${steeringBatch.promptPrefix}\n\n${raw}` : raw);

    if (dispatchPendingTaskDagWave(this.buildPlanDagDeps(), sess, participants, nextRound, expectedEpoch, BLIND_BATCH_TIMEOUT_MS)) {
      return;
    }

    if (nextRound === 1 || Boolean(sess.autoVerifyCmd) || nextRound % 2 === 0) {
      try {
        createSessionCheckpoint(store, sess.id, `auto-round-${nextRound}`);
      } catch {
        // non-blocking auto checkpoint
      }
    }

    const recommendedSpeaker =
      sess.executionEngine === 'dynamic_router' && !forcedSpeaker && participants.length > 1
        ? this.pickParetoSpeaker(participants)
        : undefined;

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
    sess.currentSpeaker = speaker;
    sess.status = 'waiting_agent';
    sess.updatedAt = nowIso();
    store.upsertSession(sess);
    if (sess.executionEngine !== 'sandbox') sse.broadcast('session_updated', sess);

    createAndRouteMessage({
      channelId: sess.channelId,
      sessionId: sess.id,
      senderId: sess.executionEngine === 'sandbox' ? speaker : 'you',
      content:
        sess.executionEngine === 'sandbox'
          ? `[沙箱演示 · 第 ${nextRound}/${sess.maxRounds} 轮] @${speaker} 已完成对「${sess.goal || sess.title}」的阶段评估。${steeringBatch ? `\n[已响应实时纠偏：${steeringBatch.directives[0]?.instruction.slice(0, 80)}]` : ''}${nextRound >= sess.maxRounds ? '\n[CONSENSUS]' : ''}`
          : prependSteer(decision.promptBySpeaker?.[speaker] || `@${speaker} 请推进当前议题`),
      roundNumber: nextRound,
      sourceTransport: sess.executionEngine === 'sandbox' ? 'sandbox' : 'orchestrator',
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
    const batchKind = sess.activeBlindBatch?.kind ?? 'blind';
    sess.activeBlindBatch = null;
    sess.currentRound += 1;
    sess.updatedAt = nowIso();

    if (sess.stepOnly) {
      recordStateTransition(store, sess, 'paused', batchKind === 'task_dag' ? 'Task DAG 并行波次单步完成' : '并行盲审单步完成');
      sess.status = 'paused';
      sess.stepOnly = false;
      store.upsertSession(sess);
      sse.broadcast('session_updated', sess);
      return;
    }
    if (batchKind === 'task_dag') {
      const remaining = store.listSessionTasks(sess.id).filter((t) => t.status === 'pending' || t.status === 'running');
      if (remaining.length === 0 && sess.autoVerifyCmd) {
        const participants = sess.participants.filter((p) => p !== 'you');
        const quorum = Math.max(1, Math.min(2, participants.length));
        store.upsertSession(sess);
        sse.broadcast('session_updated', sess);
        void this.runAutoVerifyGate(sess, expectedEpoch, quorum);
        return;
      }
    }
    if (sess.currentRound >= sess.maxRounds) {
      this.finalizeSession(sess, batchKind === 'task_dag' ? 'Task DAG 达到轮数上限' : '并行盲审达到轮数上限');
      return;
    }

    recordStateTransition(
      store,
      sess,
      'running',
      batchKind === 'task_dag' ? 'Task DAG 并行波次完成，进入下一阶段' : '并行盲审首轮集齐，进入交叉综合裁决'
    );
    sess.status = 'running';
    store.upsertSession(sess);
    sse.broadcast('session_updated', sess);
    this.scheduleNextTurn(sess.id, expectedEpoch);
  }

  approveSessionPlan(
    sessionId: string,
    opts: { summary?: string; tasks?: PendingPlanTask[]; note?: string } = {}
  ): Session {
    return approvePlanAndSchedule(this.buildPlanDagDeps(), sessionId, opts);
  }

  rejectSessionPlan(sessionId: string, feedback: string): Session {
    return rejectPlanAndReplan(this.buildPlanDagDeps(), sessionId, feedback);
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
    if (sess.parentSessionId) harvestSubSessionToParent(store, sse, sess);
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
        if (batch.kind === 'task_dag' && batch.taskMap?.[msg.senderId]) {
          const tk = store.getSessionTask(sess.id, batch.taskMap[msg.senderId]!);
          if (tk) {
            store.upsertSessionTask({
              ...tk,
              status: 'completed',
              resultSummary: msg.content.replace(/\s+/g, ' ').trim().slice(0, 240),
              updatedAt: nowIso(),
            });
            sse.broadcast('tasks_updated', { sessionId: sess.id, tasks: store.listSessionTasks(sess.id) });
          }
        }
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

    let completedSingleTask = false;
    const runningTask = store
      .listSessionTasks(sess.id)
      .find((t) => t.status === 'running' && t.ownerAgent === msg.senderId);
    if (runningTask) {
      store.upsertSessionTask({
        ...runningTask,
        status: 'completed',
        resultSummary: msg.content.replace(/\s+/g, ' ').trim().slice(0, 240),
        updatedAt: nowIso(),
      });
      sse.broadcast('tasks_updated', { sessionId: sess.id, tasks: store.listSessionTasks(sess.id) });
      completedSingleTask = true;
    }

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

    if (completedSingleTask && !sess.stepOnly) {
      const remainingPending = store.listSessionTasks(sess.id).some((t) => t.status === 'pending');
      if (remainingPending && sess.currentRound < sess.maxRounds) {
        sess.status = 'running';
        sess.updatedAt = nowIso();
        store.upsertSession(sess);
        sse.broadcast('session_updated', sess);
        this.scheduleNextTurn(sess.id, capturedEpoch);
        return;
      }
    }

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

    if (decision.action === 'await_plan_approval') {
      pauseForPlanApproval(this.buildPlanDagDeps(), sess, msg, participants, decision.reason);
      return;
    }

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
    return executeTurnAutoVerifyGate(
      {
        store: this.deps.store,
        sse: this.deps.sse,
        activeTurns: this.deps.activeTurns,
        autoVerify: this.deps.autoVerify,
        createAndRouteMessage: this.deps.createAndRouteMessage,
        pauseSession: this.deps.pauseSession,
        finalizeSession: (s, r) => this.finalizeSession(s, r),
        scheduleNextTurn: (sid, epoch, delay, spk) => this.scheduleNextTurn(sid, epoch, delay, spk),
      },
      sess,
      capturedEpoch,
      quorum,
      nextForcedSpeaker
    );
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
        if (batch.kind === 'task_dag' && batch.taskMap?.[failedAgentId]) {
          const tk = store.getSessionTask(sess.id, batch.taskMap[failedAgentId]!);
          if (tk) {
            store.upsertSessionTask({
              ...tk,
              status: 'failed',
              resultSummary: errorMsg.slice(0, 240),
              updatedAt: nowIso(),
            });
            sse.broadcast('tasks_updated', { sessionId: sess.id, tasks: store.listSessionTasks(sess.id) });
          }
        }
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

    const failedTask = store
      .listSessionTasks(sess.id)
      .find((t) => t.status === 'running' && t.ownerAgent === failedAgentId);
    if (failedTask) {
      store.upsertSessionTask({
        ...failedTask,
        status: 'failed',
        resultSummary: errorMsg.slice(0, 240),
        updatedAt: nowIso(),
      });
      sse.broadcast('tasks_updated', { sessionId: sess.id, tasks: store.listSessionTasks(sess.id) });
    }

    sess.consecutiveErrors += 1;
    const maxFailures = sess.budgetPolicy?.maxConsecutiveFailures ?? 3;
    if (sess.consecutiveErrors >= maxFailures || sess.stepOnly) {
      const canAutoHeal =
        !sess.stepOnly &&
        sess.consecutiveErrors >= maxFailures &&
        this.failoverAttemptedEpoch.get(sess.id) !== sess.turnEpoch;
      if (canAutoHeal) {
        const altParticipants = sess.participants.filter((p) => p !== 'you' && p !== failedAgentId);
        if (altParticipants.length > 0) {
          const altSpeaker = this.pickParetoSpeaker(altParticipants) || altParticipants[0]!;
          const restored = resumeSessionFromCheckpoint(store, sess.id);
          const nextEpoch = sess.turnEpoch + 1;
          this.failoverAttemptedEpoch.set(sess.id, nextEpoch);
          sess.status = 'running';
          sess.consecutiveErrors = 0;
          sess.turnEpoch = nextEpoch;
          sess.currentSpeaker = altSpeaker;
          this.saveAndBroadcast(sess);
          const tr = store.addTrace({
            level: 'warn',
            sessionId: sess.id,
            messageId: null,
            senderId: 'self-heal',
            targetId: altSpeaker,
            summary: `自愈降级：@${failedAgentId} 连续失败 ${maxFailures} 次，已${restored ? `回滚检查点 ${restored.checkpoint.id} 并` : ''}切换至备选 @${altSpeaker}`,
          });
          sse.broadcast('trace', tr);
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

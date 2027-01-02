import { DEBATE_PRESETS, getDebatePreset } from '../../shared/constants.js';
import type { Message, PendingPlanTask, Session, StateTransition } from '../../shared/schemas.js';
import type { WriteService } from '../policy/write-service.js';
import type { ModelPoolRouter } from '../providers/pool-router.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { ProviderResilienceManager } from '../providers/resilience.js';
import type { ActiveTurnRegistry } from '../runners/process-runner.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';
import { AutoVerifyController } from './auto-verify-controller.js';
import { DeliveryDispatcher } from './delivery-dispatcher.js';
import {
  buildSessionSystemPrompt,
  deriveQuickTitle,
  extractAiTitle,
  extractMentions,
  parseOrchestrationDirectives,
} from './directive-parser.js';
import { recordStateTransition } from './state-machine.js';
import { SteeringController, type SteeringDirective, type SteeringMode } from './steering-controller.js';
import { DevPipelineStrategy } from './strategies/dev-pipeline.js';
import { DynamicRouterStrategy } from './strategies/dynamic-router.js';
import { ParallelBlindStrategy } from './strategies/parallel-blind.js';
import { RoundRobinStrategy } from './strategies/round-robin.js';
import type { OrchestrationStrategy, StrategyId } from './strategies/types.js';
import { SessionTurnRunner } from './turn-runner.js';

export { deriveQuickTitle, extractAiTitle, extractMentions, parseOrchestrationDirectives };

/**
 * Slim Orchestration Facade (< 12 KB):
 * Owns dependency wiring, public session lifecycle API, rate limiting, and message entry point.
 */
export class Orchestrator {
  private readonly rateTimestamps = new Map<string, number[]>();
  private readonly autoVerify: AutoVerifyController;
  private readonly steering: SteeringController;
  private readonly dispatcher: DeliveryDispatcher;
  private readonly runner: SessionTurnRunner;
  private readonly strategies: Record<StrategyId, OrchestrationStrategy>;

  constructor(
    private readonly store: AgentBridgeStore,
    providers: ProviderRegistry,
    private readonly activeTurns: ActiveTurnRegistry,
    writes: WriteService,
    private readonly sse: SseBroker,
    autoVerifyController?: AutoVerifyController,
    resilience?: ProviderResilienceManager,
    modelPool?: ModelPoolRouter
  ) {
    this.autoVerify = autoVerifyController ?? new AutoVerifyController();
    this.steering = new SteeringController();
    const resilienceMgr = resilience ?? new ProviderResilienceManager();
    this.strategies = {
      round_robin: new RoundRobinStrategy(),
      parallel_blind: new ParallelBlindStrategy(),
      dynamic_router: new DynamicRouterStrategy(),
      dev_pipeline: new DevPipelineStrategy(),
    };
    this.runner = new SessionTurnRunner({
      store,
      activeTurns,
      sse,
      autoVerify: this.autoVerify,
      steering: this.steering,
      selectStrategy: (s) => this.selectStrategy(s),
      createAndRouteMessage: (input) => this.createAndRouteMessage(input),
      pauseSession: (sid, reason) => this.pauseSession(sid, reason),
    });
    this.dispatcher = new DeliveryDispatcher(store, providers, activeTurns, writes, sse, {
      buildSystemPrompt: (s) => this.buildSystemPromptForSession(s),
      createAndRouteMessage: (input) => this.createAndRouteMessage(input),
      onTurnFailure: (sid, agentId, err, epoch) => this.runner.onAgentTurnFailure(sid, agentId, err, epoch),
    }, resilienceMgr, modelPool);
  }

  private selectStrategy(sess: Session): OrchestrationStrategy {
    if (sess.executionEngine === 'parallel_blind') return this.strategies.parallel_blind;
    if (sess.executionEngine === 'dynamic_router') return this.strategies.dynamic_router;
    if (sess.debatePreset === 'dev_pipeline') return this.strategies.dev_pipeline;
    return this.strategies.round_robin;
  }

  clearAllTimers(): void {
    this.runner.clearAllTimers();
  }

  listSteerings(sessionId: string): { pending: SteeringDirective[]; recent: SteeringDirective[] } {
    return this.steering.list(sessionId);
  }

  cancelSteering(sessionId: string, steerId: string): boolean {
    const ok = this.steering.cancel(sessionId, steerId);
    if (ok) this.sse.broadcast('steering_queued', { sessionId, ...this.steering.list(sessionId) });
    return ok;
  }

  steerSession(
    sessionId: string,
    input: { mode: SteeringMode; instruction: string; targetAgent?: string | null }
  ): { directive: SteeringDirective; abortedTurns: number; session: Session } {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');
    const directive = this.steering.enqueue({
      sessionId: sess.id,
      mode: input.mode,
      instruction: input.instruction,
      targetAgent: input.targetAgent,
    });
    this.sse.broadcast('steering_queued', { sessionId: sess.id, directive, ...this.steering.list(sess.id) });

    let abortedTurns = 0;
    if (input.mode === 'interrupt_now') {
      this.runner.clearSessionTimers(sess.id);
      abortedTurns = this.activeTurns.abortSession(sess.id);
      recordStateTransition(this.store, sess, 'running', `紧急打断纠偏重跑: ${directive.instruction.slice(0, 80)}`);
      sess.status = 'running';
      sess.activeBlindBatch = null;
      sess.turnEpoch += 1;
      sess.updatedAt = nowIso();
      this.store.upsertSession(sess);
      this.sse.broadcast('session_updated', sess);
      this.createAndRouteMessage({
        channelId: sess.channelId,
        sessionId: sess.id,
        senderId: 'you',
        content: `[紧急打断纠偏 · Live Steering]\n${directive.targetAgent ? `指定 @${directive.targetAgent}：` : ''}${directive.instruction}`,
        sourceTransport: 'system-banner',
        bypassRateLimit: true,
      });
      this.runner.scheduleNextTurn(sess.id, sess.turnEpoch, 150, directive.targetAgent || undefined);
    } else {
      const tr = this.store.addTrace({
        level: 'info',
        sessionId: sess.id,
        messageId: null,
        senderId: 'live-steering',
        targetId: directive.targetAgent,
        summary: `已排队柔和纠偏指令（下一轮优先注入）：${directive.instruction.slice(0, 100)}`,
      });
      this.sse.broadcast('trace', tr);
    }
    return { directive, abortedTurns, session: this.store.getSession(sess.id) || sess };
  }

  getAgentRateMetrics(agentId: string): { usedThisHour: number; maxPerHour: number; cooldownRemainingSec: number } {
    const safe = this.store.getConfig().subscriptionSafe;
    const now = Date.now();
    const hist = (this.rateTimestamps.get(agentId) || []).filter((t) => t > now - 3600 * 1000);
    this.rateTimestamps.set(agentId, hist);
    const last = hist[hist.length - 1] ?? 0;
    const minMs = Math.max(1, safe.minCooldownSec) * 1000;
    const cooldownRemainingSec = last && now - last < minMs ? Math.ceil((minMs - (now - last)) / 1000) : 0;
    return { usedThisHour: hist.length, maxPerHour: safe.maxMessagesPerHour, cooldownRemainingSec };
  }

  checkAndConsumeRateLimit(
    agentId: string,
    opts: { bypass?: boolean } = {}
  ): { ok: boolean; retryAfterSec?: number; reason?: string } {
    const safe = this.store.getConfig().subscriptionSafe;
    if (!safe.enabled || opts.bypass || agentId === 'you') return { ok: true };

    const now = Date.now();
    const hist = (this.rateTimestamps.get(agentId) || []).filter((t) => t > now - 3600 * 1000);
    if (this.rateTimestamps.size > 200 && !this.rateTimestamps.has(agentId)) {
      const oldest = this.rateTimestamps.keys().next().value;
      if (oldest) this.rateTimestamps.delete(oldest);
    }

    const last = hist[hist.length - 1];
    const minMs = Math.max(1, safe.minCooldownSec) * 1000;
    if (last && now - last < minMs) {
      const retryAfterSec = Math.ceil((minMs - (now - last)) / 1000);
      return { ok: false, retryAfterSec, reason: `订阅防封冷却中：@${agentId} 需等待 ${retryAfterSec}s` };
    }
    if (hist.length >= safe.maxMessagesPerHour) {
      return {
        ok: false,
        retryAfterSec: 60,
        reason: `订阅防封限流：@${agentId} 近 1 小时已发送 ${hist.length}/${safe.maxMessagesPerHour} 条`,
      };
    }
    hist.push(now);
    this.rateTimestamps.set(agentId, hist);
    return { ok: true };
  }

  recordTransition(sess: Session, toStatus: Session['status'], reason: string, speaker?: string | null): StateTransition {
    return recordStateTransition(this.store, sess, toStatus, reason, speaker);
  }

  buildSystemPromptForSession(sess: Session | null): string {
    return buildSessionSystemPrompt(this.store.getConfig(), sess);
  }

  startSession(
    sessionId: string,
    opts: {
      participants?: string[];
      maxRounds?: number;
      cooldownSec?: number;
      goal?: string;
      debatePreset?: Session['debatePreset'];
      executionEngine?: Session['executionEngine'];
      autoVerifyCmd?: string;
      requireVerifyBeforeConsensus?: boolean;
      stepOnly?: boolean;
    } = {}
  ): Session {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');
    if (sess.status === 'awaiting_approval') {
      throw new Error('会话正等待人工审批第 1 轮方案，请先批准或退回方案');
    }
    if (sess.status === 'running' || sess.status === 'waiting_agent' || sess.status === 'verifying') {
      throw new Error(`会话当前正在运行 (${sess.status})，请先暂停或停止`);
    }

    if (Array.isArray(opts.participants) && opts.participants.length >= 1) {
      sess.participants = opts.participants.map((p) => p.toLowerCase());
    }
    if (opts.maxRounds) sess.maxRounds = Math.min(30, Math.max(1, opts.maxRounds));
    if (opts.cooldownSec) sess.cooldownSec = Math.min(120, Math.max(1, opts.cooldownSec));
    if (opts.goal !== undefined) sess.goal = opts.goal.trim();
    if (opts.debatePreset && opts.debatePreset in DEBATE_PRESETS) sess.debatePreset = opts.debatePreset;
    if (opts.executionEngine) sess.executionEngine = opts.executionEngine;
    if (opts.autoVerifyCmd !== undefined) sess.autoVerifyCmd = opts.autoVerifyCmd.trim();
    if (typeof opts.requireVerifyBeforeConsensus === 'boolean') {
      sess.requireVerifyBeforeConsensus = opts.requireVerifyBeforeConsensus;
    }

    if (sess.currentRound >= sess.maxRounds) {
      if (opts.stepOnly) throw new Error('已达到设定轮数上限');
      sess.currentRound = 0;
    }

    this.runner.clearSessionTimers(sess.id);
    this.autoVerify.resetSession(sess.id);
    sess.turnEpoch += 1;
    sess.stepOnly = Boolean(opts.stepOnly);
    sess.consensusVotes = [];
    sess.consensusScores = {};
    sess.consecutiveErrors = 0;
    sess.activeBlindBatch = null;
    sess.mode = 'unattended';
    this.recordTransition(
      sess,
      'running',
      opts.stepOnly ? '单步执行 1 轮' : `启动自主讨论 (${getDebatePreset(sess.debatePreset).label})`
    );
    sess.status = 'running';
    sess.updatedAt = nowIso();
    this.store.upsertSession(sess);
    this.sse.broadcast('session_updated', sess);

    const existingMsgs = this.store.listMessages({ sessionId: sess.id, limit: 1 });
    if (existingMsgs.length === 0 && sess.goal) {
      this.createAndRouteMessage({
        channelId: sess.channelId,
        sessionId: sess.id,
        senderId: 'you',
        content: `[自主讨论启动] 议题：${sess.goal}（参与方：${sess.participants.map((p) => `@${p}`).join(' ↔ ')}，上限 ${sess.maxRounds} 轮）`,
        sourceTransport: 'system-banner',
        bypassRateLimit: true,
      });
    }

    void this.runner.executeSessionTurn(sess.id, sess.turnEpoch);
    return sess;
  }

  pauseSession(sessionId: string, reason = '人工暂停会话'): Session {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');
    this.runner.clearSessionTimers(sessionId);
    this.activeTurns.abortSession(sessionId);
    this.recordTransition(sess, 'paused', reason);
    sess.status = 'paused';
    sess.stepOnly = false;
    sess.turnEpoch += 1;
    sess.activeBlindBatch = null;
    sess.updatedAt = nowIso();
    this.store.upsertSession(sess);
    this.sse.broadcast('session_updated', sess);
    return sess;
  }

  finalizeSession(sess: Session, reason: string): void {
    this.runner.finalizeSession(sess, reason);
  }

  resumeSession(sessionId: string): Session {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');
    if (sess.status === 'awaiting_approval') {
      throw new Error('会话正等待人工审批第 1 轮方案，请先批准或退回方案');
    }
    if (sess.status === 'running' || sess.status === 'waiting_agent' || sess.status === 'verifying') {
      throw new Error('会话已在运行中');
    }
    if (sess.currentRound >= sess.maxRounds) {
      throw new Error('已达到轮数上限，请提高 maxRounds 或新建会话');
    }
    this.runner.clearSessionTimers(sessionId);
    this.recordTransition(sess, 'running', '恢复自主讨论');
    sess.status = 'running';
    sess.stepOnly = false;
    sess.consecutiveErrors = 0;
    sess.turnEpoch += 1;
    sess.updatedAt = nowIso();
    this.store.upsertSession(sess);
    this.sse.broadcast('session_updated', sess);
    this.runner.scheduleNextTurn(sess.id, sess.turnEpoch, 300);
    return sess;
  }

  stopSession(sessionId: string): Session {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');
    this.runner.clearSessionTimers(sessionId);
    this.activeTurns.abortSession(sessionId);
    this.recordTransition(sess, 'stopped', '人工终止会话');
    sess.status = 'stopped';
    sess.stepOnly = false;
    sess.currentSpeaker = null;
    sess.activeBlindBatch = null;
    sess.turnEpoch += 1;
    sess.updatedAt = nowIso();
    this.store.upsertSession(sess);
    this.sse.broadcast('session_updated', sess);
    return sess;
  }

  stepSession(sessionId: string): Session {
    return this.startSession(sessionId, { stepOnly: true });
  }

  approveSessionPlan(
    sessionId: string,
    opts?: { summary?: string; tasks?: PendingPlanTask[]; note?: string }
  ): Session {
    return this.runner.approveSessionPlan(sessionId, opts);
  }

  rejectSessionPlan(sessionId: string, feedback: string): Session {
    return this.runner.rejectSessionPlan(sessionId, feedback);
  }

  abortTurn(turnId: string): boolean {
    const ok = this.activeTurns.abortTurn(turnId);
    if (ok) this.sse.broadcast('turn_aborted', { turnId, at: nowIso() });
    return ok;
  }

  abortSessionTurns(sessionId: string): number {
    const active = this.activeTurns.list().filter((t) => t.sessionId === sessionId);
    const count = this.activeTurns.abortSession(sessionId);
    for (const t of active) {
      this.sse.broadcast('turn_aborted', { turnId: t.turnId, sessionId, at: nowIso() });
    }
    return count;
  }

  createAndRouteMessage(input: {
    id?: string;
    channelId?: string;
    sessionId?: string | null;
    senderId?: string;
    content: string;
    replyTo?: string | null;
    threadId?: string | null;
    hopCount?: number;
    roundNumber?: number | null;
    sourceTransport?: string;
    payload?: Record<string, unknown> | null;
    bypassRateLimit?: boolean;
    expectedEpoch?: number;
  }): Message {
    const senderId = String(input.senderId || 'you').toLowerCase();
    const content = String(input.content || '').trim();
    if (!content) throw new Error('消息内容不能为空');

    const rateCheck = this.checkAndConsumeRateLimit(senderId, { bypass: input.bypassRateLimit });
    if (!rateCheck.ok) {
      const err = new Error(rateCheck.reason || '发送频率超限') as Error & { statusCode?: number; retryAfterSec?: number };
      err.statusCode = 429;
      err.retryAfterSec = rateCheck.retryAfterSec;
      throw err;
    }

    const agents = this.store.listAgents();
    const knownHandles = new Set(agents.map((a) => a.handle.toLowerCase()));
    const mentions = extractMentions(content, knownHandles);
    const sess = input.sessionId ? this.store.getSession(input.sessionId) : null;

    const msg: Message = {
      id: input.id || uid('msg'),
      channelId: input.channelId || sess?.channelId || 'general-hub',
      sessionId: sess?.id ?? input.sessionId ?? null,
      senderId,
      content,
      mentions,
      replyTo: input.replyTo ?? null,
      threadId: input.threadId ?? sess?.id ?? null,
      hopCount: Math.max(0, Number(input.hopCount || 0)),
      roundNumber: input.roundNumber ?? null,
      sourceTransport: input.sourceTransport || 'web',
      payload: input.payload ?? null,
      deliveries: [],
      createdAt: nowIso(),
    };

    this.store.insertMessage(msg);
    this.sse.broadcast('message_created', msg);

    const beh = this.store.addBehavior({
      agentId: senderId,
      action: 'message_sent',
      channelId: msg.channelId,
      sessionId: msg.sessionId,
      targetId: mentions[0] ?? null,
      level: 'info',
      detail: content.slice(0, 140),
      meta: { messageId: msg.id, sourceTransport: msg.sourceTransport },
    });
    this.sse.broadcast('behavior', beh);

    if (sess && senderId === 'you' && msg.sourceTransport === 'web' && sess.consensusVotes.length > 0) {
      sess.consensusVotes = [];
      sess.consensusScores = {};
      sess.updatedAt = nowIso();
      this.store.upsertSession(sess);
      this.sse.broadcast('session_updated', sess);
    }

    if (sess && senderId !== 'you' && msg.sourceTransport !== 'system-banner') {
      void this.runner.onAgentReply(sess.id, msg, input.expectedEpoch);
    }

    if (msg.sourceTransport !== 'system-banner') {
      void this.dispatcher.routeMessage(msg, input.expectedEpoch).catch((err) => {
        const tr = this.store.addTrace({
          level: 'error',
          sessionId: msg.sessionId,
          messageId: msg.id,
          senderId: msg.senderId,
          targetId: null,
          summary: `消息路由异常: ${err instanceof Error ? err.message : String(err)}`,
        });
        this.sse.broadcast('trace', tr);
      });
    }

    return msg;
  }
}

import { getDebatePreset, getRoleDirective } from '../../../shared/constants.js';
import type { AgentReplyEvent, OrchestrationStrategy, StrategyContext, TurnDecision } from './types.js';

export class DynamicRouterStrategy implements OrchestrationStrategy {
  readonly id = 'dynamic_router' as const;

  planNextTurn(ctx: StrategyContext): TurnDecision {
    const { session, participants, nextRound, forcedSpeaker, recommendedSpeaker } = ctx;
    if (session.currentRound >= session.maxRounds) {
      return { action: 'finalize', reason: `已达到设定轮数上限 (${session.maxRounds} 轮)` };
    }
    if (participants.length === 0) {
      return { action: 'pause', reason: '无有效非人工参与方' };
    }

    const usedPareto = Boolean(!forcedSpeaker && recommendedSpeaker && participants.includes(recommendedSpeaker));
    const speaker =
      forcedSpeaker && participants.includes(forcedSpeaker)
        ? forcedSpeaker
        : usedPareto
          ? recommendedSpeaker!
          : participants[(nextRound - 1) % participants.length]!;

    const topic = session.goal || session.title || '当前议题';
    const preset = getDebatePreset(session.debatePreset);
    const role = getRoleDirective(session.debatePreset, speaker);
    const roleLine = role ? `\n你的角色职责：${role}` : '';
    const prompt = `@${speaker} [动态路由 · ${preset.badge} · 第 ${nextRound}/${session.maxRounds} 轮] 请围绕议题「${topic}」推进讨论或落地。${roleLine}\n若需要指定下一位发言者（可选：${participants.map((p) => '@' + p).join('、')}），请在末尾附带 \`[NEXT: @handle]\`；如已达成高共识，请附带 \`[CONSENSUS score=0.9]\`。`;

    return {
      action: 'dispatch_single',
      speakers: [speaker],
      promptBySpeaker: { [speaker]: prompt },
      reason: usedPareto ? `Pareto 自动路由派发给 @${speaker}` : `动态路由派发给 @${speaker}`,
    };
  }

  onAgentReply(ctx: StrategyContext, reply: AgentReplyEvent): TurnDecision {
    const { session, quorum } = ctx;
    if (session.stepOnly) {
      return { action: 'pause', reason: `单步执行完成 (第 ${session.currentRound}/${session.maxRounds} 轮)` };
    }
    const consensusReached = session.consensusVotes.length >= quorum;
    const roundsExhausted = session.currentRound >= session.maxRounds;

    if (session.autoVerifyCmd && (consensusReached || roundsExhausted)) {
      return { action: 'verify_gate', reason: '动态路由进入结案验证门禁' };
    }
    if (consensusReached) {
      return {
        action: 'finalize',
        reason: `达成多方共识 (${session.consensusVotes.map((v) => '@' + v).join(', ')})`,
      };
    }
    if (roundsExhausted) {
      return { action: 'finalize', reason: `已达到设定轮数上限 (${session.maxRounds} 轮)` };
    }
    return {
      action: 'dispatch_single',
      nextForcedSpeaker: reply.nextSpeaker ?? undefined,
      reason: reply.nextSpeaker ? `动态指定下一位发言者 @${reply.nextSpeaker}` : '按默认顺序继续动态路由',
    };
  }
}

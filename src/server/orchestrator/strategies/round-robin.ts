import { getDebatePreset, getRoleDirective } from '../../../shared/constants.js';
import type { AgentReplyEvent, OrchestrationStrategy, StrategyContext, TurnDecision } from './types.js';

export class RoundRobinStrategy implements OrchestrationStrategy {
  readonly id = 'round_robin' as const;

  planNextTurn(ctx: StrategyContext): TurnDecision {
    const { session, participants, nextRound, forcedSpeaker } = ctx;
    if (session.currentRound >= session.maxRounds) {
      return { action: 'finalize', reason: `已达到设定轮数上限 (${session.maxRounds} 轮)` };
    }
    if (participants.length === 0) {
      return { action: 'pause', reason: '无有效非人工参与方' };
    }

    const speaker =
      forcedSpeaker && participants.includes(forcedSpeaker)
        ? forcedSpeaker
        : participants[(nextRound - 1) % participants.length]!;

    const topic = session.goal || session.title || '当前议题';
    const preset = getDebatePreset(session.debatePreset);
    const role = getRoleDirective(session.debatePreset, speaker);
    const roleLine = role ? `\n你的角色职责：${role}` : '';
    const prompt = `@${speaker} [自主讨论 · ${preset.badge} · 第 ${nextRound}/${session.maxRounds} 轮] 请围绕议题「${topic}」发表针对性评审或推进落地（直接切中要害，勿客套）。${roleLine}\n若你认为方案已经充分收敛可结案，请在末尾另起一行输出 \`[CONSENSUS]\`。`;

    return {
      action: 'dispatch_single',
      speakers: [speaker],
      promptBySpeaker: { [speaker]: prompt },
      reason: `轮转派发给 @${speaker}`,
    };
  }

  onAgentReply(ctx: StrategyContext, _reply: AgentReplyEvent): TurnDecision {
    const { session, quorum } = ctx;
    if (session.stepOnly) {
      return { action: 'pause', reason: `单步执行完成 (第 ${session.currentRound}/${session.maxRounds} 轮)` };
    }
    const consensusReached = session.consensusVotes.length >= quorum;
    const roundsExhausted = session.currentRound >= session.maxRounds;

    if (session.autoVerifyCmd && (consensusReached || roundsExhausted)) {
      return { action: 'verify_gate', reason: '进入结案前自动验证门禁' };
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
    return { action: 'dispatch_single', reason: '继续下一轮轮转讨论' };
  }
}

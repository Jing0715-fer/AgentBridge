import { getRoleDirective } from '../../../shared/constants.js';
import { RoundRobinStrategy } from './round-robin.js';
import type { AgentReplyEvent, OrchestrationStrategy, StrategyContext, TurnDecision } from './types.js';

export class ParallelBlindStrategy implements OrchestrationStrategy {
  readonly id = 'parallel_blind' as const;
  private readonly fallback = new RoundRobinStrategy();

  planNextTurn(ctx: StrategyContext): TurnDecision {
    const { session, participants, nextRound } = ctx;
    if (session.currentRound >= session.maxRounds) {
      return { action: 'finalize', reason: `已达到设定轮数上限 (${session.maxRounds} 轮)` };
    }
    if (participants.length === 0) {
      return { action: 'pause', reason: '无有效非人工参与方' };
    }

    const topic = session.goal || session.title || '当前议题';

    // Round 1: isolated parallel fan-out to prevent anchoring bias
    if (nextRound === 1 && participants.length >= 2) {
      const promptBySpeaker: Record<string, string> = {};
      for (const p of participants) {
        const role = getRoleDirective(session.debatePreset, p);
        promptBySpeaker[p] = `@${p} [并行盲审 · 第 ${nextRound}/${session.maxRounds} 轮 · 独立盲审] 你正在参与并行盲审首轮（看不到其他 Agent 的同期答案，避免锚定偏差）。请围绕议题「${topic}」独立给出你的最佳方案、核心权衡与关键风险清单。${role ? `\n你的独立角色：${role}` : ''}`;
      }
      return {
        action: 'dispatch_parallel',
        speakers: [...participants],
        promptBySpeaker,
        reason: '并行盲审首轮并发派发',
      };
    }

    // Round 2: cross-critique synthesis by the judge (first participant)
    if (nextRound === 2 && participants.length >= 2) {
      const judge = participants[0]!;
      const names = participants.map((p) => `@${p}`).join('、');
      const prompt = `@${judge} [并行盲审 · 第 ${nextRound}/${session.maxRounds} 轮 · 交叉裁决与综合收敛] 上一轮已完成 ${names} 的多方独立盲审。请直接对比各份独立方案的结构性差异、吸收各自最强设计、指出被多数人忽略的盲区，输出最终融合方案与行动清单；若方案已成熟请在末尾另起一行输出 [CONSENSUS]。议题：「${topic}」`;
      return {
        action: 'dispatch_single',
        speakers: [judge],
        promptBySpeaker: { [judge]: prompt },
        reason: `并行盲审第 2 轮交叉综合裁决 (@${judge})`,
      };
    }

    return this.fallback.planNextTurn(ctx);
  }

  onAgentReply(ctx: StrategyContext, reply: AgentReplyEvent): TurnDecision {
    return this.fallback.onAgentReply(ctx, reply);
  }
}

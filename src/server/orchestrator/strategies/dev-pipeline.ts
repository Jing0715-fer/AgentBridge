import { getDebatePreset, getRoleDirective } from '../../../shared/constants.js';
import type { AgentReplyEvent, OrchestrationStrategy, StrategyContext, TurnDecision } from './types.js';

/**
 * 3-stage engineering pipeline strategy:
 * - Stage 1 (Round 1): Architecture & minimal task breakdown
 * - Stage 2 (Coding rounds): Surgical [PATCH-FILE] / [WRITE-FILE] implementation
 * - Stage 3 (Verify & Fix): Run auto-verify gate after every coding turn and iterate until green
 */
export class DevPipelineStrategy implements OrchestrationStrategy {
  readonly id = 'dev_pipeline' as const;

  planNextTurn(ctx: StrategyContext): TurnDecision {
    const { session, participants, nextRound, forcedSpeaker } = ctx;
    if (session.currentRound >= session.maxRounds) {
      return { action: 'finalize', reason: `研发流水线达到设定轮数上限 (${session.maxRounds} 轮)` };
    }
    if (participants.length === 0) {
      return { action: 'pause', reason: '无有效非人工参与方' };
    }

    const speaker =
      forcedSpeaker && participants.includes(forcedSpeaker)
        ? forcedSpeaker
        : participants[(nextRound - 1) % participants.length]!;

    const topic = session.goal || session.title || '研发任务';
    const preset = getDebatePreset(session.debatePreset);
    const role = getRoleDirective(session.debatePreset, speaker);
    const stageHint =
      nextRound === 1
        ? session.requirePlanApproval
          ? [
              '【阶段 1 · 方案规划与 Task DAG 拆解（待人工审批）】请先不要直接写盘修改代码，而是输出简洁的设计摘要与结构化任务拆分块：',
              '```plan-json',
              `{"summary":"一句话方案摘要","tasks":[{"id":"t1","title":"任务标题","description":"具体改动说明","ownerAgent":"${participants[0] || speaker}","dependsOn":[],"files":["src/example.ts"]}]}`,
              '```',
              `可用负责 Agent: ${participants.map((p) => '@' + p).join(', ')}。无文件冲突且无依赖的子任务将自动并行派发。`,
            ].join('\n')
          : '【阶段 1 · 需求拆解与最小改动设计】请明确目标文件、接口契约与验收命令。'
        : nextRound < session.maxRounds
          ? '【阶段 2 · 编码落盘与补丁交付】请输出精准的 [PATCH-FILE] 或 [WRITE-FILE] 改动，若上一轮验证失败请针对报错根因修复。'
          : '【阶段 3 · 终局核验与收敛】请确认所有测试/类型检查通过并给出交付摘要，确认无误后在末尾输出 `[CONSENSUS]`。';

    const silentRule = session.silentContract
      ? '\n【静默契约模式 (Silent Contract) 已启用】严禁寒暄、复述上下文或长篇架构散文；除结构化 [PATCH-FILE]/[WRITE-FILE] 补丁、验证命令、最多 3 行阻塞/根因说明及必要时的 `[CONSENSUS]` 外，禁止输出任何冗余文本。'
      : '';

    const prompt = `@${speaker} [研发流水线 · ${preset.badge} · 第 ${nextRound}/${session.maxRounds} 轮] 议题：「${topic}」\n${stageHint}${role ? `\n你的角色职责：${role}` : ''}${silentRule}\n仅在改动已落盘且验绿无误时输出 \`[CONSENSUS]\`。`;

    return {
      action: 'dispatch_single',
      speakers: [speaker],
      promptBySpeaker: { [speaker]: prompt },
      reason: `研发流水线第 ${nextRound} 轮派发给 @${speaker}`,
    };
  }

  onAgentReply(ctx: StrategyContext, reply: AgentReplyEvent): TurnDecision {
    const { session, quorum } = ctx;
    // M6 Level-1 Plan Approval Gate: pause after Round 1 planning for human review
    if (session.requirePlanApproval && session.currentRound === 1 && !session.pendingPlan) {
      return {
        action: 'await_plan_approval',
        reason: '第 1 轮实施方案已生成，等待人工审批后开始执行',
      };
    }
    if (session.stepOnly) {
      return { action: 'pause', reason: `单步执行完成 (第 ${session.currentRound}/${session.maxRounds} 轮)` };
    }
    const consensusReached = session.consensusVotes.length >= quorum;
    const roundsExhausted = session.currentRound >= session.maxRounds;

    // In dev_pipeline, trigger auto-verification gate whenever autoVerifyCmd is configured
    if (session.autoVerifyCmd) {
      return {
        action: 'verify_gate',
        nextForcedSpeaker: reply.nextSpeaker ?? undefined,
        reason: '研发流水线自动执行验证门禁',
      };
    }

    if (consensusReached) {
      return {
        action: 'finalize',
        reason: `研发流水线达成共识 (${session.consensusVotes.map((v) => '@' + v).join(', ')})`,
      };
    }
    if (roundsExhausted) {
      return { action: 'finalize', reason: `研发流水线达到轮数上限 (${session.maxRounds} 轮)` };
    }
    return {
      action: 'dispatch_single',
      nextForcedSpeaker: reply.nextSpeaker ?? undefined,
      reason: '研发流水线进入下一轮',
    };
  }
}

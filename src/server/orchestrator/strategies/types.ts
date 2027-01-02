import type { Session } from '../../../shared/schemas.js';

export type StrategyId = 'round_robin' | 'parallel_blind' | 'dynamic_router' | 'dev_pipeline';

export interface TurnDecision {
  action: 'dispatch_single' | 'dispatch_parallel' | 'await_plan_approval' | 'verify_gate' | 'finalize' | 'pause';
  speakers?: string[];
  promptBySpeaker?: Record<string, string>;
  nextForcedSpeaker?: string;
  reason: string;
}

export interface StrategyContext {
  session: Session;
  participants: string[];
  nextRound: number;
  quorum: number;
  forcedSpeaker?: string;
  recommendedSpeaker?: string;
}

export interface AgentReplyEvent {
  senderId: string;
  content: string;
  votedConsensus: boolean;
  consensusScore: number | null;
  nextSpeaker: string | null;
  roundNumber: number | null;
}

export interface OrchestrationStrategy {
  readonly id: StrategyId;
  planNextTurn(ctx: StrategyContext): TurnDecision;
  onAgentReply(ctx: StrategyContext, reply: AgentReplyEvent): TurnDecision;
}

import type { Session, SessionStatus, StateTransition } from '../../shared/schemas.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';

/**
 * Deterministic allowed state transition table for autonomous sessions.
 */
export const VALID_TRANSITIONS: Record<SessionStatus, ReadonlyArray<SessionStatus>> = {
  idle: ['idle', 'running', 'waiting_agent', 'awaiting_approval', 'paused', 'stopped', 'completed'],
  running: ['running', 'waiting_agent', 'awaiting_approval', 'verifying', 'paused', 'completed', 'stopped'],
  waiting_agent: ['waiting_agent', 'running', 'awaiting_approval', 'verifying', 'paused', 'completed', 'stopped'],
  awaiting_approval: ['awaiting_approval', 'running', 'paused', 'stopped', 'completed'],
  verifying: ['verifying', 'running', 'paused', 'completed', 'stopped'],
  paused: ['paused', 'running', 'waiting_agent', 'awaiting_approval', 'stopped', 'completed'],
  completed: ['completed', 'running', 'paused', 'stopped'],
  stopped: ['stopped', 'running', 'idle'],
};

export function canTransition(fromStatus: SessionStatus, toStatus: SessionStatus): boolean {
  return VALID_TRANSITIONS[fromStatus]?.includes(toStatus) ?? false;
}

export function assertValidTransition(fromStatus: SessionStatus, toStatus: SessionStatus): void {
  if (!canTransition(fromStatus, toStatus)) {
    throw new Error(`非法会话状态跃迁: ${fromStatus} -> ${toStatus}`);
  }
}

export function recordStateTransition(
  store: AgentBridgeStore,
  sess: Session,
  toStatus: SessionStatus,
  reason: string,
  speaker?: string | null
): StateTransition {
  const tr: StateTransition = {
    id: uid('tr'),
    sessionId: sess.id,
    fromStatus: sess.status,
    toStatus,
    round: sess.currentRound,
    maxRounds: sess.maxRounds,
    speaker: speaker !== undefined ? speaker : sess.currentSpeaker,
    reason: reason.slice(0, 180),
    at: nowIso(),
  };
  store.addStateTransition(tr);
  return tr;
}

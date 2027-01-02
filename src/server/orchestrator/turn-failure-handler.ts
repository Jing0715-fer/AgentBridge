import type { Session } from '../../shared/schemas.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso } from '../utils/ids.js';
import { resumeSessionFromCheckpoint } from './checkpoint.js';
import { recordStateTransition } from './state-machine.js';

export interface TurnFailureDeps {
  store: AgentBridgeStore;
  sse: SseBroker;
  failoverAttemptedEpoch: Map<string, number>;
  pickParetoSpeaker: (candidates: string[]) => string | undefined;
  saveAndBroadcast: (sess: Session) => void;
  completeBlindBatch: (sess: Session, expectedEpoch: number) => void;
  scheduleNextTurn: (sessionId: string, expectedEpoch: number, delayMs?: number, forcedSpeaker?: string) => void;
  finalizeSession: (sess: Session, reason: string) => void;
}

export function handleAgentTurnFailure(
  deps: TurnFailureDeps,
  sessionId: string | null,
  failedAgentId: string,
  errorMsg: string,
  expectedEpoch?: number
): void {
  const { store, sse } = deps;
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
      deps.completeBlindBatch(sess, sess.turnEpoch);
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
      deps.failoverAttemptedEpoch.get(sess.id) !== sess.turnEpoch;
    if (canAutoHeal) {
      const altParticipants = sess.participants.filter((p) => p !== 'you' && p !== failedAgentId);
      if (altParticipants.length > 0) {
        const altSpeaker = deps.pickParetoSpeaker(altParticipants) || altParticipants[0]!;
        const restored = resumeSessionFromCheckpoint(store, sess.id);
        const nextEpoch = sess.turnEpoch + 1;
        deps.failoverAttemptedEpoch.set(sess.id, nextEpoch);
        sess.status = 'running';
        sess.consecutiveErrors = 0;
        sess.turnEpoch = nextEpoch;
        sess.currentSpeaker = altSpeaker;
        deps.saveAndBroadcast(sess);
        const tr = store.addTrace({
          level: 'warn',
          sessionId: sess.id,
          messageId: null,
          senderId: 'self-heal',
          targetId: altSpeaker,
          summary: `自愈降级：@${failedAgentId} 连续失败 ${maxFailures} 次，已${restored ? `回滚检查点 ${restored.checkpoint.id} 并` : ''}切换至备选 @${altSpeaker}`,
        });
        sse.broadcast('trace', tr);
        deps.scheduleNextTurn(sess.id, sess.turnEpoch, 500, altSpeaker);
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
    deps.finalizeSession(sess, `达到轮数上限 (末尾 @${failedAgentId} 失败)`);
    return;
  }
  sess.status = 'running';
  sess.updatedAt = nowIso();
  store.upsertSession(sess);
  sse.broadcast('session_updated', sess);
  deps.scheduleNextTurn(sess.id, sess.turnEpoch);
}

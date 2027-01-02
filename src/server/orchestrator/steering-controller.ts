import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';

export type SteeringMode = 'queue_next' | 'interrupt_now';

export interface SteeringDirective {
  id: string;
  sessionId: string;
  mode: SteeringMode;
  instruction: string;
  targetAgent: string | null;
  createdAt: string;
  consumedAt: string | null;
}

export interface ConsumedSteeringBatch {
  directives: SteeringDirective[];
  forcedSpeaker?: string;
  promptPrefix: string;
}

/**
 * Per-session dual-mode Live Steering queue:
 * - `queue_next`: prioritizes human correction on the next turn without killing in-flight work.
 * - `interrupt_now`: aborts active turn immediately, bumps turnEpoch, and re-runs with directive.
 */
export class SteeringController {
  private readonly queues = new Map<string, SteeringDirective[]>();
  private readonly history = new Map<string, SteeringDirective[]>();

  enqueue(input: {
    sessionId: string;
    mode: SteeringMode;
    instruction: string;
    targetAgent?: string | null;
  }): SteeringDirective {
    const clean = String(input.instruction || '').trim();
    if (!clean) throw new Error('纠偏指令不能为空');
    const directive: SteeringDirective = {
      id: uid('steer'),
      sessionId: input.sessionId,
      mode: input.mode,
      instruction: clean.slice(0, 4000),
      targetAgent: input.targetAgent?.trim() ? input.targetAgent.trim().toLowerCase() : null,
      createdAt: nowIso(),
      consumedAt: null,
    };
    const q = this.queues.get(input.sessionId) || [];
    if (input.mode === 'interrupt_now') {
      q.unshift(directive);
    } else {
      q.push(directive);
    }
    this.queues.set(input.sessionId, q.slice(0, 20));
    return directive;
  }

  list(sessionId: string): { pending: SteeringDirective[]; recent: SteeringDirective[] } {
    return {
      pending: [...(this.queues.get(sessionId) || [])],
      recent: [...(this.history.get(sessionId) || [])].slice(-20),
    };
  }

  hasPending(sessionId: string): boolean {
    return (this.queues.get(sessionId)?.length || 0) > 0;
  }

  cancel(sessionId: string, steerId: string): boolean {
    const q = this.queues.get(sessionId);
    if (!q) return false;
    const idx = q.findIndex((d) => d.id === steerId);
    if (idx === -1) return false;
    q.splice(idx, 1);
    if (q.length === 0) this.queues.delete(sessionId);
    return true;
  }

  clearSession(sessionId: string): void {
    this.queues.delete(sessionId);
  }

  consumeNextBatch(sessionId: string): ConsumedSteeringBatch | null {
    const q = this.queues.get(sessionId);
    if (!q || q.length === 0) return null;
    this.queues.delete(sessionId);
    const ts = nowIso();
    const consumed = q.map((d) => ({ ...d, consumedAt: ts }));

    const hist = this.history.get(sessionId) || [];
    hist.push(...consumed);
    this.history.set(sessionId, hist.slice(-40));

    const firstWithTarget = consumed.find((d) => d.targetAgent);
    const lines = consumed.map(
      (d, idx) => `${idx + 1}. [${d.mode === 'interrupt_now' ? '紧急打断纠偏' : '优先插队纠偏'}] ${d.instruction}`
    );
    const promptPrefix = [
      '【人工实时纠偏指令（Live Steering · 必须最优先遵循）】',
      ...lines,
      '请先响应上述纠偏要求，再推进当前阶段任务。',
    ].join('\n');

    return {
      directives: consumed,
      forcedSpeaker: firstWithTarget?.targetAgent || undefined,
      promptPrefix,
    };
  }

  consumeAndNotify(
    store: AgentBridgeStore,
    sse: SseBroker,
    sessionId: string,
    participants: string[],
    nextRound: number,
    currentForced?: string
  ): { batch: ConsumedSteeringBatch | null; forcedSpeaker?: string } {
    const batch = this.consumeNextBatch(sessionId);
    if (!batch) return { batch: null, forcedSpeaker: currentForced };
    const forcedSpeaker =
      batch.forcedSpeaker && participants.includes(batch.forcedSpeaker) ? batch.forcedSpeaker : currentForced;
    sse.broadcast('steering_consumed', {
      sessionId,
      count: batch.directives.length,
      forcedSpeaker: forcedSpeaker || null,
      at: nowIso(),
    });
    const tr = store.addTrace({
      level: 'info',
      sessionId,
      messageId: null,
      senderId: 'live-steering',
      targetId: forcedSpeaker || null,
      summary: `已消费 ${batch.directives.length} 条实时纠偏指令并置顶注入第 ${nextRound} 轮`,
    });
    sse.broadcast('trace', tr);
    return { batch, forcedSpeaker };
  }
}

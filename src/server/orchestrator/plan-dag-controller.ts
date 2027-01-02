import type { Message, PendingPlanTask, Session, SessionTask } from '../../shared/schemas.js';
import { dispatchApprovalRequiredWebhook } from '../control-plane/chatops-approvals.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';
import { parsePlanAndTasksBlock, sanitizeTaskDag } from './directive-parser.js';
import { recordStateTransition } from './state-machine.js';

export interface PlanDagDeps {
  store: AgentBridgeStore;
  sse: SseBroker;
  clearSessionTimers: (sessionId: string) => void;
  scheduleNextTurn: (sessionId: string, expectedEpoch: number, delayMs?: number, forcedSpeaker?: string) => void;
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
  finalizeSession: (sess: Session, reason: string) => void;
  setBlindTimer: (sessionId: string, timer: ReturnType<typeof setTimeout>) => void;
  clearBlindTimer: (sessionId: string) => void;
  completeBlindBatch: (sess: Session, expectedEpoch: number) => void;
}

/**
 * Selects a conflict-free wave of ready DAG tasks whose dependencies are all terminal
 * ('completed' | 'skipped'), guaranteeing distinct ownerAgents and disjoint target files.
 */
export function selectConflictFreeTaskWave(tasks: SessionTask[], validParticipants: string[]): SessionTask[] {
  const statusById = new Map(tasks.map((t) => [t.id, t.status]));
  const ready = tasks.filter(
    (t) =>
      t.status === 'pending' &&
      t.dependsOn.every((depId) => {
        const st = statusById.get(depId);
        return st === 'completed' || st === 'skipped' || st === undefined;
      })
  );
  if (ready.length === 0) return [];

  const wave: SessionTask[] = [];
  const usedOwners = new Set<string>();
  const usedFiles = new Set<string>();
  const fallbackOwner = validParticipants[0] || 'codex';

  for (const task of ready) {
    const owner = validParticipants.includes(task.ownerAgent) ? task.ownerAgent : fallbackOwner;
    if (usedOwners.has(owner)) continue;
    const normFiles = task.files.map((f) => f.replace(/\\/g, '/').toLowerCase()).filter(Boolean);
    if (normFiles.some((f) => usedFiles.has(f))) continue;

    wave.push(owner === task.ownerAgent ? task : { ...task, ownerAgent: owner });
    usedOwners.add(owner);
    for (const f of normFiles) usedFiles.add(f);
  }
  return wave;
}

export function dispatchPendingTaskDagWave(
  deps: PlanDagDeps,
  sess: Session,
  participants: string[],
  nextRound: number,
  expectedEpoch: number,
  blindTimeoutMs: number
): boolean {
  const { store, sse, createAndRouteMessage, pauseSession, finalizeSession } = deps;
  const allTasks = store.listSessionTasks(sess.id);
  const hasPendingTasks = allTasks.some((t) => t.status === 'pending');
  if (!hasPendingTasks) return false;

  if (sess.currentRound >= sess.maxRounds) {
    finalizeSession(sess, `达到设定轮数上限 (${sess.maxRounds} 轮)，仍有未完成子任务`);
    return true;
  }
  const wave = selectConflictFreeTaskWave(allTasks, participants);
  if (wave.length === 0) {
    pauseSession(sess.id, 'Task DAG 存在阻塞子任务（前置依赖失败或未就绪），已暂停等待人工处理');
    return true;
  }
  const ts = nowIso();
  for (const t of wave) {
    store.upsertSessionTask({ ...t, status: 'running', updatedAt: ts });
  }
  sse.broadcast('tasks_updated', { sessionId: sess.id, tasks: store.listSessionTasks(sess.id) });

  const buildTaskPrompt = (t: SessionTask) => {
    const filesHint = t.files.length > 0 ? `\n目标文件：${t.files.join(', ')}` : '';
    const descHint = t.description ? `\n任务详情：${t.description}` : '';
    const silentRule = sess.silentContract
      ? '\n【静默契约已启用】仅输出 [PATCH-FILE]/[WRITE-FILE] 补丁、验证命令与简短完成结论。'
      : '';
    return `@${t.ownerAgent} [Task DAG · ${t.id} · 第 ${nextRound}/${sess.maxRounds} 轮] 请完成子任务：「${t.title}」${filesHint}${descHint}${silentRule}\n完成后请简要总结改动结果。`;
  };

  if (wave.length >= 2) {
    const batchId = uid('dag');
    const taskMap: Record<string, string> = {};
    for (const t of wave) taskMap[t.ownerAgent] = t.id;
    sess.activeBlindBatch = {
      id: batchId,
      round: nextRound,
      expected: wave.map((t) => t.ownerAgent),
      received: [],
      failed: [],
      startedAt: ts,
      completedAt: null,
      kind: 'task_dag',
      taskMap,
    };
    sess.status = 'waiting_agent';
    sess.currentSpeaker = null;
    sess.updatedAt = ts;
    store.upsertSession(sess);
    sse.broadcast('session_updated', sess);

    const bt = setTimeout(() => {
      deps.clearBlindTimer(sess.id);
      const latest = store.getSession(sess.id);
      if (!latest || latest.turnEpoch !== expectedEpoch || latest.activeBlindBatch?.id !== batchId) return;
      for (const p of latest.activeBlindBatch.expected) {
        if (!latest.activeBlindBatch.received.includes(p) && !latest.activeBlindBatch.failed.includes(p)) {
          latest.activeBlindBatch.failed.push(p);
          const mappedTaskId = latest.activeBlindBatch.taskMap?.[p];
          if (mappedTaskId) {
            const tk = store.getSessionTask(latest.id, mappedTaskId);
            if (tk && tk.status === 'running') {
              store.upsertSessionTask({ ...tk, status: 'failed', resultSummary: '并行子任务执行超时', updatedAt: nowIso() });
            }
          }
        }
      }
      sse.broadcast('tasks_updated', { sessionId: latest.id, tasks: store.listSessionTasks(latest.id) });
      deps.completeBlindBatch(latest, expectedEpoch);
    }, blindTimeoutMs);
    if (typeof bt.unref === 'function') bt.unref();
    deps.setBlindTimer(sess.id, bt);

    for (const t of wave) {
      createAndRouteMessage({
        channelId: sess.channelId,
        sessionId: sess.id,
        senderId: sess.executionEngine === 'sandbox' ? t.ownerAgent : 'you',
        content:
          sess.executionEngine === 'sandbox'
            ? `[沙箱 Task DAG · ${t.id}] @${t.ownerAgent} 已并行完成子任务「${t.title}」。`
            : buildTaskPrompt(t),
        roundNumber: nextRound,
        sourceTransport: sess.executionEngine === 'sandbox' ? 'sandbox' : 'orchestrator',
        bypassRateLimit: true,
        expectedEpoch,
      });
    }
    return true;
  }

  const singleTask = wave[0]!;
  sess.currentSpeaker = singleTask.ownerAgent;
  sess.status = 'waiting_agent';
  sess.updatedAt = ts;
  store.upsertSession(sess);
  sse.broadcast('session_updated', sess);

  createAndRouteMessage({
    channelId: sess.channelId,
    sessionId: sess.id,
    senderId: sess.executionEngine === 'sandbox' ? singleTask.ownerAgent : 'you',
    content:
      sess.executionEngine === 'sandbox'
        ? `[沙箱 Task DAG · ${singleTask.id}] @${singleTask.ownerAgent} 已完成子任务「${singleTask.title}」。`
        : buildTaskPrompt(singleTask),
    roundNumber: nextRound,
    sourceTransport: sess.executionEngine === 'sandbox' ? 'sandbox' : 'orchestrator',
    bypassRateLimit: true,
    expectedEpoch,
  });
  return true;
}

export function pauseForPlanApproval(
  deps: Pick<PlanDagDeps, 'store' | 'sse' | 'clearSessionTimers'>,
  sess: Session,
  msg: Message,
  participants: string[],
  reason: string
): void {
  const { store, sse, clearSessionTimers } = deps;
  const parsedPlan = parsePlanAndTasksBlock(msg.content, participants);
  const ts = nowIso();
  clearSessionTimers(sess.id);
  recordStateTransition(store, sess, 'awaiting_approval', reason, msg.senderId);
  sess.pendingPlan = {
    summary: parsedPlan.summary,
    tasks: parsedPlan.tasks,
    proposedBy: msg.senderId,
    proposedAt: ts,
    sourceMessageId: msg.id,
  };
  sess.status = 'awaiting_approval';
  sess.currentSpeaker = null;
  sess.stepOnly = false;
  sess.turnEpoch += 1;
  sess.updatedAt = ts;
  store.upsertSession(sess);

  store.clearSessionTasks(sess.id);
  for (const pt of parsedPlan.tasks) {
    store.upsertSessionTask({
      id: pt.id,
      sessionId: sess.id,
      title: pt.title,
      description: pt.description || '',
      ownerAgent: pt.ownerAgent,
      dependsOn: pt.dependsOn || [],
      files: pt.files || [],
      status: 'pending',
      resultSummary: '',
      createdAt: ts,
      updatedAt: ts,
    });
  }
  sse.broadcast('tasks_updated', { sessionId: sess.id, tasks: store.listSessionTasks(sess.id) });
  sse.broadcast('session_updated', sess);
  sse.broadcast('plan_approval_requested', { sessionId: sess.id, pendingPlan: sess.pendingPlan });
  void dispatchApprovalRequiredWebhook(store, {
    kind: 'plan_gate',
    targetId: sess.id,
    sessionId: sess.id,
    title: `方案审批门禁: ${sess.title}`,
    summary: parsedPlan.summary || `待确认 ${parsedPlan.tasks.length} 项子任务`,
    approveAction: 'approve_plan',
    rejectAction: 'reject_plan',
  }).catch(() => {});
}

export function approvePlanAndSchedule(
  deps: Pick<PlanDagDeps, 'store' | 'sse' | 'clearSessionTimers' | 'scheduleNextTurn' | 'createAndRouteMessage'>,
  sessionId: string,
  opts: { summary?: string; tasks?: PendingPlanTask[]; note?: string } = {}
): Session {
  const { store, sse, clearSessionTimers, scheduleNextTurn, createAndRouteMessage } = deps;
  const sess = store.getSession(sessionId);
  if (!sess) throw new Error('会话不存在');
  if (sess.status !== 'awaiting_approval' && !sess.pendingPlan) {
    throw new Error('当前会话未处于待审批方案状态');
  }

  const participants = sess.participants.filter((p) => p !== 'you');
  const sourceTasks = opts.tasks ?? sess.pendingPlan?.tasks ?? [];
  const cleanTasks = sanitizeTaskDag(sourceTasks, participants);
  const ts = nowIso();

  if (cleanTasks.length > 0) {
    store.clearSessionTasks(sess.id);
    for (const pt of cleanTasks) {
      store.upsertSessionTask({
        id: pt.id,
        sessionId: sess.id,
        title: pt.title,
        description: pt.description || '',
        ownerAgent: pt.ownerAgent,
        dependsOn: pt.dependsOn || [],
        files: pt.files || [],
        status: 'pending',
        resultSummary: '',
        createdAt: ts,
        updatedAt: ts,
      });
    }
    sse.broadcast('tasks_updated', { sessionId: sess.id, tasks: store.listSessionTasks(sess.id) });
  }

  clearSessionTimers(sess.id);
  recordStateTransition(store, sess, 'running', `人工已批准实施方案 (${cleanTasks.length} 项任务)`);
  sess.pendingPlan = null;
  sess.status = 'running';
  sess.turnEpoch += 1;
  sess.updatedAt = ts;
  store.upsertSession(sess);
  sse.broadcast('session_updated', sess);

  const noteLine = opts.note?.trim() ? `\n补充指令：${opts.note.trim()}` : '';
  createAndRouteMessage({
    channelId: sess.channelId,
    sessionId: sess.id,
    senderId: 'you',
    content: `[Plan 审批通过 · 已启动执行]\n已批准 ${cleanTasks.length} 项任务${opts.summary ? `：${opts.summary}` : ''}。${noteLine}`,
    sourceTransport: 'system-banner',
    bypassRateLimit: true,
  });

  scheduleNextTurn(sess.id, sess.turnEpoch, 200);
  return sess;
}

export function rejectPlanAndReplan(
  deps: Pick<PlanDagDeps, 'store' | 'sse' | 'clearSessionTimers' | 'scheduleNextTurn' | 'createAndRouteMessage'>,
  sessionId: string,
  feedback: string
): Session {
  const { store, sse, clearSessionTimers, scheduleNextTurn, createAndRouteMessage } = deps;
  const sess = store.getSession(sessionId);
  if (!sess) throw new Error('会话不存在');
  if (sess.status !== 'awaiting_approval' && !sess.pendingPlan) {
    throw new Error('当前会话未处于待审批方案状态');
  }

  const cleanFeedback = String(feedback || '').trim() || '请重新细化方案并拆分清晰的子任务依赖。';
  const ts = nowIso();
  clearSessionTimers(sess.id);
  store.clearSessionTasks(sess.id);
  sse.broadcast('tasks_updated', { sessionId: sess.id, tasks: [] });

  recordStateTransition(store, sess, 'running', `人工退回方案并要求重规划: ${cleanFeedback.slice(0, 80)}`);
  sess.pendingPlan = null;
  sess.currentRound = Math.max(0, sess.currentRound - 1);
  sess.status = 'running';
  sess.turnEpoch += 1;
  sess.updatedAt = ts;
  store.upsertSession(sess);
  sse.broadcast('session_updated', sess);

  createAndRouteMessage({
    channelId: sess.channelId,
    sessionId: sess.id,
    senderId: 'you',
    content: `[Plan 审批退回 · 请重新规划]\n修改意见：${cleanFeedback}`,
    sourceTransport: 'system-banner',
    bypassRateLimit: true,
  });

  scheduleNextTurn(sess.id, sess.turnEpoch, 200);
  return sess;
}

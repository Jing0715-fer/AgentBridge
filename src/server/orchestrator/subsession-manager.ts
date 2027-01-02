import {
  BudgetPolicySchema,
  DEFAULT_BUDGET_POLICY,
  SessionSchema,
  type BudgetPolicy,
  type DebatePresetId,
  type Session,
} from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { DEFAULT_DLP_POLICY, scanAndRedactText } from '../security/dlp-redactor.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { evaluateSessionBudget } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import { buildSessionDigest } from './digest-adr.js';

export const MAX_SUBSESSION_DEPTH = 1;
export const MAX_CHILDREN_PER_SESSION = 5;
export const SUBSESSION_BUDGET_RATIO = 0.4;
export const SUBSESSION_MAX_ROUNDS_CAP = 4;

export interface SpawnSubSessionInput {
  title: string;
  goal?: string;
  participants?: string[];
  debatePreset?: DebatePresetId;
  maxRounds?: number;
  isolateWorktree?: boolean;
  autoStart?: boolean;
  budgetPolicy?: Partial<BudgetPolicy>;
  triggeredByTool?: boolean;
}

export interface SpawnSubSessionResult {
  child: Session;
  parentId: string;
  depth: number;
  worktreeProvisioned: boolean;
  worktreeFallbackReason: string | null;
}

export interface HarvestResult {
  parentId: string;
  childId: string;
  pinId: string;
  messageId: string;
  redactedSummary: string;
  dlpRedacted: boolean;
}

/**
 * Computes child budget capped strictly at <= 40% of the parent session's remaining quota.
 */
export function computeChildBudgetPolicy(
  store: AgentBridgeStore,
  parent: Session,
  requested?: Partial<BudgetPolicy>
): BudgetPolicy {
  const status = evaluateSessionBudget(store, parent);
  const limits = parent.budgetPolicy ?? DEFAULT_BUDGET_POLICY;
  const remDur = Math.max(0, limits.maxTotalDurationSec - status.usage.totalDurationSec);
  const remTok = Math.max(0, limits.maxEstimatedTokens - status.usage.totalTokens);
  const remUsd = Math.max(0, limits.maxEstimatedUsd - status.usage.estimatedUsd);

  const capDur = Math.max(30, Math.floor(remDur * SUBSESSION_BUDGET_RATIO));
  const capTok = Math.max(2000, Math.floor(remTok * SUBSESSION_BUDGET_RATIO));
  const capUsd = Math.max(0.01, Number((remUsd * SUBSESSION_BUDGET_RATIO).toFixed(4)));
  const capFail = Math.max(1, Math.min(limits.maxConsecutiveFailures, 3));

  return BudgetPolicySchema.parse({
    maxTotalDurationSec: Math.min(capDur, requested?.maxTotalDurationSec ?? capDur),
    maxEstimatedTokens: Math.min(capTok, requested?.maxEstimatedTokens ?? capTok),
    maxEstimatedUsd: Math.min(capUsd, requested?.maxEstimatedUsd ?? capUsd),
    maxConsecutiveFailures: Math.min(capFail, requested?.maxConsecutiveFailures ?? capFail),
  });
}

function assertParentCanSpawn(
  store: AgentBridgeStore,
  parentId: string,
  additionalCount: number,
  triggeredByTool?: boolean
): Session {
  const parent = store.getSession(parentId);
  if (!parent) throw new Error('父会话不存在');
  const parentDepth = Number(parent.depth ?? 0);
  if (parentDepth >= MAX_SUBSESSION_DEPTH || parent.parentSessionId) {
    throw new Error(`禁止递归派生孙会话：子会话最大深度上限为 maxDepth = ${MAX_SUBSESSION_DEPTH}`);
  }
  if (triggeredByTool && parent.allowAutoSpawnSubsessions === false) {
    throw new Error('当前父会话已关闭自动派生子会话策略 (allowAutoSpawnSubsessions = false)');
  }
  const existing = store.listChildSessions(parentId);
  if (existing.length + additionalCount > MAX_CHILDREN_PER_SESSION) {
    throw new Error(
      `子会话数量超限：单个父会话最多允许 ${MAX_CHILDREN_PER_SESSION} 个子会话（当前已有 ${existing.length} 个，本次请求 ${additionalCount} 个）`
    );
  }
  return parent;
}

export async function spawnSubSession(
  ctx: AppContext,
  parentId: string,
  input: SpawnSubSessionInput
): Promise<SpawnSubSessionResult> {
  const parent = assertParentCanSpawn(ctx.store, parentId, 1, input.triggeredByTool);
  const title = String(input.title || '').trim().slice(0, 120);
  if (!title) throw new Error('子会话标题不能为空');

  const knownAgents = new Set(ctx.store.listAgents().map((a) => a.id));
  const reqParts = Array.isArray(input.participants)
    ? input.participants.map((p) => p.replace(/^@/, '').toLowerCase()).filter((id) => knownAgents.has(id))
    : [];
  const participants = reqParts.length > 0 ? reqParts : parent.participants.filter((p) => p !== 'you');
  const effectiveParticipants = participants.length > 0 ? participants : ['codex'];

  const childBudget = computeChildBudgetPolicy(ctx.store, parent, input.budgetPolicy);
  const maxRounds = Math.min(SUBSESSION_MAX_ROUNDS_CAP, Math.max(1, Number(input.maxRounds) || 3));
  const ts = nowIso();
  const childId = uid('sub');

  const child = SessionSchema.parse({
    id: childId,
    title,
    autoTitle: false,
    goal: (input.goal || title).trim().slice(0, 4000),
    workspaceDir: parent.workspaceDir,
    channelId: parent.channelId,
    participants: effectiveParticipants,
    sessionMode: effectiveParticipants.length === 1 && effectiveParticipants[0] === 'gemini' ? 'solo_gemini' : 'multi_agent',
    geminiModel: parent.geminiModel,
    geminiMode: parent.geminiMode,
    executionEngine: parent.executionEngine,
    debatePreset: input.debatePreset || 'balanced',
    autoVerifyCmd: parent.autoVerifyCmd,
    requireVerifyBeforeConsensus: false,
    silentContract: true,
    maxRounds,
    cooldownSec: parent.cooldownSec,
    isolationMode: input.isolateWorktree ? 'git_worktree' : 'shared',
    budgetPolicy: childBudget,
    parentSessionId: parent.id,
    depth: MAX_SUBSESSION_DEPTH,
    allowAutoSpawnSubsessions: false,
    status: 'idle',
    createdAt: ts,
    updatedAt: ts,
  });

  ctx.store.upsertSession(child);
  ctx.sse.broadcast('session_created', child);

  let worktreeProvisioned = false;
  let worktreeFallbackReason: string | null = null;
  if (input.isolateWorktree) {
    try {
      const baseRepo = parent.worktree?.baseRepoDir || parent.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace;
      await ctx.worktrees.provision(child.id, { baseRepoDir: baseRepo });
      worktreeProvisioned = true;
    } catch (err) {
      worktreeFallbackReason = err instanceof Error ? err.message : String(err);
      const cur = ctx.store.getSession(child.id);
      if (cur) {
        cur.isolationMode = 'shared';
        cur.updatedAt = nowIso();
        ctx.store.upsertSession(cur);
        ctx.sse.broadcast('session_updated', cur);
      }
    }
  }

  const tr = ctx.store.addTrace({
    level: 'info',
    sessionId: parent.id,
    messageId: null,
    senderId: 'subsession-manager',
    targetId: child.id,
    summary: `已派生子会话「${child.title}」(${child.id}, depth=${child.depth}, maxUsd=$${childBudget.maxEstimatedUsd}, maxRounds=${maxRounds})`,
  });
  ctx.sse.broadcast('trace', tr);

  if (input.autoStart) {
    try {
      ctx.orchestrator.startSession(child.id);
    } catch {}
  }

  return {
    child: ctx.store.getSession(child.id) || child,
    parentId: parent.id,
    depth: MAX_SUBSESSION_DEPTH,
    worktreeProvisioned,
    worktreeFallbackReason,
  };
}

export async function fanOutSubSessions(
  ctx: AppContext,
  parentId: string,
  specs: SpawnSubSessionInput[],
  opts: { triggeredByTool?: boolean } = {}
): Promise<{ parentId: string; count: number; children: SpawnSubSessionResult[] }> {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new Error('请至少提供 1 条子任务规格');
  }
  assertParentCanSpawn(ctx.store, parentId, specs.length, opts.triggeredByTool);
  const children: SpawnSubSessionResult[] = [];
  for (const spec of specs) {
    const res = await spawnSubSession(ctx, parentId, { ...spec, triggeredByTool: opts.triggeredByTool });
    children.push(res);
  }
  return { parentId, count: children.length, children };
}

/**
 * Harvests a completed (or explicitly requested) child session's DLP-redacted summary
 * back into its parent session's blackboard and message timeline.
 */
export function harvestSubSessionToParent(
  store: AgentBridgeStore,
  sse: SseBroker,
  child: Session,
  opts: { force?: boolean } = {}
): HarvestResult | null {
  if (!child.parentSessionId) return null;
  const parent = store.getSession(child.parentSessionId);
  if (!parent) return null;

  const marker = `[子会话 ${child.id}]`;
  if (!opts.force) {
    const alreadyPinned = store.listBlackboardPins(parent.id).some((p) => p.text.includes(marker));
    if (alreadyPinned) return null;
  }

  const digest = child.digest ?? buildSessionDigest(store, child);
  const childMessages = store.listMessages({ sessionId: child.id, limit: 12 });
  const latestExcerpt = childMessages
    .slice(-3)
    .map((m) => `@${m.senderId}: ${m.content.replace(/\s+/g, ' ').slice(0, 240)}`)
    .join(' | ');

  const rawParts = [
    `目标：${child.goal || child.title}`,
    digest.consensus.length > 0 ? `共识：${digest.consensus.slice(0, 3).join('；')}` : '',
    digest.actionItems.length > 0 ? `行动项：${digest.actionItems.slice(0, 3).join('；')}` : '',
    digest.verifiedChecks.length > 0
      ? `验证：${digest.verifiedChecks.filter((v) => v.passed).length}/${digest.verifiedChecks.length} 通过`
      : '',
    !digest.consensus.length && latestExcerpt ? `摘录：${latestExcerpt}` : '',
  ].filter(Boolean);

  const rawText = rawParts.join('\n').slice(0, 1400);
  const policy = store.security?.getDlpPolicy() ?? DEFAULT_DLP_POLICY;
  const dlp = scanAndRedactText(rawText, policy, { forceRedact: true });
  const redactedSummary = dlp.text;
  const ts = nowIso();

  const pin = store.addBlackboardPin({
    id: uid('pin'),
    sessionId: parent.id,
    kind: 'consensus',
    by: 'subsession-harvest',
    text: `${marker} ${child.title}\n${redactedSummary}`.slice(0, 1200),
    createdAt: ts,
  });

  const msg = {
    id: uid('msg'),
    channelId: parent.channelId,
    sessionId: parent.id,
    senderId: 'you',
    content: `[子会话结论回注 · ${child.title} (${child.id})]\n${redactedSummary}`,
    mentions: [],
    replyTo: null,
    threadId: parent.id,
    hopCount: 0,
    roundNumber: parent.currentRound,
    sourceTransport: 'system-banner',
    payload: { childSessionId: child.id, pinId: pin.id, dlpRedacted: dlp.hits.length > 0 },
    createdAt: ts,
    deliveries: [],
  };
  store.insertMessage(msg);
  sse.broadcast('message_created', msg);
  sse.broadcast('subsession_harvested', {
    parentId: parent.id,
    childId: child.id,
    childTitle: child.title,
    pinId: pin.id,
    messageId: msg.id,
    dlpRedacted: dlp.hits.length > 0,
  });

  const tr = store.addTrace({
    level: 'info',
    sessionId: parent.id,
    messageId: msg.id,
    senderId: 'subsession-harvest',
    targetId: child.id,
    summary: `已自动回收子会话「${child.title}」脱敏结论至父黑板 (DLP脱敏=${dlp.hits.length > 0})`,
  });
  sse.broadcast('trace', tr);

  return {
    parentId: parent.id,
    childId: child.id,
    pinId: pin.id,
    messageId: msg.id,
    redactedSummary,
    dlpRedacted: dlp.hits.length > 0,
  };
}

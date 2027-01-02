import crypto from 'node:crypto';
import type { AppContext } from '../app-context.js';
import type { WorktreeManager } from '../git/worktree-manager.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';
import { dispatchOutboundEvent } from './outbound-webhook.js';

export type ChatOpsActionKind =
  | 'approve_write'
  | 'reject_write'
  | 'approve_plan'
  | 'reject_plan'
  | 'approve_workflow'
  | 'reject_workflow'
  | 'steer_session';

export const VALID_CHATOPS_ACTIONS: readonly ChatOpsActionKind[] = [
  'approve_write',
  'reject_write',
  'approve_plan',
  'reject_plan',
  'approve_workflow',
  'reject_workflow',
  'steer_session',
] as const;

const CHATOPS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chatops_action_tokens (
  token_id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  target_id TEXT NOT NULL,
  hmac_sig TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chatops_tokens_exp ON chatops_action_tokens(expires_at);
`;

function ensureChatOpsTable(store: AgentBridgeStore): void {
  store.db.exec(CHATOPS_SCHEMA_SQL);
}

function getOrCreateHmacSecret(store: AgentBridgeStore): string {
  const row = store.db.prepare("SELECT value FROM meta_kv WHERE key = 'chatops_hmac_secret'").get() as
    | { value?: string }
    | undefined;
  if (row?.value && row.value.length >= 32) return row.value;
  const fresh = crypto.randomBytes(32).toString('hex');
  store.db
    .prepare("INSERT INTO meta_kv(key, value) VALUES('chatops_hmac_secret', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(fresh);
  return fresh;
}

function computeTokenSig(secret: string, tokenId: string, action: string, targetId: string, expiresAt: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${tokenId}:${action}:${targetId}:${expiresAt}`)
    .digest('hex')
    .slice(0, 28);
}

export function issueChatOpsActionToken(
  store: AgentBridgeStore,
  input: { action: ChatOpsActionKind; targetId: string; ttlSec?: number }
): { token: string; tokenId: string; action: ChatOpsActionKind; targetId: string; expiresAt: string } {
  ensureChatOpsTable(store);
  const tokenId = uid('act');
  const ttlSec = Math.min(86_400, Math.max(30, Number(input.ttlSec) || 1800));
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();
  const secret = getOrCreateHmacSecret(store);
  const sig = computeTokenSig(secret, tokenId, input.action, input.targetId, expiresAt);

  store.db
    .prepare(
      `INSERT INTO chatops_action_tokens (token_id, action, target_id, hmac_sig, expires_at, used_at, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`
    )
    .run(tokenId, input.action, input.targetId, sig, expiresAt, createdAt);

  // Prune old tokens beyond 500 rows
  store.db
    .prepare(
      `DELETE FROM chatops_action_tokens WHERE token_id NOT IN (SELECT token_id FROM chatops_action_tokens ORDER BY created_at DESC LIMIT 500)`
    )
    .run();

  return {
    token: `abact_${tokenId}.${sig}`,
    tokenId,
    action: input.action,
    targetId: input.targetId,
    expiresAt,
  };
}

export function verifyAndConsumeChatOpsToken(
  store: AgentBridgeStore,
  rawToken: string
):
  | { ok: true; tokenId: string; action: ChatOpsActionKind; targetId: string }
  | { ok: false; statusCode: 401 | 409; error: string } {
  ensureChatOpsTable(store);
  const clean = String(rawToken || '').trim();
  const m = clean.match(/^abact_([a-zA-Z0-9_-]+)\.([a-f0-9]{28})$/);
  if (!m?.[1] || !m?.[2]) {
    return { ok: false, statusCode: 401, error: '无效的 ChatOps 动作令牌格式' };
  }
  const [, tokenId, providedSig] = m;
  const row = store.db.prepare('SELECT * FROM chatops_action_tokens WHERE token_id = ?').get(tokenId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    return { ok: false, statusCode: 401, error: 'ChatOps 动作令牌不存在' };
  }

  const action = String(row.action) as ChatOpsActionKind;
  const targetId = String(row.target_id);
  const expiresAt = String(row.expires_at);
  const secret = getOrCreateHmacSecret(store);
  const expectedSig = computeTokenSig(secret, tokenId, action, targetId, expiresAt);

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, statusCode: 401, error: 'ChatOps 动作令牌签名校验失败' };
  }
  if (row.used_at) {
    return { ok: false, statusCode: 409, error: 'ChatOps 动作令牌已被消费（防重放拦截）' };
  }
  if (new Date(expiresAt).getTime() <= Date.now()) {
    return { ok: false, statusCode: 401, error: 'ChatOps 动作令牌已过期' };
  }

  // Atomic single-use update guard
  const res = store.db
    .prepare('UPDATE chatops_action_tokens SET used_at = ? WHERE token_id = ? AND used_at IS NULL')
    .run(nowIso(), tokenId);
  if (Number(res.changes || 0) !== 1) {
    return { ok: false, statusCode: 409, error: 'ChatOps 动作令牌已被并发消费' };
  }

  return { ok: true, tokenId, action, targetId };
}

export async function dispatchApprovalRequiredWebhook(
  store: AgentBridgeStore,
  opts: {
    kind: 'write' | 'plan_gate' | 'workflow_gate';
    targetId: string;
    title: string;
    summary: string;
    approveAction: ChatOpsActionKind;
    rejectAction: ChatOpsActionKind;
    sessionId?: string | null;
  }
): Promise<void> {
  const approve = issueChatOpsActionToken(store, { action: opts.approveAction, targetId: opts.targetId });
  const reject = issueChatOpsActionToken(store, { action: opts.rejectAction, targetId: opts.targetId });
  await dispatchOutboundEvent(store, 'approval.required', {
    kind: opts.kind,
    targetId: opts.targetId,
    sessionId: opts.sessionId ?? null,
    title: opts.title,
    summary: opts.summary,
    callbackPath: '/api/control-plane/chatops/action',
    actionTokens: {
      approve: approve.token,
      reject: reject.token,
      expiresAt: approve.expiresAt,
    },
  });
}

export async function buildPendingApprovals(store: AgentBridgeStore, worktrees: WorktreeManager) {
  const writes = store
    .listWriteProposals({ limit: 80 })
    .filter((w) => w.status === 'pending' || w.status === 'failed')
    .map((w) => ({
      id: w.id,
      kind: 'write' as const,
      targetPath: w.targetPath,
      requestedBy: w.requestedBy,
      writeKind: w.kind,
      sizeBytes: w.sizeBytes,
      sessionId: w.sessionId,
      reason: w.reason,
      createdAt: w.createdAt,
    }));

  const planGates = store
    .listSessions()
    .filter((s) => s.status === 'awaiting_approval' && s.pendingPlan)
    .map((s) => ({
      id: s.id,
      kind: 'plan_gate' as const,
      sessionId: s.id,
      title: s.title,
      summary: s.pendingPlan?.summary || '',
      tasksCount: s.pendingPlan?.tasks?.length || 0,
      createdAt: s.updatedAt,
    }));

  const workflowGates = store.workflows
    .listRuns(40)
    .filter((r) => r.status === 'awaiting_gate')
    .map((r) => {
      const stages = store.workflows.listStageRuns(r.id);
      const curStage = stages.find((st) => st.status === 'awaiting_gate') || stages[r.currentStageIndex];
      return {
        id: r.id,
        kind: 'workflow_gate' as const,
        runId: r.id,
        workflowName: r.workflowName,
        stageTitle: curStage?.stageName || '人工门禁',
        input: r.inputPrompt,
        createdAt: r.updatedAt,
      };
    });

  const activeWorktrees = store.listSessions().filter((s) => s.worktree?.status === 'active');
  const deliveries = [];
  for (const s of activeWorktrees.slice(0, 20)) {
    const latestVer = store.listVerificationRuns(s.id, 1)[0] || null;
    let hasConflicts = false;
    try {
      const d = await worktrees.getDiff(s.id);
      hasConflicts = Boolean(d?.hasConflicts);
    } catch {}
    deliveries.push({
      id: s.id,
      kind: 'delivery' as const,
      sessionId: s.id,
      title: s.title,
      branchName: s.worktree!.branchName,
      verifiedOk: latestVer ? latestVer.ok : null,
      hasConflicts,
      createdAt: s.updatedAt,
    });
  }

  return {
    counts: {
      writes: writes.length,
      planGates: planGates.length,
      workflowGates: workflowGates.length,
      deliveries: deliveries.length,
      total: writes.length + planGates.length + workflowGates.length + deliveries.length,
    },
    writes,
    planGates,
    workflowGates,
    deliveries,
  };
}

export async function executeChatOpsAction(
  ctx: AppContext,
  input: {
    action: ChatOpsActionKind;
    targetId: string;
    note?: string;
    instruction?: string;
    mode?: 'queue_next' | 'interrupt_now';
    targetAgent?: string | null;
    actor?: string;
  }
): Promise<Record<string, unknown>> {
  const actor = input.actor || 'chatops';
  let outcome: Record<string, unknown>;

  switch (input.action) {
    case 'approve_write': {
      const proposal = ctx.writes.approve(input.targetId, { approver: actor });
      outcome = { kind: 'write', status: proposal.status, proposalId: proposal.id, targetPath: proposal.targetPath };
      break;
    }
    case 'reject_write': {
      const proposal = ctx.writes.reject(input.targetId, input.note || '通过 ChatOps 拒绝');
      outcome = { kind: 'write', status: proposal.status, proposalId: proposal.id };
      break;
    }
    case 'approve_plan': {
      const sess = ctx.orchestrator.approveSessionPlan(input.targetId, { note: input.note || '通过 ChatOps 批准方案' });
      outcome = { kind: 'plan_gate', sessionId: sess.id, status: sess.status };
      break;
    }
    case 'reject_plan': {
      const sess = ctx.orchestrator.rejectSessionPlan(input.targetId, input.note || '通过 ChatOps 退回重规划');
      outcome = { kind: 'plan_gate', sessionId: sess.id, status: sess.status };
      break;
    }
    case 'approve_workflow': {
      const detail = await ctx.workflows.approveGate(input.targetId, input.note || '通过 ChatOps 放行', false);
      outcome = { kind: 'workflow_gate', runId: detail.run.id, status: detail.run.status };
      break;
    }
    case 'reject_workflow': {
      const detail = await ctx.workflows.rejectGate(input.targetId, input.note || '通过 ChatOps 驳回', false);
      outcome = { kind: 'workflow_gate', runId: detail.run.id, status: detail.run.status };
      break;
    }
    case 'steer_session': {
      const text = String(input.instruction || input.note || '').trim();
      if (!text) throw new Error('steer_session 需要提供非空 instruction 或 note');
      const res = ctx.orchestrator.steerSession(input.targetId, {
        mode: input.mode === 'interrupt_now' ? 'interrupt_now' : 'queue_next',
        instruction: text,
        targetAgent: input.targetAgent ?? null,
      });
      outcome = { kind: 'steer_session', sessionId: input.targetId, directiveId: res.directive.id, abortedTurns: res.abortedTurns };
      break;
    }
    default:
      throw new Error(`不支持的 ChatOps 动作: ${String(input.action)}`);
  }

  const tr = ctx.store.addTrace({
    level: 'info',
    sessionId: typeof outcome.sessionId === 'string' ? outcome.sessionId : null,
    messageId: null,
    senderId: actor,
    targetId: input.targetId,
    summary: `ChatOps 远程执行 ${input.action} (${input.targetId}) 成功`,
  });
  ctx.sse.broadcast('trace', tr);

  void dispatchOutboundEvent(ctx.store, 'chatops.executed', {
    action: input.action,
    targetId: input.targetId,
    actor,
    outcome,
  }).catch(() => {});

  return outcome;
}

export interface ChatOpsCardInput {
  kind: 'write' | 'plan_gate' | 'workflow_gate';
  targetId: string;
  title: string;
  summary: string;
  approveToken: string;
  rejectToken: string;
}

/**
 * M49: Builds a Slack Block Kit interactive approval card payload.
 */
export function buildSlackApprovalBlocks(input: ChatOpsCardInput): Record<string, unknown> {
  return {
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `AgentBridge Approval: ${input.title.slice(0, 120)}` },
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Type:* \`${input.kind}\` · *Target:* \`${input.targetId}\`\n${input.summary.slice(0, 500)}` },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            style: 'primary',
            text: { type: 'plain_text', text: 'Approve' },
            action_id: 'agentbridge_approve',
            value: input.approveToken,
          },
          {
            type: 'button',
            style: 'danger',
            text: { type: 'plain_text', text: 'Reject' },
            action_id: 'agentbridge_reject',
            value: input.rejectToken,
          },
        ],
      },
    ],
  };
}

/**
 * M49: Builds a Feishu (Lark) Interactive Card approval payload.
 */
export function buildFeishuApprovalCard(input: ChatOpsCardInput): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: `AgentBridge 审批: ${input.title.slice(0, 100)}` },
    },
    elements: [
      {
        tag: 'markdown',
        content: `**类型**: \`${input.kind}\` · **目标**: \`${input.targetId}\`\n${input.summary.slice(0, 500)}`,
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: '批准 (Approve)' },
            value: { actionToken: input.approveToken, decision: 'approve' },
          },
          {
            tag: 'button',
            type: 'danger',
            text: { tag: 'plain_text', content: '拒绝 (Reject)' },
            value: { actionToken: input.rejectToken, decision: 'reject' },
          },
        ],
      },
    ],
  };
}

/**
 * M49: Verifies Slack (`v0=`) or Feishu HMAC-SHA256 callback signatures with ±300s anti-replay guard.
 */
export function verifyChatOpsSignature(opts: {
  platform: 'slack' | 'feishu';
  secret: string;
  timestamp: string;
  rawBody: string;
  signature: string;
  nowMs?: number;
}): { ok: boolean; error?: string } {
  const tsSec = Number(opts.timestamp);
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
    return { ok: false, error: 'ChatOps 回调时间戳超出 ±300s 防重放窗口' };
  }
  const provided = String(opts.signature || '').trim();
  if (!provided || !opts.secret) {
    return { ok: false, error: '缺少 ChatOps 回调签名或密钥' };
  }
  const expected =
    opts.platform === 'slack'
      ? `v0=${crypto.createHmac('sha256', opts.secret).update(`v0:${opts.timestamp}:${opts.rawBody}`, 'utf8').digest('hex')}`
      : crypto.createHmac('sha256', opts.secret).update(`${opts.timestamp}\n${opts.rawBody}`, 'utf8').digest('hex');

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: `${opts.platform} ChatOps HMAC 签名校验失败` };
  }
  return { ok: true };
}

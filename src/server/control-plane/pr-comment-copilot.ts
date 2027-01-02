import crypto from 'node:crypto';
import { MessageSchema } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { nowIso, uid } from '../utils/ids.js';

export type PrCopilotCommand = 'status' | 'rerun-verify' | 'fix' | 'approve';

export interface ParsedPrCopilotComment {
  command: PrCopilotCommand;
  args: string;
}

export interface PrCommentCopilotResult {
  handled: boolean;
  ok: boolean;
  command?: PrCopilotCommand;
  actor: string;
  sessionId?: string | null;
  summary: string;
  statusCode: 200 | 400 | 401 | 403 | 404;
}

const processedDeliveries = new Set<string>();

export function parsePrCopilotCommand(body: string): ParsedPrCopilotComment | null {
  const lines = String(body || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const match = /^\/agentbridge\s+(status|rerun-verify|fix|approve)(?:\s+(.*))?$/i.exec(line);
    if (match && match[1]) {
      return {
        command: match[1].toLowerCase() as PrCopilotCommand,
        args: (match[2] || '').trim(),
      };
    }
  }
  return null;
}

export function verifyGitHubWebhookSignature(rawBody: string, signatureHeader: string | undefined, secret: string): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
  const a = Buffer.from(signatureHeader, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isAuthorizedPrAuthor(authorLogin: string, authorAssociation?: string): boolean {
  const login = String(authorLogin || '').trim().toLowerCase();
  if (!login) return false;
  const envAllow = String(process.env.AGENT_BRIDGE_PR_APPROVERS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (envAllow.length > 0) {
    return envAllow.includes(login);
  }
  const assoc = String(authorAssociation || '').toUpperCase();
  return assoc === 'OWNER' || assoc === 'MEMBER' || assoc === 'COLLABORATOR';
}

export async function handlePrCommentCopilot(
  ctx: AppContext,
  input: {
    deliveryId?: string;
    authorLogin: string;
    authorAssociation?: string;
    prNumber: number;
    commentBody: string;
    repoFullName?: string;
  }
): Promise<PrCommentCopilotResult> {
  const actor = `github:${input.authorLogin || 'unknown'}`;
  const parsed = parsePrCopilotCommand(input.commentBody);
  if (!parsed) {
    return { handled: false, ok: true, actor, summary: '评论未包含 /agentbridge 指令，已忽略', statusCode: 200 };
  }

  if (input.deliveryId) {
    if (processedDeliveries.has(input.deliveryId)) {
      return { handled: true, ok: true, command: parsed.command, actor, summary: '重复投递已幂等忽略', statusCode: 200 };
    }
    processedDeliveries.add(input.deliveryId);
    if (processedDeliveries.size > 500) {
      const first = processedDeliveries.values().next().value;
      if (first) processedDeliveries.delete(first);
    }
  }

  if (
    (parsed.command === 'fix' || parsed.command === 'approve') &&
    !isAuthorizedPrAuthor(input.authorLogin, input.authorAssociation)
  ) {
    ctx.store.security.recordAuditEntry({
      actorId: actor,
      eventType: 'pr_copilot.unauthorized',
      targetId: `pr#${input.prNumber}`,
      detail: { command: parsed.command, authorAssociation: input.authorAssociation || '' },
    });
    return {
      handled: true,
      ok: false,
      command: parsed.command,
      actor,
      summary: `权限不足: ${actor} 无权执行 /agentbridge ${parsed.command}`,
      statusCode: 403,
    };
  }

  // Locate matching session by PR number in title/goal or latest active session
  const sessions = ctx.store.listSessions();
  const prTag = `#${input.prNumber}`;
  const matched =
    sessions.find((s) => s.title.includes(prTag) || s.goal.includes(prTag)) ||
    sessions.find((s) => s.status !== 'completed') ||
    sessions[0] ||
    null;

  if (!matched) {
    return {
      handled: true,
      ok: false,
      command: parsed.command,
      actor,
      summary: `未找到与 PR ${prTag} 关联的会话`,
      statusCode: 404,
    };
  }

  if (parsed.command === 'status') {
    const verifs = ctx.store.listVerificationRuns(matched.id, 3);
    const latest = verifs[0];
    const summary = `PR ${prTag} 会话「${matched.title}」状态=${matched.status} · 最近验证=${latest ? (latest.ok ? 'PASS' : 'FAIL') : '暂无'}`;
    return { handled: true, ok: true, command: 'status', actor, sessionId: matched.id, summary, statusCode: 200 };
  }

  if (parsed.command === 'fix') {
    const instruction = parsed.args || `根据 PR ${prTag} 评论自动修复当前分支问题`;
    const msg = ctx.store.insertMessage(
      MessageSchema.parse({
        id: uid('msg'),
        channelId: matched.channelId || 'general-hub',
        sessionId: matched.id,
        senderId: 'you',
        content: `[PR ${prTag} Copilot /fix by ${actor}] ${instruction}`,
        mentions: matched.participants.filter((p) => p !== 'you'),
        sourceTransport: 'github_pr_copilot',
        createdAt: nowIso(),
      })
    );
    ctx.sse.broadcast('message_created', msg);
    ctx.store.security.recordAuditEntry({
      actorId: actor,
      eventType: 'pr_copilot.fix_dispatched',
      targetId: matched.id,
      detail: { prNumber: input.prNumber, instruction },
    });
    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: matched.id,
      messageId: msg.id,
      senderId: actor,
      targetId: `pr#${input.prNumber}`,
      summary: `PR ${prTag} Copilot 注入修复指令: ${instruction.slice(0, 80)}`,
    });
    ctx.sse.broadcast('trace', tr);
    return {
      handled: true,
      ok: true,
      command: 'fix',
      actor,
      sessionId: matched.id,
      summary: `已向会话 ${matched.id} 注入 PR 修复指令`,
      statusCode: 200,
    };
  }

  if (parsed.command === 'approve') {
    if (matched.status === 'awaiting_approval' && matched.pendingPlan) {
      const updated = ctx.store.upsertSession({
        ...matched,
        status: 'idle',
        pendingPlan: null,
        updatedAt: nowIso(),
      });
      ctx.sse.broadcast('session_updated', updated);
    }
    const pendingWrites = ctx.store
      .listWriteProposals({ sessionId: matched.id, limit: 20 })
      .filter((w) => w.status === 'pending');
    for (const w of pendingWrites) {
      ctx.writes.approve(w.id, { approver: actor });
    }
    ctx.store.security.recordAuditEntry({
      actorId: actor,
      eventType: 'pr_copilot.approved',
      targetId: matched.id,
      detail: { prNumber: input.prNumber, approvedWrites: pendingWrites.length },
    });
    return {
      handled: true,
      ok: true,
      command: 'approve',
      actor,
      sessionId: matched.id,
      summary: `已通过 PR ${prTag} 审批门禁（放行 ${pendingWrites.length} 项写盘提议）`,
      statusCode: 200,
    };
  }

  // rerun-verify
  const tr = ctx.store.addTrace({
    level: 'info',
    sessionId: matched.id,
    messageId: null,
    senderId: actor,
    targetId: `pr#${input.prNumber}`,
    summary: `PR ${prTag} 请求重新执行 Verify 门禁`,
  });
  ctx.sse.broadcast('trace', tr);
  return {
    handled: true,
    ok: true,
    command: 'rerun-verify',
    actor,
    sessionId: matched.id,
    summary: `已为会话 ${matched.id} 登记重新验证请求`,
    statusCode: 200,
  };
}

import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import {
  VALID_CHATOPS_ACTIONS,
  buildFeishuApprovalCard,
  buildPendingApprovals,
  buildSlackApprovalBlocks,
  executeChatOpsAction,
  issueChatOpsActionToken,
  verifyAndConsumeChatOpsToken,
  verifyChatOpsSignature,
  type ChatOpsActionKind,
} from '../control-plane/chatops-approvals.js';

const ActionEnum = z.enum(VALID_CHATOPS_ACTIONS as [ChatOpsActionKind, ...ChatOpsActionKind[]]);

const IssueTokenSchema = z.object({
  action: ActionEnum,
  targetId: z.string().min(1, 'targetId 不能为空').max(120),
  ttlSec: z.number().int().min(30).max(86_400).optional(),
});

const ExecuteChatOpsSchema = z.object({
  actionToken: z.string().max(200).optional(),
  action: ActionEnum.optional(),
  targetId: z.string().max(120).optional(),
  note: z.string().max(2000).optional(),
  instruction: z.string().max(2000).optional(),
  mode: z.enum(['queue_next', 'interrupt_now']).optional(),
  targetAgent: z.string().max(64).nullable().optional(),
});

export function createApprovalRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/approvals/pending', async (c) => {
    const data = await buildPendingApprovals(ctx.store, ctx.worktrees);
    return c.json(data);
  });

  app.post('/api/control-plane/chatops/tokens', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = IssueTokenSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数无效' }, 400);
    }
    const issued = issueChatOpsActionToken(ctx.store, parsed.data);
    return c.json(issued, 201);
  });

  app.post('/api/control-plane/chatops/action', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = ExecuteChatOpsSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '动作参数无效' }, 400);
    }

    const headerToken = c.req.header('x-agentbridge-action-token') || '';
    const rawToken = (parsed.data.actionToken || headerToken).trim();
    const tokenOnly = Boolean((c as { get?: (k: string) => unknown }).get?.('chatopsTokenOnly'));

    let action: ChatOpsActionKind;
    let targetId: string;
    let actor = 'chatops-operator';

    if (rawToken) {
      const checked = verifyAndConsumeChatOpsToken(ctx.store, rawToken);
      if (!checked.ok) {
        return c.json({ error: checked.error }, checked.statusCode);
      }
      action = checked.action;
      targetId = checked.targetId;
      actor = `chatops-token:${checked.tokenId}`;
    } else if (tokenOnly) {
      return c.json({ error: '缺少有效的 ChatOps 一次性动作令牌 (actionToken) 或鉴权凭据' }, 401);
    } else {
      if (!parsed.data.action || !parsed.data.targetId) {
        return c.json({ error: '请提供 actionToken，或同时提供 action 与 targetId' }, 400);
      }
      action = parsed.data.action;
      targetId = parsed.data.targetId;
    }

    try {
      const outcome = await executeChatOpsAction(ctx, {
        action,
        targetId,
        note: parsed.data.note,
        instruction: parsed.data.instruction,
        mode: parsed.data.mode,
        targetAgent: parsed.data.targetAgent,
        actor,
      });
      return c.json({ ok: true, action, targetId, outcome });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'ChatOps 执行失败' }, 400);
    }
  });

  // M49: Generate Slack Block Kit / Feishu Interactive Card payload for an approval
  app.post('/api/approvals/chatops/card', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      platform?: 'slack' | 'feishu';
      kind?: 'write' | 'plan_gate' | 'workflow_gate';
      targetId?: string;
      title?: string;
      summary?: string;
    };
    if (!body.targetId?.trim()) return c.json({ ok: false, error: '缺少 targetId' }, 400);
    const kind = body.kind || 'write';
    const approveAction: ChatOpsActionKind =
      kind === 'plan_gate' ? 'approve_plan' : kind === 'workflow_gate' ? 'approve_workflow' : 'approve_write';
    const rejectAction: ChatOpsActionKind =
      kind === 'plan_gate' ? 'reject_plan' : kind === 'workflow_gate' ? 'reject_workflow' : 'reject_write';
    const approve = issueChatOpsActionToken(ctx.store, { action: approveAction, targetId: body.targetId });
    const reject = issueChatOpsActionToken(ctx.store, { action: rejectAction, targetId: body.targetId });
    const cardInput = {
      kind,
      targetId: body.targetId,
      title: body.title || `Approval ${body.targetId}`,
      summary: body.summary || '',
      approveToken: approve.token,
      rejectToken: reject.token,
    };
    const platform = body.platform === 'feishu' ? 'feishu' : 'slack';
    const card = platform === 'feishu' ? buildFeishuApprovalCard(cardInput) : buildSlackApprovalBlocks(cardInput);
    return c.json({ ok: true, platform, card, actionTokens: { approve: approve.token, reject: reject.token } }, 201);
  });

  // M49: IM ChatOps signed callback (Slack / Feishu)
  app.post('/api/approvals/chatops/callback', async (c) => {
    const rawBody = await c.req.text().catch(() => '');
    const slackSig = c.req.header('x-slack-signature') || '';
    const slackTs = c.req.header('x-slack-request-timestamp') || '';
    const feishuSig = c.req.header('x-feishu-signature') || '';
    const feishuTs = c.req.header('x-feishu-request-timestamp') || '';

    const secret =
      ctx.store.getMeta('chatops_signing_secret') ||
      process.env.AGENTBRIDGE_CHATOPS_SECRET ||
      ctx.store.getMeta('chatops_hmac_secret') ||
      '';

    if (slackSig || feishuSig) {
      const platform = slackSig ? 'slack' : 'feishu';
      const checkedSig = verifyChatOpsSignature({
        platform,
        secret,
        timestamp: slackSig ? slackTs : feishuTs,
        rawBody,
        signature: slackSig || feishuSig,
      });
      if (!checkedSig.ok) {
        return c.json({ ok: false, error: checkedSig.error }, 401);
      }
    }

    let payload: { actionToken?: string; note?: string; actor?: string } = {};
    try {
      payload = rawBody ? (JSON.parse(rawBody) as { actionToken?: string; note?: string; actor?: string }) : {};
    } catch {
      return c.json({ ok: false, error: '无效的 JSON 回调载荷' }, 400);
    }
    const rawToken = String(payload.actionToken || '').trim();
    if (!rawToken) return c.json({ ok: false, error: '缺少 actionToken' }, 400);

    const verified = verifyAndConsumeChatOpsToken(ctx.store, rawToken);
    if (!verified.ok) {
      return c.json({ ok: false, error: verified.error }, verified.statusCode);
    }
    try {
      const outcome = await executeChatOpsAction(ctx, {
        action: verified.action,
        targetId: verified.targetId,
        note: payload.note,
        actor: payload.actor || `chatops-im:${verified.tokenId}`,
      });
      return c.json({ ok: true, action: verified.action, targetId: verified.targetId, outcome });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'ChatOps 回调执行失败' }, 400);
    }
  });

  return app;
}

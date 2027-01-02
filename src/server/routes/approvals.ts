import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';
import {
  VALID_CHATOPS_ACTIONS,
  buildPendingApprovals,
  executeChatOpsAction,
  issueChatOpsActionToken,
  verifyAndConsumeChatOpsToken,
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

  return app;
}

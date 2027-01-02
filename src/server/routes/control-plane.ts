import { Hono } from 'hono';
import { z } from 'zod';
import {
  BudgetPolicySchema,
  DebatePresetIdSchema,
  IsolationModeSchema,
  TriggerKindSchema,
} from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { parseGitHubWebhookPayload, verifyGitHubWebhookSignature } from '../control-plane/github-webhook.js';
import {
  addOutboundWebhook,
  deleteOutboundWebhook,
  dispatchOutboundEvent,
  listOutboundDeliveries,
  listOutboundWebhooks,
  replayOutboundDelivery,
  type OutboundEventType,
} from '../control-plane/outbound-webhook.js';
import { handlePrCommentCopilot } from '../control-plane/pr-comment-copilot.js';
import { resolveRepoBlastRadiusPolicy } from '../control-plane/workspace-profile.js';
import { launchIssueAutopilot } from '../git/issue-autopilot.js';
import { previewMergeTrain } from '../git/merge-train.js';
import { evaluateBlastRadius } from '../orchestrator/blast-radius-guard.js';
import { buildDeliveryAttestation } from '../orchestrator/delivery-attestation.js';
import { nowIso, uid } from '../utils/ids.js';

const RegisterWorkspaceSchema = z.object({
  name: z.string().min(1).max(80),
  repoDir: z.string().min(1),
  defaultVerifyCmd: z.string().max(500).optional(),
  defaultPreset: DebatePresetIdSchema.optional(),
  defaultIsolation: IsolationModeSchema.optional(),
  enabled: z.boolean().optional(),
});

const CreateRuleSchema = z.object({
  name: z.string().min(1).max(80),
  workspaceId: z.string().min(1),
  kind: TriggerKindSchema,
  eventFilter: z.string().max(120).optional(),
  verifyCmd: z.string().max(500).optional(),
  preset: DebatePresetIdSchema.optional(),
  participants: z.array(z.string()).optional(),
  autoStart: z.boolean().optional(),
  cooldownSec: z.number().int().min(60).max(86400).optional(),
  budgetPolicy: BudgetPolicySchema.partial().optional(),
  enabled: z.boolean().optional(),
});

const IngestEventSchema = z.object({
  kind: TriggerKindSchema,
  workspaceId: z.string().optional(),
  repoDir: z.string().optional(),
  eventName: z.string().optional(),
  branchName: z.string().optional(),
  commitHash: z.string().optional(),
  commitMessage: z.string().optional(),
  author: z.string().optional(),
  summary: z.string().optional(),
  errorOutput: z.string().optional(),
  dedupeKey: z.string().optional(),
  internal: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()).nullable().optional(),
});

export function createControlPlaneRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  // Workspaces registry
  app.get('/api/control-plane/workspaces', (c) => {
    return c.json({ workspaces: ctx.controlPlane.listWorkspaces() });
  });

  app.post('/api/control-plane/workspaces', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = RegisterWorkspaceSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const ws = ctx.controlPlane.registerWorkspace(parsed.data);
      return c.json(ws, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }
  });

  app.patch('/api/control-plane/workspaces/:id', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = RegisterWorkspaceSchema.partial().safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const ws = ctx.controlPlane.updateWorkspace(c.req.param('id'), parsed.data);
      return c.json(ws);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/control-plane/workspaces/:id', (c) => {
    const ok = ctx.controlPlane.deleteWorkspace(c.req.param('id'));
    return ok ? c.json({ deleted: c.req.param('id') }) : c.json({ error: 'Workspace not found' }, 404);
  });

  // Git Hook preview / install
  app.post('/api/control-plane/workspaces/:id/install-hook', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      hookType?: 'post-commit' | 'pre-push';
      apply?: boolean;
    };
    const hookType = body.hookType === 'pre-push' ? 'pre-push' : 'post-commit';
    try {
      const res = await ctx.controlPlane.installGitHook(c.req.param('id'), {
        hookType,
        token: ctx.auth.controlPlaneToken,
        apply: Boolean(body.apply),
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Trigger rules
  app.get('/api/control-plane/rules', (c) => {
    const workspaceId = c.req.query('workspaceId') || undefined;
    return c.json({ rules: ctx.controlPlane.listRules(workspaceId) });
  });

  app.post('/api/control-plane/rules', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = CreateRuleSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const rule = ctx.controlPlane.createRule(parsed.data);
      return c.json(rule, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch('/api/control-plane/rules/:id', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = CreateRuleSchema.partial().safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '参数错误' }, 400);
    try {
      const { budgetPolicy, ...rest } = parsed.data;
      const existing = ctx.store.getTriggerRule(c.req.param('id'));
      const rule = ctx.controlPlane.updateRule(c.req.param('id'), {
        ...rest,
        ...(budgetPolicy && existing ? { budgetPolicy: { ...existing.budgetPolicy, ...budgetPolicy } } : {}),
      });
      return c.json(rule);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/control-plane/rules/:id', (c) => {
    const ok = ctx.controlPlane.deleteRule(c.req.param('id'));
    return ok ? c.json({ deleted: c.req.param('id') }) : c.json({ error: 'Rule not found' }, 404);
  });

  // Inbound Event Ingestion (Git Hooks / CI Webhooks / Watchdogs)
  app.get('/api/control-plane/events', (c) => {
    const limit = Number(c.req.query('limit') || 60);
    return c.json({ events: ctx.store.listControlPlaneEvents(limit) });
  });

  app.post('/api/control-plane/events', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = IngestEventSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '事件载荷无效' }, 400);

    const internalHeader = c.req.header('x-agentbridge-internal') === '1';
    const result = await ctx.controlPlane.ingestEvent({
      ...parsed.data,
      internal: Boolean(parsed.data.internal || internalHeader),
    });
    return c.json(result, result.triggered ? 201 : 200);
  });

  // v3.5: GitHub Webhook Inbound Bridge (HMAC-SHA256 verified)
  app.post('/api/control-plane/github-webhook', async (c) => {
    const rawBody = await c.req.text();
    const secret = process.env.AGENT_BRIDGE_GITHUB_WEBHOOK_SECRET || ctx.auth.controlPlaneToken;
    const sig = c.req.header('x-hub-signature-256');
    if (!verifyGitHubWebhookSignature(rawBody, sig, secret)) {
      return c.json({ error: 'GitHub Webhook HMAC-SHA256 签名校验失败' }, 401);
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Webhook JSON 载荷无效' }, 400);
    }

    const eventType = c.req.header('x-github-event') || 'unknown';
    const deliveryId = c.req.header('x-github-delivery') || uid('ghd');
    const parsed = parseGitHubWebhookPayload(eventType, deliveryId, payload);

    if (parsed.kind === 'ignored') {
      return c.json({ ok: true, ignored: true, deliveryId, reason: parsed.reason });
    }

    if (parsed.kind === 'review_comment' && parsed.feedbackPrompt) {
      const explicitSessionId = c.req.query('sessionId') || '';
      const sessions = ctx.store.listSessions();
      const target =
        (explicitSessionId ? ctx.store.getSession(explicitSessionId) : null) ||
        sessions.find((s) => s.worktree?.branchName && s.worktree.branchName === parsed.branchName) ||
        null;
      if (!target) {
        return c.json({
          ok: true,
          matched: false,
          deliveryId,
          branchName: parsed.branchName,
          reason: '未找到匹配该 PR 分支的活跃会话',
        });
      }
      const msg = {
        id: uid('msg'),
        channelId: target.channelId,
        threadId: target.id,
        sessionId: target.id,
        senderId: 'you',
        content: parsed.feedbackPrompt,
        mentions: target.participants.slice(0, 2),
        replyTo: null,
        hopCount: 0,
        roundNumber: null,
        sourceTransport: 'github_webhook',
        payload: { deliveryId, prNumber: parsed.prNumber ?? null },
        createdAt: nowIso(),
        deliveries: [],
      };
      ctx.store.insertMessage(msg);
      ctx.sse.broadcast('message_created', msg);
      return c.json({ ok: true, matched: true, deliveryId, sessionId: target.id, messageId: msg.id }, 201);
    }

    if (parsed.kind === 'issue_labeled' && parsed.issue) {
      const explicitRepo = c.req.query('repoDir') || undefined;
      const wsMatch = ctx.controlPlane.listWorkspaces().find((w) =>
        parsed.repoFullName ? w.repoDir.toLowerCase().includes(parsed.repoFullName.split('/').pop()!.toLowerCase()) : false
      );
      try {
        const res = await launchIssueAutopilot(ctx, {
          source: 'github_webhook',
          issueNumber: parsed.issue.number,
          issueUrl: parsed.issue.url || undefined,
          title: parsed.issue.title,
          body: parsed.issue.body,
          labels: parsed.issue.labels,
          repoDir: explicitRepo || wsMatch?.repoDir,
          dedupeKey: `gh_issue_${parsed.repoFullName || 'repo'}_${parsed.issue.number}`,
          autoStart: c.req.query('autoStart') !== 'false',
        });
        return c.json({ ok: true, kind: 'issue_labeled', deliveryId, ...res }, res.deduplicated ? 200 : 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : 'Issue Autopilot 触发失败' }, 400);
      }
    }

    if (parsed.kind === 'ci_failure' && parsed.controlPlaneEvent) {
      const result = await ctx.controlPlane.ingestEvent(parsed.controlPlaneEvent);
      return c.json({ ok: true, deliveryId, ...result }, result.triggered ? 201 : 200);
    }

    return c.json({ ok: true, ignored: true, deliveryId });
  });

  // Delivery Approval Queue (Desktop + /mobile)
  app.get('/api/control-plane/delivery-queue', async (c) => {
    const queue = await ctx.controlPlane.listDeliveryQueue();
    return c.json({
      queue,
      recentDeliveries: ctx.store.listDeliveryRecords({ limit: 30 }),
    });
  });

  // v4.7 M40: Read-only Merge-Train Conflict Preflight
  app.post('/api/control-plane/delivery-queue/preflight', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      repoDir?: string;
      branches?: string[];
      baseRef?: string;
    };
    const repoDir = body.repoDir?.trim() || ctx.store.getConfig().writePolicy.defaultWorkspace || process.cwd();
    const branches = Array.isArray(body.branches) ? body.branches.map(String) : [];
    const report = await previewMergeTrain(ctx.store, repoDir, branches, body.baseRef || 'HEAD');
    return c.json(report);
  });

  // v3.4: Batch-merge eligible LOW-risk, green-verified, conflict-free deliveries
  app.post('/api/control-plane/delivery-queue/batch-merge', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      confirmed?: boolean;
      sessionIds?: string[];
      cleanup?: boolean;
    };
    if (!body.confirmed) {
      return c.json({ error: '批量合并必须显式确认 (confirmed: true)' }, 400);
    }
    const queue = await ctx.controlPlane.listDeliveryQueue();
    const allowSet =
      Array.isArray(body.sessionIds) && body.sessionIds.length > 0 ? new Set(body.sessionIds.map(String)) : null;

    const merged: Array<{ sessionId: string; branchName: string; commitHash: string; attestationSha256: string | null }> = [];
    const skipped: Array<{ sessionId: string; reason: string }> = [];

    for (const item of queue) {
      if (allowSet && !allowSet.has(item.sessionId)) continue;
      if (item.riskTier !== 'low') {
        skipped.push({ sessionId: item.sessionId, reason: `风险等级为 ${item.riskTier.toUpperCase()}，需人工单独审批` });
        continue;
      }
      if (!item.latestVerification?.ok) {
        skipped.push({ sessionId: item.sessionId, reason: '最新命令验证未通过或尚未运行' });
        continue;
      }
      if (item.diff?.hasConflicts) {
        skipped.push({ sessionId: item.sessionId, reason: '存在合并冲突' });
        continue;
      }
      const changedFiles = item.diff?.files?.map((f) => f.path) || [];
      const diffText = item.diff?.diffText || '';
      const repoPolicy = resolveRepoBlastRadiusPolicy(item.worktree.baseRepoDir);
      const guard = evaluateBlastRadius({
        changedFiles,
        diffText,
        policy: repoPolicy,
      });
      if (!guard.ok) {
        skipped.push({
          sessionId: item.sessionId,
          reason: `Blast-Radius 护栏拦截: ${guard.violations.map((v) => v.code).join(', ')}`,
        });
        void dispatchOutboundEvent(ctx.store, 'blast_radius.blocked', {
          sessionId: item.sessionId,
          branchName: item.worktree.branchName,
          violations: guard.violations.map((v) => v.code),
        }).catch(() => {});
        continue;
      }
      try {
        const res = await ctx.worktrees.merge(item.sessionId, {
          strategy: 'squash',
          cleanup: body.cleanup !== false,
          confirmed: true,
        });
        const attestation = buildDeliveryAttestation(ctx.store, item.sessionId, { changedFiles, diffText });
        const attestationSha256 = attestation?.sha256 ?? null;
        merged.push({
          sessionId: item.sessionId,
          branchName: item.worktree.branchName,
          commitHash: res.commitHash,
          attestationSha256,
        });
        const tr = ctx.store.addTrace({
          level: 'info',
          sessionId: item.sessionId,
          messageId: null,
          senderId: 'control-plane',
          targetId: res.commitHash,
          summary: `批量合并完成 ${item.worktree.branchName} (${res.commitHash.slice(0, 7)}${attestationSha256 ? ` · SHA256:${attestationSha256.slice(0, 12)}` : ''})`,
        });
        ctx.sse.broadcast('trace', tr);
        void dispatchOutboundEvent(ctx.store, 'delivery.merged', {
          sessionId: item.sessionId,
          branchName: item.worktree.branchName,
          commitHash: res.commitHash,
          attestationSha256,
        }).catch(() => {});
      } catch (err) {
        skipped.push({ sessionId: item.sessionId, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    return c.json({ ok: true, merged, skipped });
  });

  // v3.7: Outbound Signed Webhook Event Bus
  app.get('/api/control-plane/outbound-webhooks', (c) => {
    const webhooks = listOutboundWebhooks(ctx.store).map((w) => ({
      ...w,
      secret: `${w.secret.slice(0, 4)}***`,
    }));
    return c.json({ webhooks });
  });

  app.post('/api/control-plane/outbound-webhooks', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      url?: string;
      events?: string[];
      secret?: string;
      enabled?: boolean;
    };
    try {
      const sub = addOutboundWebhook(ctx.store, {
        url: String(body.url || ''),
        events: body.events,
        secret: body.secret,
        enabled: body.enabled,
      });
      return c.json({ ok: true, webhook: sub }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/control-plane/outbound-webhooks/:id', (c) => {
    const ok = deleteOutboundWebhook(ctx.store, c.req.param('id'));
    if (!ok) return c.json({ error: 'Outbound webhook not found' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/control-plane/outbound-webhooks/test', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      event?: OutboundEventType;
      dryRun?: boolean;
      payload?: Record<string, unknown>;
    };
    const event: OutboundEventType = body.event || 'delivery.merged';
    const receipts = await dispatchOutboundEvent(
      ctx.store,
      event,
      body.payload || { test: true, source: 'agentbridge-v3.7' },
      { dryRun: body.dryRun !== false }
    );
    return c.json({ ok: true, event, receipts });
  });

  // v4.0: Outbound Webhook Delivery Audit Log & Dead-Letter Replay
  app.get('/api/control-plane/outbound-webhooks/deliveries', (c) => {
    const limit = Number(c.req.query('limit') || 50);
    return c.json({ deliveries: listOutboundDeliveries(ctx.store, limit) });
  });

  app.post('/api/control-plane/outbound-webhooks/deliveries/:id/replay', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
    try {
      const record = await replayOutboundDelivery(ctx.store, c.req.param('id'), {
        dryRun: Boolean(body.dryRun),
      });
      return c.json({ ok: record.ok, delivery: record }, record.ok ? 200 : 502);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // v4.6 M34: GitHub PR Comment Bidirectional Copilot
  app.post('/api/control-plane/pr-copilot/comment', async (c) => {
    const rawText = await c.req.text();
    const secret = process.env.GITHUB_WEBHOOK_SECRET || '';
    if (secret) {
      const sig = c.req.header('x-hub-signature-256');
      if (!verifyGitHubWebhookSignature(rawText, sig, secret)) {
        return c.json({ error: 'Invalid GitHub webhook signature' }, 401);
      }
    }
    const payload = JSON.parse(rawText || '{}') as {
      issue?: { number?: number; pull_request?: unknown };
      comment?: { body?: string; user?: { login?: string }; author_association?: string };
      repository?: { full_name?: string };
      prNumber?: number;
      authorLogin?: string;
      authorAssociation?: string;
      commentBody?: string;
    };
    const prNumber = Number(payload.prNumber ?? payload.issue?.number ?? 0);
    const commentBody = String(payload.commentBody ?? payload.comment?.body ?? '');
    const authorLogin = String(payload.authorLogin ?? payload.comment?.user?.login ?? '');
    const authorAssociation = String(payload.authorAssociation ?? payload.comment?.author_association ?? '');
    if (!prNumber || !commentBody) {
      return c.json({ error: '缺少 PR 编号或评论内容' }, 400);
    }
    const res = await handlePrCommentCopilot(ctx, {
      deliveryId: c.req.header('x-github-delivery') || undefined,
      authorLogin,
      authorAssociation,
      prNumber,
      commentBody,
      repoFullName: payload.repository?.full_name,
    });
    return c.json(res, res.statusCode);
  });

  // Control Plane Token Rotation (immediately invalidates prior abcp_ token)
  app.post('/api/control-plane/token/rotate', (c) => {
    const rotated = ctx.auth.rotateControlPlaneToken();
    const tr = ctx.store.addTrace({
      level: 'warn',
      sessionId: null,
      messageId: null,
      senderId: 'security',
      targetId: 'control_plane_token',
      summary: `Control Plane 最小权限令牌已轮换 (${rotated.tokenPrefix})，旧凭证已立即失效`,
    });
    ctx.sse.broadcast('trace', tr);
    return c.json({
      ok: true,
      ...rotated,
      note: '旧凭证已立即失效，请对使用中的 Git Hook 重新执行 install-hook 以更新凭证',
    });
  });

  // Orphan Worktree Scanner & Cleaner
  app.post('/api/control-plane/worktrees/orphans', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repoDir?: string; apply?: boolean };
    const repoDir = String(body.repoDir || '').trim();
    if (!repoDir) return c.json({ error: '请提供目标 Git 仓库路径 (repoDir)' }, 400);
    try {
      const result = await ctx.worktrees.pruneOrphanWorktrees(repoDir, { apply: Boolean(body.apply) });
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  return app;
}

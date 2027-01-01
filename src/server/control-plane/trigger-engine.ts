import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BudgetPolicySchema,
  DEFAULT_BUDGET_POLICY,
  type BudgetPolicy,
  type ControlPlaneEvent,
  type DebatePresetId,
  type IsolationMode,
  type RegisteredWorkspace,
  type Session,
  type TriggerKind,
  type TriggerRule,
} from '../../shared/schemas.js';
import type { WorktreeDiffResult, WorktreeManager } from '../git/worktree-manager.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import { safeWebhookPost } from '../security/ssrf.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';

export const DEFAULT_MAX_CONCURRENT_AUTONOMOUS = 2;

export interface InboundControlPlaneEvent {
  kind: TriggerKind;
  workspaceId?: string;
  repoDir?: string;
  eventName?: string;
  branchName?: string;
  commitHash?: string;
  commitMessage?: string;
  author?: string;
  summary?: string;
  errorOutput?: string;
  dedupeKey?: string;
  internal?: boolean;
  payload?: Record<string, unknown> | null;
}

export interface IngestEventResult {
  triggered: boolean;
  event: ControlPlaneEvent;
  session: Session | null;
  reason: string;
}

export type DeliveryRiskTier = 'low' | 'medium' | 'high';

export function classifyDeliveryRisk(
  changedPaths: string[],
  hasConflicts: boolean
): { riskTier: DeliveryRiskTier; riskReasons: string[] } {
  const reasons: string[] = [];
  if (hasConflicts) reasons.push('存在合并冲突');
  const highRe = /(?:^|\/)(?:auth|security|policy|routes|storage|db|migrations?|billing|permissions?)(?:\/|\.|$)/i;
  const lowRe = /(?:^|\/)(?:docs?|tests?|__tests__)(?:\/|$)|\.(?:md|css|scss|txt|svg|png)$/i;
  const hitsHigh = changedPaths.some((p) => highRe.test(p.replace(/\\/g, '/')));
  if (hitsHigh) reasons.push('涉及安全/路由/存储核心路径');
  if (reasons.length > 0) return { riskTier: 'high', riskReasons: reasons };
  if (changedPaths.length > 0 && changedPaths.every((p) => lowRe.test(p.replace(/\\/g, '/')))) {
    return { riskTier: 'low', riskReasons: ['仅涉及文档/测试/样式文件'] };
  }
  return { riskTier: 'medium', riskReasons: ['常规业务逻辑改动'] };
}

export interface DeliveryQueueEntry {
  sessionId: string;
  title: string;
  goal: string;
  status: Session['status'];
  debatePreset: DebatePresetId;
  currentRound: number;
  maxRounds: number;
  worktree: NonNullable<Session['worktree']>;
  riskTier: DeliveryRiskTier;
  riskReasons: string[];
  latestVerification: {
    ok: boolean;
    command: string;
    exitCode: number;
    durationMs: number;
    at: string;
  } | null;
  diff: Pick<
    WorktreeDiffResult,
    'aheadCount' | 'dirtyCount' | 'files' | 'stat' | 'hasConflicts' | 'conflicts' | 'diffText'
  > | null;
  deliveries: ReturnType<AgentBridgeStore['listDeliveryRecords']>;
  updatedAt: string;
}

export class ControlPlaneTriggerEngine {
  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker,
    private readonly orchestrator: Orchestrator,
    private readonly worktrees: WorktreeManager,
    private readonly publicBaseUrl: () => string,
    private readonly maxConcurrentAutonomous = DEFAULT_MAX_CONCURRENT_AUTONOMOUS
  ) {}

  // ==================== WORKSPACE REGISTRY ====================

  listWorkspaces(): RegisteredWorkspace[] {
    return this.store.listRegisteredWorkspaces();
  }

  registerWorkspace(input: {
    name: string;
    repoDir: string;
    defaultVerifyCmd?: string;
    defaultPreset?: DebatePresetId;
    defaultIsolation?: IsolationMode;
    enabled?: boolean;
  }): RegisteredWorkspace {
    const cfg = this.store.getConfig();
    const safeDir = resolveSafeWorkingDir(cfg, input.repoDir);
    if (!fs.existsSync(safeDir) || !fs.statSync(safeDir).isDirectory()) {
      throw new Error(`注册的工作区目录不存在: ${safeDir}`);
    }
    const existing = this.store.findRegisteredWorkspaceByRepoDir(safeDir);
    const ts = nowIso();
    const ws: RegisteredWorkspace = {
      id: existing?.id ?? uid('ws'),
      name: input.name.trim(),
      repoDir: safeDir,
      defaultVerifyCmd: (input.defaultVerifyCmd ?? existing?.defaultVerifyCmd ?? 'npm test').trim(),
      defaultPreset: input.defaultPreset ?? existing?.defaultPreset ?? 'dev_pipeline',
      defaultIsolation: input.defaultIsolation ?? existing?.defaultIsolation ?? 'git_worktree',
      enabled: input.enabled ?? existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? ts,
      updatedAt: ts,
    };
    this.store.upsertRegisteredWorkspace(ws);
    this.sse.broadcast('control_plane_updated', { type: 'workspace_upserted', workspace: ws });
    return ws;
  }

  updateWorkspace(
    id: string,
    patch: Partial<Omit<RegisteredWorkspace, 'id' | 'createdAt' | 'updatedAt'>>
  ): RegisteredWorkspace {
    const existing = this.store.getRegisteredWorkspace(id);
    if (!existing) throw new Error('项目工作区不存在');
    let nextDir = existing.repoDir;
    if (patch.repoDir && patch.repoDir.trim()) {
      nextDir = resolveSafeWorkingDir(this.store.getConfig(), patch.repoDir.trim());
    }
    const updated: RegisteredWorkspace = {
      ...existing,
      name: patch.name?.trim() || existing.name,
      repoDir: nextDir,
      defaultVerifyCmd: patch.defaultVerifyCmd !== undefined ? patch.defaultVerifyCmd.trim() : existing.defaultVerifyCmd,
      defaultPreset: patch.defaultPreset ?? existing.defaultPreset,
      defaultIsolation: patch.defaultIsolation ?? existing.defaultIsolation,
      enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
      updatedAt: nowIso(),
    };
    this.store.upsertRegisteredWorkspace(updated);
    this.sse.broadcast('control_plane_updated', { type: 'workspace_upserted', workspace: updated });
    return updated;
  }

  deleteWorkspace(id: string): boolean {
    const ok = this.store.deleteRegisteredWorkspace(id);
    if (ok) this.sse.broadcast('control_plane_updated', { type: 'workspace_deleted', id });
    return ok;
  }

  // ==================== TRIGGER RULES ====================

  listRules(workspaceId?: string): TriggerRule[] {
    return this.store.listTriggerRules(workspaceId);
  }

  createRule(input: {
    name: string;
    workspaceId: string;
    kind: TriggerKind;
    eventFilter?: string;
    verifyCmd?: string;
    preset?: DebatePresetId;
    participants?: string[];
    autoStart?: boolean;
    cooldownSec?: number;
    budgetPolicy?: Partial<BudgetPolicy>;
    enabled?: boolean;
  }): TriggerRule {
    const ws = this.store.getRegisteredWorkspace(input.workspaceId);
    if (!ws) throw new Error('关联的项目工作区不存在');
    const ts = nowIso();
    const rule: TriggerRule = {
      id: uid('rule'),
      name: input.name.trim(),
      workspaceId: ws.id,
      kind: input.kind,
      eventFilter: (input.eventFilter || '').trim(),
      verifyCmd: (input.verifyCmd ?? ws.defaultVerifyCmd).trim(),
      preset: input.preset ?? (input.kind === 'git_hook' ? 'code_review' : ws.defaultPreset),
      participants:
        Array.isArray(input.participants) && input.participants.length > 0
          ? input.participants.map((p) => p.toLowerCase())
          : ['gemini', 'codex', 'workbuddy'],
      autoStart: Boolean(input.autoStart),
      cooldownSec: Math.max(60, Math.min(86400, Number(input.cooldownSec) || 600)),
      budgetPolicy: BudgetPolicySchema.parse({ ...DEFAULT_BUDGET_POLICY, ...(input.budgetPolicy || {}) }),
      enabled: input.enabled !== false,
      lastTriggeredAt: null,
      triggerCount: 0,
      createdAt: ts,
      updatedAt: ts,
    };
    this.store.upsertTriggerRule(rule);
    this.sse.broadcast('control_plane_updated', { type: 'rule_upserted', rule });
    return rule;
  }

  updateRule(id: string, patch: Partial<Omit<TriggerRule, 'id' | 'createdAt' | 'updatedAt'>>): TriggerRule {
    const existing = this.store.getTriggerRule(id);
    if (!existing) throw new Error('触发规则不存在');
    const updated: TriggerRule = {
      ...existing,
      ...patch,
      name: patch.name?.trim() || existing.name,
      cooldownSec:
        patch.cooldownSec !== undefined
          ? Math.max(60, Math.min(86400, Number(patch.cooldownSec) || 600))
          : existing.cooldownSec,
      budgetPolicy: patch.budgetPolicy
        ? BudgetPolicySchema.parse({ ...existing.budgetPolicy, ...patch.budgetPolicy })
        : existing.budgetPolicy,
      updatedAt: nowIso(),
    };
    this.store.upsertTriggerRule(updated);
    this.sse.broadcast('control_plane_updated', { type: 'rule_upserted', rule: updated });
    return updated;
  }

  deleteRule(id: string): boolean {
    const ok = this.store.deleteTriggerRule(id);
    if (ok) this.sse.broadcast('control_plane_updated', { type: 'rule_deleted', id });
    return ok;
  }

  // ==================== LOOP GUARD & EVENT INGESTION ====================

  /**
   * Anti-recursion Loop Guard: blocks any event originating from AgentBridge itself
   * (`agentbridge/*` branches, `Co-Authored-By: AgentBridge` commits, or `AGENTBRIDGE_INTERNAL=1`).
   */
  detectLoopGuard(input: InboundControlPlaneEvent): string | null {
    if (input.internal) {
      return '检测到 AGENTBRIDGE_INTERNAL 内部标记，防递归拦截';
    }
    const branch = String(input.branchName || '').trim();
    if (branch && /^agentbridge\//i.test(branch)) {
      return `检测到 AgentBridge 隔离分支 (${branch})，防递归拦截`;
    }
    const msgAndAuthor = `${input.commitMessage || ''}\n${input.author || ''}`;
    if (/Co-Authored-By:\s*AgentBridge/i.test(msgAndAuthor)) {
      return '检测到 Co-Authored-By: AgentBridge 提交尾标，防递归拦截';
    }
    return null;
  }

  private computeDedupeKey(input: InboundControlPlaneEvent, workspaceId: string | null): string {
    if (input.dedupeKey?.trim()) return input.dedupeKey.trim().slice(0, 120);
    const raw = [
      input.kind,
      workspaceId || input.repoDir || '',
      input.eventName || '',
      input.branchName || '',
      input.commitHash || '',
      (input.summary || input.errorOutput || '').slice(0, 120),
    ].join('|');
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
  }

  /**
   * Ingests a Control Plane event (cron_verify failure, git_hook, or inbound webhook)
   * with Loop Guard, idempotency deduplication, per-rule cooldown, global concurrency gate,
   * and automatic isolated Worktree session creation.
   */
  async ingestEvent(input: InboundControlPlaneEvent): Promise<IngestEventResult> {
    const ws =
      (input.workspaceId ? this.store.getRegisteredWorkspace(input.workspaceId) : null) ||
      (input.repoDir ? this.store.findRegisteredWorkspaceByRepoDir(input.repoDir) : null);
    const dedupeKey = this.computeDedupeKey(input, ws?.id ?? null);

    // 1. Loop Guard (highest priority security red line!)
    const loopReason = this.detectLoopGuard(input);
    if (loopReason) {
      const ev = this.store.addControlPlaneEvent({
        workspaceId: ws?.id ?? null,
        ruleId: null,
        kind: input.kind,
        dedupeKey,
        status: 'ignored_loop_guard',
        summary: loopReason,
        sessionId: null,
        payload: input.payload ?? null,
      });
      this.sse.broadcast('control_plane_updated', { type: 'event', event: ev });
      return { triggered: false, event: ev, session: null, reason: loopReason };
    }

    // 2. Match workspace & enabled rule
    if (!ws || !ws.enabled) {
      const reason = '未匹配到已启用的项目工作区注册记录';
      const ev = this.store.addControlPlaneEvent({
        workspaceId: ws?.id ?? null,
        ruleId: null,
        kind: input.kind,
        dedupeKey,
        status: 'ignored_no_rule',
        summary: reason,
        sessionId: null,
        payload: input.payload ?? null,
      });
      this.sse.broadcast('control_plane_updated', { type: 'event', event: ev });
      return { triggered: false, event: ev, session: null, reason };
    }

    const rules = this.store.listTriggerRules(ws.id).filter((r) => r.enabled && r.kind === input.kind);
    const eventTag = `${input.eventName || ''} ${input.branchName || ''} ${input.summary || ''}`.toLowerCase();
    const matchedRule = rules.find((r) => {
      if (!r.eventFilter.trim()) return true;
      return eventTag.includes(r.eventFilter.trim().toLowerCase());
    });

    if (!matchedRule) {
      const reason = `工作区「${ws.name}」没有匹配 ${input.kind} 的启用触发规则`;
      const ev = this.store.addControlPlaneEvent({
        workspaceId: ws.id,
        ruleId: null,
        kind: input.kind,
        dedupeKey,
        status: 'ignored_no_rule',
        summary: reason,
        sessionId: null,
        payload: input.payload ?? null,
      });
      this.sse.broadcast('control_plane_updated', { type: 'event', event: ev });
      return { triggered: false, event: ev, session: null, reason };
    }

    // 3. Idempotency deduplication
    const cooldownMs = Math.max(60, matchedRule.cooldownSec) * 1000;
    if (this.store.hasRecentControlPlaneDedupeKey(dedupeKey, cooldownMs)) {
      const reason = `幂等去重命中 (${dedupeKey})，跳过重复触发`;
      const ev = this.store.addControlPlaneEvent({
        workspaceId: ws.id,
        ruleId: matchedRule.id,
        kind: input.kind,
        dedupeKey,
        status: 'ignored_duplicate',
        summary: reason,
        sessionId: null,
        payload: input.payload ?? null,
      });
      this.sse.broadcast('control_plane_updated', { type: 'event', event: ev });
      return { triggered: false, event: ev, session: null, reason };
    }

    // 4. Per-rule cooldown gate
    if (matchedRule.lastTriggeredAt) {
      const elapsedMs = Date.now() - new Date(matchedRule.lastTriggeredAt).getTime();
      if (elapsedMs < cooldownMs) {
        const remainSec = Math.ceil((cooldownMs - elapsedMs) / 1000);
        const reason = `规则「${matchedRule.name}」处于冷却期（剩余 ${remainSec}s）`;
        const ev = this.store.addControlPlaneEvent({
          workspaceId: ws.id,
          ruleId: matchedRule.id,
          kind: input.kind,
          dedupeKey,
          status: 'ignored_cooldown',
          summary: reason,
          sessionId: null,
          payload: input.payload ?? null,
        });
        this.sse.broadcast('control_plane_updated', { type: 'event', event: ev });
        return { triggered: false, event: ev, session: null, reason };
      }
    }

    // 5. Global concurrency cap (default max 2 active background autonomous sessions)
    const activeSessions = this.store
      .listSessions()
      .filter((s) => s.status === 'running' || s.status === 'waiting_agent' || s.status === 'verifying');
    if (activeSessions.length >= this.maxConcurrentAutonomous) {
      const reason = `全局并发闸门拦截：当前已有 ${activeSessions.length}/${this.maxConcurrentAutonomous} 个运行中自治会话`;
      const ev = this.store.addControlPlaneEvent({
        workspaceId: ws.id,
        ruleId: matchedRule.id,
        kind: input.kind,
        dedupeKey,
        status: 'ignored_concurrency',
        summary: reason,
        sessionId: null,
        payload: input.payload ?? null,
      });
      this.sse.broadcast('control_plane_updated', { type: 'event', event: ev });
      return { triggered: false, event: ev, session: null, reason };
    }

    // 6. Create isolated autonomous session bound to budgetPolicy
    const cfg = this.store.getConfig();
    const ts = nowIso();
    const kindLabel =
      input.kind === 'git_hook' ? 'Git 审查' : input.kind === 'cron_verify' ? '巡检修复' : 'Webhook 告警';
    const goalParts = [
      `[${kindLabel}] 项目：${ws.name}（规则：${matchedRule.name}）`,
      input.branchName ? `分支：${input.branchName}${input.commitHash ? ` @ ${input.commitHash.slice(0, 8)}` : ''}` : '',
      input.commitMessage ? `提交说明：${input.commitMessage.slice(0, 240)}` : '',
      input.summary ? `事件摘要：${input.summary.slice(0, 400)}` : '',
      input.errorOutput ? `报错输出：\n${input.errorOutput.slice(0, 900)}` : '',
    ].filter(Boolean);

    let session: Session = {
      id: uid('sess'),
      title: `[${kindLabel}] ${ws.name} · ${matchedRule.name}`.slice(0, 64),
      autoTitle: false,
      goal: goalParts.join('\n'),
      workspaceDir: ws.repoDir,
      channelId: 'general-hub',
      participants: matchedRule.participants.length > 0 ? [...matchedRule.participants] : ['gemini', 'codex', 'workbuddy'],
      sessionMode: 'multi_agent',
      geminiModel: cfg.geminiModel,
      geminiMode: cfg.geminiMode,
      systemPrompt: '【控制面自治安全护栏】仅在隔离 Worktree 内做最小修复或代码审查，严禁修改主分支或执行 git push。',
      mode: 'unattended',
      executionEngine: 'autonomous',
      debatePreset: matchedRule.preset,
      autoVerifyCmd: matchedRule.verifyCmd || ws.defaultVerifyCmd,
      requireVerifyBeforeConsensus: matchedRule.preset === 'dev_pipeline',
      silentContract: true,
      maxRounds: 4,
      currentRound: 0,
      cooldownSec: 3,
      status: 'idle',
      currentSpeaker: null,
      turnEpoch: 0,
      stepOnly: false,
      consecutiveErrors: 0,
      consensusVotes: [],
      consensusScores: {},
      providerThreads: {},
      geminiConversationUrl: null,
      geminiPromptInjectedAt: null,
      agentCursors: {},
      activeBlindBatch: null,
      lastAutoVerifyFingerprint: null,
      forkedFromSessionId: null,
      forkedAtMessageId: null,
      digest: null,
      isolationMode: 'shared',
      worktree: null,
      budgetPolicy: matchedRule.budgetPolicy,
      createdAt: ts,
      updatedAt: ts,
    };

    this.store.upsertSession(session);
    this.sse.broadcast('session_created', session);

    // Automatically isolate in a Git Worktree when workspace requests git_worktree isolation
    if (ws.defaultIsolation === 'git_worktree') {
      try {
        const prov = await this.worktrees.provision(session.id, { baseRepoDir: ws.repoDir });
        session = prov.session;
      } catch (err) {
        const tr = this.store.addTrace({
          level: 'warn',
          sessionId: session.id,
          messageId: null,
          senderId: 'control-plane',
          targetId: ws.id,
          summary: `Worktree 隔离派生降级为共享目录：${err instanceof Error ? err.message : String(err)}`,
        });
        this.sse.broadcast('trace', tr);
      }
    }

    matchedRule.lastTriggeredAt = nowIso();
    matchedRule.triggerCount += 1;
    matchedRule.updatedAt = nowIso();
    this.store.upsertTriggerRule(matchedRule);

    if (matchedRule.autoStart) {
      session = this.orchestrator.startSession(session.id);
    }

    const ev = this.store.addControlPlaneEvent({
      workspaceId: ws.id,
      ruleId: matchedRule.id,
      kind: input.kind,
      dedupeKey,
      status: 'triggered',
      summary: `已触发「${matchedRule.name}」→ 创建会话「${session.title}」${session.worktree ? ` (${session.worktree.branchName})` : ''}`,
      sessionId: session.id,
      payload: input.payload ?? null,
    });
    this.sse.broadcast('control_plane_updated', { type: 'event', event: ev, rule: matchedRule });

    // Notify configured webhook with `/mobile` deep link
    const webhookUrl = cfg.notifyWebhookUrl;
    if (webhookUrl) {
      const mobileLink = `${this.publicBaseUrl()}/mobile`;
      const isFeishu = /feishu|larksuite/i.test(webhookUrl);
      const text = `[AgentBridge 控制面触发] ${ws.name} · ${matchedRule.name}\n会话: ${session.title}\n分支: ${session.worktree?.branchName || 'shared'}\n移动审批直达: ${mobileLink}`;
      void safeWebhookPost(
        webhookUrl,
        isFeishu
          ? { msg_type: 'text', content: { text } }
          : { event: 'control_plane_triggered', workspaceId: ws.id, sessionId: session.id, linkUrl: mobileLink }
      );
    }

    return { triggered: true, event: ev, session, reason: ev.summary };
  }

  // ==================== GIT HOOK GENERATOR / INSTALLER ====================

  buildGitHookScript(opts: {
    hookType: 'post-commit' | 'pre-push';
    repoDir: string;
    serverUrl: string;
    token: string;
  }): string {
    const escapedDir = opts.repoDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const url = `${opts.serverUrl.replace(/\/+$/, '')}/api/control-plane/events`;
    return [
      '#!/bin/sh',
      '# Managed by AgentBridge Control Plane (Loop-Guarded)',
      'if [ "${AGENTBRIDGE_INTERNAL:-0}" = "1" ]; then',
      '  exit 0',
      'fi',
      'BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")',
      'case "$BRANCH" in',
      '  agentbridge/*) exit 0 ;;',
      'esac',
      'COMMIT_HASH=$(git rev-parse HEAD 2>/dev/null || echo "")',
      'COMMIT_MSG=$(git log -1 --pretty=%B 2>/dev/null | tr "\\n" " " | cut -c1-240)',
      'echo "$COMMIT_MSG" | grep -qi "Co-Authored-By: AgentBridge" && exit 0',
      `PAYLOAD=$(printf '{"kind":"git_hook","eventName":"${opts.hookType}","repoDir":"${escapedDir}","branchName":"%s","commitHash":"%s","commitMessage":"%s"}' "$BRANCH" "$COMMIT_HASH" "$(echo "$COMMIT_MSG" | sed 's/"/\\\\"/g')")`,
      `curl -sS -m 3 -X POST "${url}" \\`,
      '  -H "Content-Type: application/json" \\',
      `  -H "Authorization: Bearer ${opts.token}" \\`,
      '  -d "$PAYLOAD" >/dev/null 2>&1 &',
      'exit 0',
      '',
    ].join('\n');
  }

  async installGitHook(
    workspaceId: string,
    opts: { hookType: 'post-commit' | 'pre-push'; token: string; apply?: boolean }
  ): Promise<{ hookPath: string; script: string; installed: boolean; tokenRedacted?: boolean }> {
    const ws = this.store.getRegisteredWorkspace(workspaceId);
    if (!ws) throw new Error('项目工作区不存在');
    const { repoRoot, gitCommonDir } = await this.worktrees.resolveValidatedGitRepo(ws.repoDir);
    const hooksDir = path.join(gitCommonDir, 'hooks');
    const hookPath = path.join(hooksDir, opts.hookType);
    const previewScript = this.buildGitHookScript({
      hookType: opts.hookType,
      repoDir: repoRoot,
      serverUrl: this.publicBaseUrl(),
      token: '<REDACTED_CONTROL_PLANE_TOKEN>',
    });

    if (!opts.apply) {
      return { hookPath, script: previewScript, installed: false, tokenRedacted: true };
    }

    const realScript = this.buildGitHookScript({
      hookType: opts.hookType,
      repoDir: repoRoot,
      serverUrl: this.publicBaseUrl(),
      token: opts.token,
    });

    fs.mkdirSync(hooksDir, { recursive: true });
    if (fs.existsSync(hookPath)) {
      const existing = fs.readFileSync(hookPath, 'utf8');
      if (existing.trim() && !existing.includes('Managed by AgentBridge Control Plane')) {
        throw new Error(`目标仓库已存在自定义 ${opts.hookType} hook，为避免覆盖请先备份或手动整合`);
      }
    }
    fs.writeFileSync(hookPath, realScript, { encoding: 'utf8', mode: 0o755 });
    return { hookPath, script: previewScript, installed: true, tokenRedacted: true };
  }

  // ==================== DELIVERY APPROVAL QUEUE ====================

  async listDeliveryQueue(): Promise<DeliveryQueueEntry[]> {
    const sessions = this.store.listSessions().filter((s) => s.worktree && s.worktree.status === 'active');
    const entries: DeliveryQueueEntry[] = [];

    for (const s of sessions) {
      const verifs = this.store.listVerificationRuns(s.id, 5);
      const latest = verifs.length > 0 ? verifs[verifs.length - 1]! : null;
      let diff: DeliveryQueueEntry['diff'] = null;
      try {
        const d = await this.worktrees.getDiff(s.id);
        diff = {
          aheadCount: d.aheadCount,
          dirtyCount: d.dirtyCount,
          files: d.files,
          stat: d.stat,
          hasConflicts: d.hasConflicts,
          conflicts: d.conflicts,
          diffText: d.diffText.slice(0, 12_000),
        };
      } catch {
        diff = null;
      }

      const { riskTier, riskReasons } = classifyDeliveryRisk(diff?.files.map((f) => f.path) || [], Boolean(diff?.hasConflicts));

      entries.push({
        sessionId: s.id,
        title: s.title,
        goal: s.goal,
        status: s.status,
        debatePreset: s.debatePreset,
        currentRound: s.currentRound,
        maxRounds: s.maxRounds,
        worktree: s.worktree!,
        riskTier,
        riskReasons,
        latestVerification: latest
          ? {
              ok: latest.ok,
              command: latest.command,
              exitCode: latest.exitCode,
              durationMs: latest.durationMs,
              at: latest.at,
            }
          : null,
        diff,
        deliveries: this.store.listDeliveryRecords({ sessionId: s.id, limit: 10 }),
        updatedAt: s.updatedAt,
      });
    }

    const tierRank: Record<DeliveryRiskTier, number> = { high: 0, medium: 1, low: 2 };
    return entries.sort((a, b) => {
      const ac = a.diff?.hasConflicts ? 0 : 1;
      const bc = b.diff?.hasConflicts ? 0 : 1;
      if (ac !== bc) return ac - bc;
      if (tierRank[a.riskTier] !== tierRank[b.riskTier]) return tierRank[a.riskTier] - tierRank[b.riskTier];
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }
}

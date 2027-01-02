import {
  DEFAULT_BUDGET_POLICY,
  type ArenaRecord,
  type DebatePresetId,
  type ExecutionEngine,
  type Session,
  type Watchdog,
} from '../../shared/schemas.js';
import { DEBATE_PRESETS } from '../../shared/constants.js';
import type { ControlPlaneTriggerEngine } from '../control-plane/trigger-engine.js';
import type { WorktreeManager } from '../git/worktree-manager.js';
import { safeWebhookPost } from '../security/ssrf.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';
import { executeVerificationCommand } from './verification-gate.js';

export interface ArenaBranchStats {
  sessionId: string;
  title: string;
  status: string;
  debatePreset: string;
  executionEngine: string;
  rounds: number;
  maxRounds: number;
  agentReplies: number;
  totalChars: number;
  totalDurationMs: number;
  verificationTotal: number;
  verificationPassed: number;
  consensusCount: number;
  digest: Session['digest'];
}

export interface ArenaComparison extends ArenaRecord {
  statsA: ArenaBranchStats | null;
  statsB: ArenaBranchStats | null;
}

export class ArenaService {
  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker,
    private readonly worktrees?: WorktreeManager
  ) {}

  summarizeBranch(sessionId: string): ArenaBranchStats | null {
    const sess = this.store.getSession(sessionId);
    if (!sess) return null;
    const msgs = this.store.listMessages({ sessionId, limit: 300 }).filter((m) => m.senderId !== 'you');
    const totalChars = msgs.reduce((acc, m) => acc + m.content.length, 0);
    const totalDurationMs = msgs.reduce((acc, m) => {
      const payload = m.payload && typeof m.payload === 'object' ? (m.payload as Record<string, unknown>) : null;
      const meta = payload?.meta && typeof payload.meta === 'object' ? (payload.meta as Record<string, unknown>) : null;
      return acc + Number(payload?.durationMs || meta?.durationMs || 0);
    }, 0);
    const verifs = this.store.listVerificationRuns(sessionId, 50);
    const verifPassed = verifs.filter((v) => v.ok).length;
    return {
      sessionId: sess.id,
      title: sess.title,
      status: sess.status,
      debatePreset: sess.debatePreset,
      executionEngine: sess.executionEngine,
      rounds: sess.currentRound,
      maxRounds: sess.maxRounds,
      agentReplies: msgs.length,
      totalChars,
      totalDurationMs,
      verificationTotal: verifs.length,
      verificationPassed: verifPassed,
      consensusCount: sess.consensusVotes.length,
      digest: sess.digest,
    };
  }

  buildComparison(arena: ArenaRecord): ArenaComparison {
    return {
      ...arena,
      statsA: this.summarizeBranch(arena.branchASessionId),
      statsB: this.summarizeBranch(arena.branchBSessionId),
    };
  }

  listComparisons(): ArenaComparison[] {
    return this.store.listArenas(50).map((a) => this.buildComparison(a));
  }

  /**
   * Creates two completely thread-isolated A/B branches from a source session.
   * Clears providerThreads (geminiRoomId, codexConversationId, claudeSessionId),
   * geminiConversationUrl, agentCursors, activeBlindBatch, and verificationRuns!
   */
  async createArena(
    sourceSessionId: string,
    opts: {
      labelA?: string;
      labelB?: string;
      presetA?: DebatePresetId;
      presetB?: DebatePresetId;
      executionEngine?: ExecutionEngine;
      isolateWorktrees?: boolean;
    } = {}
  ): Promise<{ arena: ArenaComparison; branchA: Session; branchB: Session }> {
    const src = this.store.getSession(sourceSessionId);
    if (!src) throw new Error('源会话不存在');

    const labelA = String(opts.labelA || '分支 A').trim();
    const labelB = String(opts.labelB || '分支 B').trim();
    const presetA: DebatePresetId = opts.presetA && opts.presetA in DEBATE_PRESETS ? opts.presetA : 'red_blue';
    const presetB: DebatePresetId = opts.presetB && opts.presetB in DEBATE_PRESETS ? opts.presetB : 'balanced';
    const engine: ExecutionEngine = opts.executionEngine || 'autonomous';
    const baseWorkspace = src.worktree?.baseRepoDir || src.workspaceDir;

    const makeBranch = (label: string, preset: DebatePresetId): Session => {
      const ts = nowIso();
      const b: Session = {
        ...src,
        id: uid('sess'),
        title: `${src.title} [${label}]`,
        autoTitle: false,
        workspaceDir: baseWorkspace,
        debatePreset: preset,
        executionEngine: engine,
        currentRound: 0,
        status: 'idle',
        currentSpeaker: null,
        turnEpoch: 0,
        stepOnly: false,
        consecutiveErrors: 0,
        consensusVotes: [],
        consensusScores: {},
        // Strictly clear all external provider threads so Branch A & B NEVER cross-contaminate!
        providerThreads: {},
        geminiConversationUrl: null,
        geminiPromptInjectedAt: null,
        agentCursors: {},
        activeBlindBatch: null,
        lastAutoVerifyFingerprint: null,
        forkedFromSessionId: src.id,
        forkedAtMessageId: null,
        digest: null,
        isolationMode: 'shared',
        worktree: null,
        budgetPolicy: { ...DEFAULT_BUDGET_POLICY, ...(src.budgetPolicy || {}) },
        createdAt: ts,
        updatedAt: ts,
      };
      this.store.upsertSession(b);
      this.sse.broadcast('session_created', b);
      return b;
    };

    let branchA = makeBranch(labelA, presetA);
    let branchB = makeBranch(labelB, presetB);

    if (opts.isolateWorktrees && this.worktrees && baseWorkspace) {
      try {
        branchA = (await this.worktrees.provision(branchA.id, { baseRepoDir: baseWorkspace })).session;
        branchB = (await this.worktrees.provision(branchB.id, { baseRepoDir: baseWorkspace })).session;
      } catch (err) {
        const tr = this.store.addTrace({
          level: 'warn',
          sessionId: src.id,
          messageId: null,
          senderId: 'arena',
          targetId: null,
          summary: `Arena 独立 Worktree 派生跳过（将使用共享工作区）：${err instanceof Error ? err.message : String(err)}`,
        });
        this.sse.broadcast('trace', tr);
      }
    }

    const ts = nowIso();
    const rec: ArenaRecord = {
      id: uid('arena'),
      sourceSessionId: src.id,
      goal: (src.goal || src.title).slice(0, 240),
      branchASessionId: branchA.id,
      branchALabel: labelA,
      branchBSessionId: branchB.id,
      branchBLabel: labelB,
      winner: null,
      notes: '',
      createdAt: ts,
      updatedAt: ts,
    };
    this.store.upsertArena(rec);
    const comparison = this.buildComparison(rec);
    this.sse.broadcast('arena_updated', comparison);
    return { arena: comparison, branchA, branchB };
  }

  updateArena(id: string, patch: { winner?: 'A' | 'B' | 'tie' | null; notes?: string }): ArenaComparison {
    const existing = this.store.getArena(id);
    if (!existing) throw new Error('竞技场记录不存在');
    const updated: ArenaRecord = {
      ...existing,
      winner: patch.winner !== undefined ? patch.winner : existing.winner,
      notes: patch.notes !== undefined ? String(patch.notes).slice(0, 1000) : existing.notes,
      updatedAt: nowIso(),
    };
    this.store.upsertArena(updated);
    const comp = this.buildComparison(updated);
    this.sse.broadcast('arena_updated', comp);
    return comp;
  }
}

export class WatchdogManager {
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly runningIds = new Set<string>();

  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker,
    private readonly publicBaseUrl: () => string,
    private readonly controlPlane?: ControlPlaneTriggerEngine
  ) {}

  syncAll(): void {
    const list = this.store.listWatchdogs();
    const activeIds = new Set<string>();
    for (const wd of list) {
      if (wd.enabled) {
        activeIds.add(wd.id);
        if (!this.timers.has(wd.id)) {
          this.schedule(wd);
        }
      }
    }
    for (const [id, timer] of this.timers.entries()) {
      if (!activeIds.has(id)) {
        clearInterval(timer);
        this.timers.delete(id);
      }
    }
  }

  private schedule(wd: Watchdog): void {
    this.stop(wd.id);
    const intervalMs = Math.max(60, wd.intervalSec) * 1000;
    const timer = setInterval(() => {
      void this.runOnce(wd.id).catch((err) => {
        const tr = this.store.addTrace({
          level: 'error',
          sessionId: null,
          messageId: null,
          senderId: 'watchdog',
          targetId: wd.id,
          summary: `巡检「${wd.name}」执行异常: ${err instanceof Error ? err.message : String(err)}`,
        });
        this.sse.broadcast('trace', tr);
      });
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.timers.set(wd.id, timer);
  }

  stop(id: string): void {
    const t = this.timers.get(id);
    if (t) {
      clearInterval(t);
      this.timers.delete(id);
    }
  }

  stopAll(): void {
    for (const t of this.timers.values()) clearInterval(t);
    this.timers.clear();
  }

  async runOnce(id: string, opts: { confirmed?: boolean } = {}): Promise<{ watchdog: Watchdog; ok: boolean; output: string } | null> {
    if (this.runningIds.has(id)) return null;
    const wd = this.store.getWatchdog(id);
    if (!wd) return null;

    this.runningIds.add(id);
    try {
      const config = this.store.getConfig();
      const res = await executeVerificationCommand({
        sessionId: `wd_${wd.id}`,
        command: wd.command,
        cwd: wd.workspaceDir,
        sessionWorkspaceDir: wd.workspaceDir,
        config,
        timeoutMs: 45_000,
        confirmed: opts.confirmed ?? true,
      });

      const combinedOutput = [res.stdout, res.stderr].filter(Boolean).join('\n').slice(0, 1500);
      wd.lastRunAt = nowIso();
      wd.lastExitCode = res.exitCode;
      wd.lastOk = res.ok;
      wd.lastDurationMs = res.durationMs;
      wd.lastOutput = combinedOutput;
      wd.runCount += 1;
      if (!res.ok) wd.failCount += 1;
      this.store.upsertWatchdog(wd);
      this.sse.broadcast('watchdog_updated', wd);

      if (!res.ok) {
        await this.handleFailure(wd, res.exitCode, combinedOutput);
      }

      return { watchdog: wd, ok: res.ok, output: combinedOutput };
    } finally {
      this.runningIds.delete(id);
    }
  }

  private async handleFailure(wd: Watchdog, exitCode: number, output: string): Promise<void> {
    // Route through Control Plane cron_verify trigger if a registered workspace + enabled rule matches
    if (this.controlPlane) {
      const cpRes = await this.controlPlane.ingestEvent({
        kind: 'cron_verify',
        repoDir: wd.workspaceDir,
        eventName: wd.name,
        summary: `定时巡检「${wd.name}」命令 \`${wd.command}\` 失败 (exit ${exitCode})`,
        errorOutput: output,
        dedupeKey: `wd:${wd.id}:${exitCode}`,
        payload: { watchdogId: wd.id, command: wd.command, exitCode },
      });
      if (cpRes.triggered) {
        return;
      }
    }

    // Deduplicate: do NOT spam unbounded idle sessions if an open alert session for this watchdog already exists
    const expectedTitle = `[巡检告警] ${wd.name}`;
    const existingOpen = this.store
      .listSessions()
      .find((s) => s.title === expectedTitle && (s.status === 'idle' || s.status === 'paused' || s.status === 'running'));

    let alertSess = existingOpen;
    if (!alertSess) {
      const ts = nowIso();
      alertSess = {
        id: uid('sess'),
        title: expectedTitle,
        autoTitle: false,
        goal: `后台巡检命令 \`${wd.command}\` 失败 (exit ${exitCode})，请三方定位根因并给出最小修复补丁。\n报错摘要：\n${output.slice(0, 800)}`,
        workspaceDir: wd.workspaceDir,
        channelId: 'general-hub',
        participants: ['gemini', 'codex', 'workbuddy'],
        sessionMode: 'multi_agent',
        geminiModel: this.store.getConfig().geminiModel,
        geminiMode: this.store.getConfig().geminiMode,
        systemPrompt: '',
        mode: 'unattended',
        executionEngine: 'autonomous',
        debatePreset: 'code_review',
        autoVerifyCmd: wd.command,
        requireVerifyBeforeConsensus: true,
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
        budgetPolicy: { ...DEFAULT_BUDGET_POLICY },
        createdAt: ts,
        updatedAt: ts,
      };
      this.store.upsertSession(alertSess);
      this.sse.broadcast('session_created', alertSess);
    }

    const tr = this.store.addTrace({
      level: 'error',
      sessionId: alertSess.id,
      messageId: null,
      senderId: 'watchdog',
      targetId: wd.id,
      summary: `🚨 巡检「${wd.name}」失败 (exit ${exitCode}) → 关联修复会话「${alertSess.title}」`,
    });
    this.sse.broadcast('trace', tr);

    const webhookUrl = this.store.getConfig().notifyWebhookUrl;
    if (webhookUrl) {
      const mobileLink = `${this.publicBaseUrl()}/mobile`;
      const isFeishu = /feishu|larksuite/i.test(webhookUrl);
      const text = `[AgentBridge 巡检告警] ${wd.name}\n命令: ${wd.command}\n退出码: ${exitCode}\n直达链接: ${mobileLink}`;
      await safeWebhookPost(
        webhookUrl,
        isFeishu ? { msg_type: 'text', content: { text } } : { event: 'watchdog_failed', watchdogId: wd.id, exitCode, linkUrl: mobileLink }
      );
    }
  }
}

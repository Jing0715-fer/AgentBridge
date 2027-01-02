import {
  BudgetPolicySchema,
  DEFAULT_BUDGET_POLICY,
  DebatePresetIdSchema,
  type Session,
} from '../../shared/schemas.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import {
  createHotBackup,
  runWalCheckpointAndVacuum,
  verifyHotBackup,
} from '../storage/db-backup.js';
import type { ScheduledJob, ScheduledJobType } from '../storage/db-schedules.js';
import { buildCostTrends, estimateUsdCost } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import { runGovernanceDoctor } from './doctor.js';
import {
  dispatchOutboundEvent,
  listOutboundDeliveries,
  replayOutboundDelivery,
} from './outbound-webhook.js';
import { resolveRepoBudgetPolicy } from './workspace-profile.js';

export interface SchedulerJobDeps {
  store: AgentBridgeStore;
  sse: SseBroker;
  orchestrator: Orchestrator;
}

export interface JobExecResult {
  ok: boolean;
  summary: string;
  sessionId?: string | null;
  estimatedUsd: number;
  metrics?: Record<string, unknown>;
  error?: string | null;
}

export interface SchedulePreset {
  id: string;
  name: string;
  jobType: ScheduledJobType;
  scheduleKind: 'cron';
  cronExpr: string;
  misfirePolicy: 'skip' | 'run_once';
  description: string;
  payload: Record<string, unknown>;
}

export const SCHEDULE_PRESETS: SchedulePreset[] = [
  {
    id: 'preset-backup-verify',
    name: 'Nightly Backup & Verify',
    jobType: 'ops.backup_verify',
    scheduleKind: 'cron',
    cronExpr: '0 3 * * *',
    misfirePolicy: 'run_once',
    description: '每日 03:00 执行 SQLite 热备份并立即通过 SHA-256 与 PRAGMA integrity_check 双校验',
    payload: { label: 'nightly', maxRetention: 10 },
  },
  {
    id: 'preset-db-vacuum',
    name: 'Weekly SQLite WAL Vacuum',
    jobType: 'ops.db_vacuum',
    scheduleKind: 'cron',
    cronExpr: '0 4 * * 0',
    misfirePolicy: 'skip',
    description: '每周日 04:00 执行 WAL 截断检查点与 VACUUM 回收空闲页',
    payload: {},
  },
  {
    id: 'preset-webhook-replay',
    name: 'Webhook Dead-Letter Replay',
    jobType: 'ops.webhook_replay_failed',
    scheduleKind: 'cron',
    cronExpr: '*/30 * * * *',
    misfirePolicy: 'skip',
    description: '每 30 分钟扫描近 24h 失败出站 Webhook 死信并按上限批量重放',
    payload: { maxBatch: 10, lookbackHours: 24 },
  },
  {
    id: 'preset-doctor-digest',
    name: 'Daily Governance & Cost Digest',
    jobType: 'ops.doctor_digest',
    scheduleKind: 'cron',
    cronExpr: '0 9 * * *',
    misfirePolicy: 'skip',
    description: '每日 09:00 汇总 Governance Doctor 体检与 7 日 FinOps 成本异常并推送告警',
    payload: { days: 7, dailyUsdThreshold: 2.0 },
  },
  {
    id: 'preset-flywheel-overnight',
    name: 'Overnight Autonomous Flywheel',
    jobType: 'flywheel.overnight',
    scheduleKind: 'cron',
    cronExpr: '0 2 * * *',
    misfirePolicy: 'skip',
    description: '每日 02:00 自动扫描近 24h 失败 Turn 快照、配额护栏下批量回放寻优、回灌 Bandit 并沉淀避坑记忆',
    payload: { lookbackHours: 24, maxCases: 10, maxBudgetUsd: 1.0 },
  },
];

async function runBackupVerify(deps: SchedulerJobDeps, job: ScheduledJob): Promise<JobExecResult> {
  const label = typeof job.payload.label === 'string' ? job.payload.label : 'scheduled';
  const maxRetention = Number(job.payload.maxRetention) || 10;
  const created = createHotBackup(deps.store, { label, maxRetention });
  const verify = verifyHotBackup(deps.store, created.backup.filename);
  return {
    ok: verify.ok,
    estimatedUsd: 0,
    summary: verify.ok
      ? `热备份 ${verify.filename} 已创建并通过 SHA-256 + integrity_check (${verify.tableCount} 表，清理 ${created.prunedCount} 份旧快照)`
      : `热备份 ${verify.filename} 校验失败 (sha256=${verify.sha256Valid}, integrity=${verify.integrityMessage})`,
    error: verify.ok ? null : `备份校验失败: ${verify.integrityMessage}`,
    metrics: {
      filename: verify.filename,
      sha256Valid: verify.sha256Valid,
      integrityOk: verify.integrityOk,
      tableCount: verify.tableCount,
      prunedCount: created.prunedCount,
    },
  };
}

async function runDbVacuum(deps: SchedulerJobDeps): Promise<JobExecResult> {
  const res = runWalCheckpointAndVacuum(deps.store);
  return {
    ok: true,
    estimatedUsd: 0,
    summary: `WAL Vacuum 完成 (${res.durationMs}ms)：DB ${Math.round(res.dbSizeBytesBefore / 1024)}kB→${Math.round(res.dbSizeBytesAfter / 1024)}kB, WAL ${Math.round(res.walSizeBytesBefore / 1024)}kB→${Math.round(res.walSizeBytesAfter / 1024)}kB`,
    metrics: { ...res },
  };
}

async function runWebhookReplayFailed(deps: SchedulerJobDeps, job: ScheduledJob): Promise<JobExecResult> {
  const maxBatch = Math.min(Math.max(Number(job.payload.maxBatch ?? 10) || 10, 1), 50);
  const lookbackHours = Math.min(Math.max(Number(job.payload.lookbackHours ?? 24) || 24, 1), 168);
  const cutoffIso = new Date(Date.now() - lookbackHours * 3_600_000).toISOString();

  const all = listOutboundDeliveries(deps.store, 200);
  const succeededReplaySources = new Set(
    all.filter((d) => d.ok && d.replayedFrom).map((d) => d.replayedFrom as string)
  );
  const failedCandidates = all
    .filter(
      (d) =>
        !d.ok &&
        !d.dryRun &&
        d.createdAt >= cutoffIso &&
        !succeededReplaySources.has(d.deliveryId) &&
        !(d.replayedFrom && succeededReplaySources.has(d.replayedFrom))
    )
    .slice(0, maxBatch);

  if (failedCandidates.length === 0) {
    return {
      ok: true,
      estimatedUsd: 0,
      summary: `近 ${lookbackHours}h 无待重放 Webhook 死信`,
      metrics: { attempted: 0, succeeded: 0, failed: 0 },
    };
  }

  let succeeded = 0;
  let failed = 0;
  for (const item of failedCandidates) {
    try {
      const rec = await replayOutboundDelivery(deps.store, item.deliveryId);
      if (rec.ok) succeeded += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }

  return {
    ok: failed === 0,
    estimatedUsd: 0,
    summary: `Webhook 死信重放完成：成功 ${succeeded}/${failedCandidates.length}${failed ? `，仍失败 ${failed}` : ''}`,
    error: failed > 0 ? `${failed} 条死信重放仍失败` : null,
    metrics: { attempted: failedCandidates.length, succeeded, failed },
  };
}

async function runDoctorDigest(deps: SchedulerJobDeps, job: ScheduledJob): Promise<JobExecResult> {
  const repoDir =
    (typeof job.payload.repoDir === 'string' && job.payload.repoDir.trim()) || job.repoDir || undefined;
  const days = Math.min(Math.max(Number(job.payload.days ?? 7) || 7, 1), 90);
  const dailyUsdThreshold = Number(job.payload.dailyUsdThreshold ?? 2.0) || 2.0;

  const doctor = runGovernanceDoctor(deps.store, { repoDir });
  const trends = buildCostTrends(deps.store, { days, dailyUsdThreshold });
  const failedChecks = doctor.checks.filter((c) => c.status === 'fail');
  const warnChecks = doctor.checks.filter((c) => c.status === 'warn');

  const summary = `Doctor=${doctor.status.toUpperCase()} (fail=${failedChecks.length}, warn=${warnChecks.length}) · ${days}日总费用 $${trends.summary.totalEstimatedUsd.toFixed(4)} (异常天数 ${trends.summary.anomalyDays})`;
  const tr = deps.store.addTrace({
    level: failedChecks.length > 0 || trends.summary.anomalyDays > 0 ? 'warn' : 'info',
    sessionId: null,
    messageId: null,
    senderId: 'scheduler',
    targetId: job.id,
    summary: `[定时体检日报] ${summary}`,
  });
  deps.sse.broadcast('trace', tr);

  if (failedChecks.length > 0 || trends.summary.anomalyDays > 0) {
    await dispatchOutboundEvent(deps.store, 'schedule.completed', {
      jobId: job.id,
      jobName: job.name,
      digestAlert: true,
      doctorStatus: doctor.status,
      failedChecks: failedChecks.map((c) => ({ id: c.id, detail: c.detail })),
      costSummary: trends.summary,
    }).catch(() => {});
  }

  return {
    ok: true,
    estimatedUsd: 0,
    summary,
    metrics: {
      doctorStatus: doctor.status,
      failedChecks: failedChecks.length,
      warnChecks: warnChecks.length,
      totalEstimatedUsd: trends.summary.totalEstimatedUsd,
      anomalyDays: trends.summary.anomalyDays,
    },
  };
}

async function runAutonomousSession(deps: SchedulerJobDeps, job: ScheduledJob): Promise<JobExecResult> {
  const prompt = String(job.payload.prompt || '').trim();
  if (!prompt) {
    return {
      ok: false,
      estimatedUsd: 0,
      summary: 'session.run 缺少必填 payload.prompt',
      error: 'payload.prompt 不能为空',
    };
  }

  const cfg = deps.store.getConfig();
  const rawWs =
    (typeof job.payload.workspaceDir === 'string' && job.payload.workspaceDir.trim()) ||
    job.repoDir ||
    cfg.writePolicy.defaultWorkspace;

  let safeWs: string;
  try {
    safeWs = resolveSafeWorkingDir(cfg, rawWs);
  } catch (err) {
    return {
      ok: false,
      estimatedUsd: 0,
      summary: '工作区路径未通过安全策略校验',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const knownAgents = new Set(deps.store.listAgents().map((a) => a.id));
  const requestedAgents = Array.isArray(job.payload.agentIds)
    ? job.payload.agentIds.map((a) => String(a).toLowerCase()).filter((id) => knownAgents.has(id))
    : ['gemini', 'codex'];
  const participants = requestedAgents.length > 0 ? requestedAgents : ['gemini'];
  const presetParsed = DebatePresetIdSchema.safeParse(job.payload.debatePreset);
  const debatePreset = presetParsed.success ? presetParsed.data : 'dev_pipeline';
  const executionEngine =
    job.payload.executionEngine === 'sandbox' ? 'sandbox' : 'autonomous';
  const ts = nowIso();

  const session: Session = {
    id: uid('sess'),
    title: String(job.payload.title || job.name).slice(0, 100),
    autoTitle: false,
    goal: prompt.slice(0, 1000),
    workspaceDir: safeWs,
    channelId: 'general-hub',
    participants,
    sessionMode: participants.length === 1 ? 'solo_gemini' : 'multi_agent',
    geminiModel: cfg.geminiModel,
    geminiMode: cfg.geminiMode,
    systemPrompt: '',
    mode: 'unattended',
    executionEngine,
    debatePreset,
    autoVerifyCmd: '',
    requireVerifyBeforeConsensus: debatePreset === 'dev_pipeline',
    requirePlanApproval: false,
    pendingPlan: null,
    silentContract: job.payload.silentContract !== false,
    maxRounds: Math.min(Math.max(Number(job.payload.maxRounds) || 4, 1), 15),
    currentRound: 0,
    cooldownSec: executionEngine === 'sandbox' ? 1 : 3,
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
    budgetPolicy: BudgetPolicySchema.parse({
      ...DEFAULT_BUDGET_POLICY,
      ...resolveRepoBudgetPolicy(safeWs),
    }),
    visualVerify: null,
    createdAt: ts,
    updatedAt: ts,
  };

  deps.store.upsertSession(session);
  deps.sse.broadcast('session_created', session);
  deps.orchestrator.startSession(session.id);

  // Sum any telemetry already recorded for this session (e.g., synchronous sandbox turns)
  const turns = deps.store.listTurnTelemetry({ sessionId: session.id, limit: 200 });
  const estimatedUsd = Number(
    turns
      .reduce((acc, t) => acc + estimateUsdCost(t.providerId, t.estInputTokens, t.estOutputTokens), 0)
      .toFixed(4)
  );

  return {
    ok: true,
    sessionId: session.id,
    estimatedUsd,
    summary: `已拉起定时自治会话「${session.title}」(${session.id} · ${participants.join(', ')})`,
    metrics: { sessionId: session.id, participants, debatePreset },
  };
}

export async function executeBuiltInJob(deps: SchedulerJobDeps, job: ScheduledJob): Promise<JobExecResult> {
  switch (job.jobType) {
    case 'ops.backup_verify':
      return runBackupVerify(deps, job);
    case 'ops.db_vacuum':
      return runDbVacuum(deps);
    case 'ops.webhook_replay_failed':
      return runWebhookReplayFailed(deps, job);
    case 'ops.doctor_digest':
      return runDoctorDigest(deps, job);
    case 'session.run':
      return runAutonomousSession(deps, job);
    default:
      return {
        ok: false,
        estimatedUsd: 0,
        summary: `未知任务类型: ${String(job.jobType)}`,
        error: `Unsupported jobType: ${String(job.jobType)}`,
      };
  }
}

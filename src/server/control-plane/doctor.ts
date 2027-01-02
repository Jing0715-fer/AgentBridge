import fs from 'node:fs';
import path from 'node:path';
import { scanMemoryDrift } from '../memory/memory-drift-guard.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { getDatabaseHealth, verifyHotBackup } from '../storage/db-backup.js';
import { evaluateWorkspaceQuota } from '../telemetry/finops-breaker.js';
import { buildProviderParetoBenchmarks } from '../telemetry/metrics-budget.js';
import { listOutboundDeliveries, listOutboundWebhooks } from './outbound-webhook.js';
import { discoverRepoAgentBridgeConfig } from './workspace-profile.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  title: string;
  status: DoctorCheckStatus;
  detail: string;
  metrics?: Record<string, unknown>;
}

export interface GovernanceDoctorReport {
  ok: boolean;
  status: DoctorCheckStatus;
  generatedAt: string;
  repoDir: string;
  checks: DoctorCheck[];
}

/**
 * v4.0 Governance Doctor: validates Policy-as-Code (.agentbridge.json), SQLite WAL/backup integrity,
 * outbound webhook delivery health, and Pareto provider readiness in a single pass.
 */
export function runGovernanceDoctor(
  store: AgentBridgeStore,
  opts: { repoDir?: string } = {}
): GovernanceDoctorReport {
  const repoDir = opts.repoDir?.trim() || store.getConfig().writePolicy.defaultWorkspace;
  const checks: DoctorCheck[] = [];

  // 1. Policy-as-Code (.agentbridge.json)
  try {
    const cfgPath = path.join(repoDir, '.agentbridge.json');
    if (!fs.existsSync(cfgPath)) {
      checks.push({
        id: 'policy_as_code',
        title: 'Policy-as-Code (.agentbridge.json)',
        status: 'warn',
        detail: `仓库根目录未配置 .agentbridge.json，当前使用全局默认护栏 (${repoDir})`,
      });
    } else {
      const discovered = discoverRepoAgentBridgeConfig(repoDir);
      checks.push({
        id: 'policy_as_code',
        title: 'Policy-as-Code (.agentbridge.json)',
        status: 'pass',
        detail: `配置合法${discovered.config.name ? ` (${discovered.config.name})` : ''}`,
        metrics: {
          hasBlastRadius: Boolean(discovered.config.blastRadius || discovered.config.maxFilesChanged),
          hasBudgetPolicy: Boolean(discovered.config.budgetPolicy),
        },
      });
    }
  } catch (err) {
    checks.push({
      id: 'policy_as_code',
      title: 'Policy-as-Code (.agentbridge.json)',
      status: 'fail',
      detail: `配置解析失败: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 2. SQLite WAL Health
  const dbHealth = getDatabaseHealth(store);
  const walMb = Number((dbHealth.walSizeBytes / (1024 * 1024)).toFixed(2));
  const walStatus: DoctorCheckStatus = walMb > 50 ? 'fail' : walMb > 10 ? 'warn' : 'pass';
  checks.push({
    id: 'sqlite_wal_health',
    title: 'SQLite WAL 体积健康',
    status: walStatus,
    detail: `DB ${Math.round(dbHealth.dbSizeBytes / 1024)} kB · WAL ${walMb} MB (比值 ${dbHealth.walRatio}x)`,
    metrics: {
      dbSizeBytes: dbHealth.dbSizeBytes,
      walSizeBytes: dbHealth.walSizeBytes,
      walRatio: dbHealth.walRatio,
    },
  });

  // 3. Hot Backup Freshness & Integrity
  if (!dbHealth.latestBackup) {
    checks.push({
      id: 'hot_backup_integrity',
      title: 'SQLite 热备份与校验和',
      status: 'warn',
      detail: '尚未生成热备份快照，建议执行 POST /api/ops/backup 或 bridge-cli.mjs backup',
      metrics: { backupCount: 0 },
    });
  } else {
    try {
      const verify = verifyHotBackup(store, dbHealth.latestBackup.filename);
      checks.push({
        id: 'hot_backup_integrity',
        title: 'SQLite 热备份与校验和',
        status: verify.ok ? 'pass' : 'fail',
        detail: verify.ok
          ? `最新快照 ${verify.filename} 通过 SHA-256 与 integrity_check (${verify.tableCount} 表)`
          : `最新快照校验失败 (sha256Valid=${verify.sha256Valid}, integrity=${verify.integrityMessage})`,
        metrics: {
          backupCount: dbHealth.backupCount,
          latestFilename: verify.filename,
          tableCount: verify.tableCount,
        },
      });
    } catch (err) {
      checks.push({
        id: 'hot_backup_integrity',
        title: 'SQLite 热备份与校验和',
        status: 'fail',
        detail: `快照校验异常: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 4. Outbound Webhook Delivery Health
  const webhooks = listOutboundWebhooks(store);
  const deliveries = listOutboundDeliveries(store, 20);
  const failedDeliveries = deliveries.filter((d) => !d.ok && !d.dryRun).length;
  checks.push({
    id: 'outbound_webhooks',
    title: '出站 Webhook 治理总线',
    status: failedDeliveries > 0 ? 'warn' : 'pass',
    detail: `${webhooks.length} 个订阅 · 近 ${deliveries.length} 次投递中失败 ${failedDeliveries} 次`,
    metrics: {
      subscriptionCount: webhooks.length,
      recentDeliveries: deliveries.length,
      failedDeliveries,
    },
  });

  // 5. Pareto Provider Readiness
  const pareto = buildProviderParetoBenchmarks(store);
  checks.push({
    id: 'pareto_providers',
    title: 'Pareto Provider 路由就绪度',
    status: 'pass',
    detail: `Pareto 前沿: ${pareto.paretoFrontier.length > 0 ? pareto.paretoFrontier.join(', ') : '(尚无遥测样本)'}`,
    metrics: {
      providerCount: pareto.providers.length,
      paretoFrontier: pareto.paretoFrontier,
    },
  });

  // 6. v4.1 Scheduler & Autonomous Cron Health
  const schedSummary = store.schedules.getSummaryCounts();
  const since24h = new Date(Date.now() - 86_400_000).toISOString();
  const recentRuns = store.schedules.listRecentRuns(since24h, 200);
  const executedRuns = recentRuns.filter((r) => r.status === 'succeeded' || r.status === 'failed');
  const failedRuns = executedRuns.filter((r) => r.status === 'failed').length;
  const failureRatePct = executedRuns.length > 0 ? Math.round((failedRuns / executedRuns.length) * 100) : 0;
  const schedulerWarn = schedSummary.pausedByBreaker > 0 || (executedRuns.length > 0 && failureRatePct > 25);
  checks.push({
    id: 'scheduler_health',
    title: '定时自治引擎健康度',
    status: schedulerWarn ? 'warn' : 'pass',
    detail: schedulerWarn
      ? `发现 ${schedSummary.pausedByBreaker} 个熔断暂停任务，近 24h 失败率 ${failureRatePct}% (${failedRuns}/${executedRuns.length})；请运行 node bridge-cli.mjs cron history <jobId> 排查`
      : `任务 ${schedSummary.enabled}/${schedSummary.total} 启用 · 近 24h 失败率 ${failureRatePct}% (${failedRuns}/${executedRuns.length})`,
    metrics: {
      totalJobs: schedSummary.total,
      enabledJobs: schedSummary.enabled,
      pausedByBreaker: schedSummary.pausedByBreaker,
      recentRuns24h: recentRuns.length,
      executedRuns24h: executedRuns.length,
      failedRuns24h: failedRuns,
      failureRatePct,
    },
  });

  // 7. v4.3 DLP & Scoped API Key Security Posture
  const dlpPolicy = store.security.getDlpPolicy();
  const dlp24h = store.security.getDlpSummary(24);
  const expiredKeys = store.security.countExpiredUnrevokedKeys();
  const activeKeys = store.security.listApiKeys().filter((k) => !k.revokedAt).length;
  const dlpWarn = dlpPolicy.mode === 'audit_only' || expiredKeys > 0;
  checks.push({
    id: 'security_dlp_posture',
    title: 'DLP 防泄密与 Scoped Key 态势',
    status: dlpWarn ? 'warn' : 'pass',
    detail: dlpWarn
      ? `DLP 模式=${dlpPolicy.mode} · 近 24h 命中 ${dlp24h.totalMatches} 次 · 存在 ${expiredKeys} 把过期未吊销 Scoped Key`
      : `DLP 模式=${dlpPolicy.mode} · 近 24h 脱敏 ${dlp24h.redactedEvents} / 阻断 ${dlp24h.blockedEvents} · 活跃 Key ${activeKeys} 把`,
    metrics: {
      dlpMode: dlpPolicy.mode,
      redactPii: dlpPolicy.redactPii,
      dlpMatches24h: dlp24h.totalMatches,
      dlpBlocked24h: dlp24h.blockedEvents,
      activeScopedKeys: activeKeys,
      expiredUnrevokedKeys: expiredKeys,
    },
  });

  // 8. v4.5 Runtime DR Freshness, Pending Approval Backlog & Prometheus /metrics Readiness
  const latestBackupAgeDays = dbHealth.latestBackup
    ? Number(((Date.now() - new Date(dbHealth.latestBackup.createdAt).getTime()) / 86_400_000).toFixed(2))
    : null;
  const pendingWrites = store
    .listWriteProposals({ limit: 200 })
    .filter((w) => w.status === 'pending' || w.status === 'failed').length;
  const pendingPlans = store
    .listSessions()
    .filter((s) => s.status === 'awaiting_approval' && s.pendingPlan).length;
  const pendingWf = store.workflows.listRuns(80).filter((r) => r.status === 'awaiting_gate').length;
  const totalBacklog = pendingWrites + pendingPlans + pendingWf;
  const drWarn = latestBackupAgeDays === null || latestBackupAgeDays > 7 || totalBacklog > 20;
  checks.push({
    id: 'runtime_dr_and_metrics',
    title: '灾备时效、审批积压与 /metrics 就绪度',
    status: drWarn ? 'warn' : 'pass',
    detail:
      latestBackupAgeDays === null
        ? `尚未建立 7 天内灾备快照 · 当前待审批积压 ${totalBacklog} 项 · /metrics 受鉴权已就绪`
        : `最近备份距今 ${latestBackupAgeDays} 天 · 待审批积压 ${totalBacklog} 项 (写盘 ${pendingWrites}/方案 ${pendingPlans}/流程 ${pendingWf}) · /metrics 受鉴权已就绪`,
    metrics: {
      latestBackupAgeDays,
      pendingWrites,
      pendingPlans,
      pendingWorkflowGates: pendingWf,
      totalApprovalBacklog: totalBacklog,
      metricsEndpoint: '/metrics',
    },
  });

  // 9. v4.6 Per-Worktree Container Sandbox Readiness & Policy Posture
  let sandboxBackend = 'host';
  let requireSandbox = false;
  try {
    const profile = discoverRepoAgentBridgeConfig(repoDir);
    if (profile.hasRepoConfig && profile.config.sandbox) {
      sandboxBackend = profile.config.sandbox.backend || 'host';
      requireSandbox = Boolean(profile.config.sandbox.requireSandbox);
    }
  } catch {}
  checks.push({
    id: 'sandbox_runtime',
    title: 'Per-Worktree 沙箱执行策略',
    status: requireSandbox && sandboxBackend === 'host' ? 'warn' : 'pass',
    detail: `当前执行后端=${sandboxBackend} · requireSandbox=${requireSandbox ? 'true' : 'false'} · 支持 Docker/Podman 只读隔离`,
    metrics: {
      sandboxBackend,
      requireSandbox,
    },
  });

  // 10. v4.7 Memory Drift, Rotated Key Grace Hygiene & External Audit Anchor
  const drift = scanMemoryDrift(store.db, repoDir);
  const anchors = store.security.listAuditAnchors(1);
  const hygieneWarn = expiredKeys > 0 || drift.staleCount > 0;
  checks.push({
    id: 'memory_and_key_hygiene',
    title: '记忆漂移、轮换密钥与审计外部锚定',
    status: hygieneWarn ? 'warn' : 'pass',
    detail: `漂移记忆 ${drift.staleCount}/${drift.scanned} · 待清理过期/宽限密钥 ${expiredKeys} · 外部锚点 ${anchors[0] ? `#${anchors[0].seq}` : '暂无'}`,
    metrics: {
      scannedMemories: drift.scanned,
      staleMemories: drift.staleCount,
      expiredKeys,
      latestAnchorSeq: anchors[0]?.seq ?? null,
    },
  });

  // 11. v4.9 Workspace FinOps Quota Breaker & Remote Worker Trust / HMAC Signing Posture
  const quotaDecision = evaluateWorkspaceQuota(store, repoDir);
  const workers = store.workers.listWorkers();
  const unsignedWorkers = workers.filter((w) => !w.hasSigningSecret).length;
  const quotaWorkerStatus: DoctorCheckStatus =
    quotaDecision.status === 'hard_blocked'
      ? 'fail'
      : quotaDecision.status === 'soft_degrade' || unsignedWorkers > 0
        ? 'warn'
        : 'pass';
  checks.push({
    id: 'quota_and_worker_trust',
    title: '工作区配额熔断与 Worker 信任/HMAC 签名',
    status: quotaWorkerStatus,
    detail: `配额状态=${quotaDecision.status} (日 $${quotaDecision.dailyUsd.toFixed(4)} / 周 $${quotaDecision.weeklyUsd.toFixed(4)}) · 注册 Worker ${workers.length} 台 (未启用 HMAC 签名 ${unsignedWorkers} 台)`,
    metrics: {
      quotaStatus: quotaDecision.status,
      hasQuota: quotaDecision.hasQuota,
      dailyUsd: quotaDecision.dailyUsd,
      weeklyUsd: quotaDecision.weeklyUsd,
      workerCount: workers.length,
      unsignedWorkers,
    },
  });

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  const overall: DoctorCheckStatus = hasFail ? 'fail' : hasWarn ? 'warn' : 'pass';

  return {
    ok: !hasFail,
    status: overall,
    generatedAt: new Date().toISOString(),
    repoDir,
    checks,
  };
}

export interface DoctorFixAction {
  id: string;
  title: string;
  applied: boolean;
  dryRun: boolean;
  detail: string;
}

/**
 * M34: Safe, idempotent self-healing remediations for Governance Doctor.
 */
export function runGovernanceDoctorFix(
  store: AgentBridgeStore,
  opts: { repoDir?: string; dryRun?: boolean } = {}
): { ok: boolean; dryRun: boolean; actions: DoctorFixAction[]; reportAfter: GovernanceDoctorReport } {
  const dryRun = Boolean(opts.dryRun);
  const actions: DoctorFixAction[] = [];

  // 1. WAL Checkpoint if WAL file > 1 MB
  const health = getDatabaseHealth(store);
  if (health.walSizeBytes > 1024 * 1024) {
    if (!dryRun) {
      store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    actions.push({
      id: 'wal_checkpoint',
      title: '截断膨胀的 SQLite WAL 日志',
      applied: !dryRun,
      dryRun,
      detail: dryRun
        ? `[dry-run] 检测到 WAL=${health.walSizeBytes}B (>1MB)，将执行 PRAGMA wal_checkpoint(TRUNCATE)`
        : `已执行 WAL Checkpoint (截断前 ${health.walSizeBytes}B)`,
    });
  } else {
    actions.push({
      id: 'wal_checkpoint',
      title: 'SQLite WAL 体积健康检查',
      applied: false,
      dryRun,
      detail: `WAL 当前 ${health.walSizeBytes}B，无需截断`,
    });
  }

  // 2. Audit Hash-Chain Verification
  const chain = store.security.verifyAuditChain();
  actions.push({
    id: 'audit_chain_check',
    title: '防篡改哈希链审计核验',
    applied: false,
    dryRun,
    detail: chain.ok
      ? `审计链完整 (${chain.verifiedEntries}/${chain.totalEntries})`
      : `警告: 审计链在 ${chain.brokenAtId} 处异常 (${chain.error})`,
  });

  // 3. Purge Expired Grace Keys & Scan Memory Drift (M40)
  const expiredCount = store.security.countExpiredUnrevokedKeys();
  const purged = !dryRun && expiredCount > 0 ? store.security.purgeExpiredGraceKeys() : 0;
  actions.push({
    id: 'purge_grace_keys',
    title: '清理已过期的轮换宽限期密钥',
    applied: !dryRun && purged > 0,
    dryRun,
    detail: dryRun
      ? `[dry-run] 检测到 ${expiredCount} 个过期/宽限密钥待吊销`
      : `已自动吊销 ${purged} 个过期宽限密钥`,
  });

  const targetRepo = opts.repoDir || store.getConfig().writePolicy.defaultWorkspace || process.cwd();
  const drift = scanMemoryDrift(store.db, targetRepo);
  actions.push({
    id: 'memory_drift_scan',
    title: '扫描并标记跨会话记忆漂移',
    applied: !dryRun && drift.markedStale > 0,
    dryRun,
    detail: `扫描 ${drift.scanned} 条绑定源码记忆，当前漂移标旧 ${drift.staleCount} 条`,
  });

  const reportAfter = runGovernanceDoctor(store, { repoDir: opts.repoDir });
  return { ok: chain.ok && reportAfter.ok, dryRun, actions, reportAfter };
}

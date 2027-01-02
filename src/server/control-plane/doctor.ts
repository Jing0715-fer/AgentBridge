import fs from 'node:fs';
import path from 'node:path';
import type { AgentBridgeStore } from '../storage/db.js';
import { getDatabaseHealth, verifyHotBackup } from '../storage/db-backup.js';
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

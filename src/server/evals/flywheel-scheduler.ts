import type { AppContext } from '../app-context.js';
import type { OvernightFlywheelRun } from '../storage/db-flywheel.js';
import { evaluateWorkspaceQuota } from '../telemetry/finops-breaker.js';
import {
  crystallizeLessonToMemory,
  promoteFailureToEvalCase,
  runFlywheelCandidateSweep,
} from './flywheel-service.js';

export interface OvernightFlywheelOptions {
  lookbackHours?: number;
  maxCases?: number;
  maxBudgetUsd?: number;
  candidateArms?: string[];
  workspaceDir?: string;
}

/**
 * M47: Overnight Autonomous Flywheel Sweep.
 * Scans recent failed Turn Replay snapshots (verify_ok = 0), promotes unpromoted cases,
 * sweeps candidate arms under a strict USD budget & workspace quota guard, updates Bandit,
 * and auto-crystallizes pitfall memories into the Ledger with a morning Markdown digest.
 */
export function runOvernightFlywheelSweep(
  ctx: AppContext,
  opts: OvernightFlywheelOptions = {}
): OvernightFlywheelRun {
  const lookbackHours = Math.min(168, Math.max(1, Math.round(Number(opts.lookbackHours ?? 24))));
  const maxCases = Math.min(50, Math.max(1, Math.round(Number(opts.maxCases ?? 10))));
  const maxBudgetUsd = Math.max(0.01, Number(opts.maxBudgetUsd ?? 1.0));
  const candidateArms =
    opts.candidateArms && opts.candidateArms.length > 0 ? opts.candidateArms : ['codex', 'gemini', 'claude'];
  const workspaceDir = opts.workspaceDir || ctx.store.getConfig().writePolicy.defaultWorkspace || '*';
  const cutoff = new Date(Date.now() - lookbackHours * 3_600_000).toISOString();

  const failedRows = ctx.store.db
    .prepare(
      `SELECT id, session_id, agent_id, model_id, estimated_usd, created_at
       FROM turn_replay_snapshots
       WHERE verify_ok = 0 AND created_at >= ?
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(cutoff, maxCases * 2) as Array<{
    id: string;
    session_id: string;
    agent_id: string;
    model_id: string;
    estimated_usd: number;
    created_at: string;
  }>;

  let promotedCount = 0;
  let sweptCount = 0;
  let crystallizedCount = 0;
  let estimatedUsd = 0;
  let stoppedByQuota = false;
  const highlights: string[] = [];

  for (const row of failedRows) {
    if (sweptCount >= maxCases) break;

    const wsQuota = evaluateWorkspaceQuota(ctx.store, workspaceDir);
    if (wsQuota.status === 'hard_blocked' || estimatedUsd >= maxBudgetUsd) {
      stoppedByQuota = true;
      break;
    }

    const promoted = promoteFailureToEvalCase(ctx.store, {
      snapshotId: row.id,
      failureKind: 'verify_fail',
      candidateArms,
      notes: `Overnight auto-promoted (${lookbackHours}h window)`,
    });
    if (promoted.created) promotedCount += 1;

    let fw = promoted.record;
    if (!fw.banditUpdated) {
      fw = runFlywheelCandidateSweep(ctx, fw.id, { candidateArms, taskClass: 'code_fix' });
      sweptCount += 1;
      const sweepCost = fw.armOutcomes.reduce((acc, o) => acc + Number(o.estimatedUsd || 0), 0);
      estimatedUsd = Number((estimatedUsd + sweepCost).toFixed(4));
    }

    if (!fw.memoryEntryId && fw.winningArmId) {
      crystallizeLessonToMemory(ctx.store, fw.id, {
        repoDir: workspaceDir === '*' ? undefined : workspaceDir,
        title: `Overnight Pitfall: ${row.agent_id}/${row.model_id} (${row.id})`,
        summary: `夜间飞轮自动回放寻优：胜出候选 ${fw.winningArmId}，已回灌 Bandit 路由权重。`,
      });
      crystallizedCount += 1;
    }

    highlights.push(
      `- \`${row.id}\` (${row.agent_id}/${row.model_id}) -> 胜出 \`${fw.winningArmId || 'none'}\` · 状态 \`${fw.status}\``
    );
  }

  const digestLines = [
    `### 夜间自治飞轮巡检简报 (近 ${lookbackHours}h)`,
    `- 扫描失败快照: **${failedRows.length}** · 新提升用例: **${promotedCount}** · 完成回放寻优: **${sweptCount}** · 沉淀避坑记忆: **${crystallizedCount}**`,
    `- 估算消耗: **$${estimatedUsd.toFixed(4)}** / 上限 **$${maxBudgetUsd.toFixed(2)}**${stoppedByQuota ? '（触发配额/预算护栏提前止损）' : ''}`,
    ...(highlights.length > 0 ? ['', ...highlights.slice(0, 8)] : ['', '- 本次窗口内无新增待处理失败快照。']),
  ];

  const report = ctx.store.flywheel.recordOvernightRun({
    lookbackHours,
    maxCases,
    maxBudgetUsd,
    scannedFailures: failedRows.length,
    promotedCount,
    sweptCount,
    crystallizedCount,
    estimatedUsd,
    stoppedByQuota,
    digestMarkdown: digestLines.join('\n'),
  });

  ctx.sse.broadcast('flywheel_overnight_completed', report);
  return report;
}

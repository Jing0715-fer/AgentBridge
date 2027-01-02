#!/usr/bin/env node
/**
 * AgentBridge v4.0 CI Regression Budget & Baseline Diff Gate
 * Fails CI if:
 *  1. Main frontend entry JS bundle exceeds 450 kB or grows > +20 kB vs scripts/bench-baseline.json
 *  2. dogfood-bench Silent Contract token saving drops below 50% (or > 3% vs baseline) or risk matrix < 4/4
 *  3. bench-history Pareto frontier fails to identify gemini, includes dominated legacy-slow,
 *     or exceeds USD / p95 latency drift budgets
 *  4. Modularized governance/storage/UI source modules exceed their size budget
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_ENTRY_BUNDLE_KB = 380;
const MAX_BUNDLE_DELTA_KB = 20;
const MIN_SILENT_SAVING_PCT = 50;
const MAX_SAVING_DROP_PCT = 3;
const MAX_BENCH_USD = 0.5;
const MAX_BENCH_P95_MS = 10_000;

const baselinePath = path.resolve('scripts', 'bench-baseline.json');
const baseline = fs.existsSync(baselinePath) ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : null;

const assetsDir = path.resolve('dist', 'public', 'assets');
if (!fs.existsSync(assetsDir)) {
  console.error('dist/public/assets missing 鈥?run npm run build first');
  process.exit(1);
}

const entryFiles = fs.readdirSync(assetsDir).filter((f) => /^index-.*\.js$/.test(f));
if (entryFiles.length === 0) {
  console.error('No index-*.js entry bundle found in dist/public/assets');
  process.exit(1);
}
const entryStat = fs.statSync(path.join(assetsDir, entryFiles[0]));
const entryKb = Number((entryStat.size / 1024).toFixed(2));
if (entryKb > MAX_ENTRY_BUNDLE_KB) {
  console.error(`Bundle regression: ${entryFiles[0]} is ${entryKb} kB (max ${MAX_ENTRY_BUNDLE_KB} kB)`);
  process.exit(1);
}
const entryBundleDeltaKb = baseline ? Number((entryKb - baseline.entryBundleKb).toFixed(2)) : 0;
if (baseline && entryBundleDeltaKb > MAX_BUNDLE_DELTA_KB) {
  console.error(`Bundle drift regression: +${entryBundleDeltaKb} kB vs baseline (max +${MAX_BUNDLE_DELTA_KB} kB)`);
  process.exit(1);
}

const dogfoodOut = execFileSync(process.execPath, ['scripts/dogfood-bench.mjs'], { encoding: 'utf8' });
const dogfood = JSON.parse(dogfoodOut);
if (dogfood.silentContractTokenSavingPct < MIN_SILENT_SAVING_PCT) {
  console.error(
    `Silent Contract saving regression: ${dogfood.silentContractTokenSavingPct}% < ${MIN_SILENT_SAVING_PCT}%`
  );
  process.exit(1);
}
if (baseline && baseline.silentContractTokenSavingPct - dogfood.silentContractTokenSavingPct > MAX_SAVING_DROP_PCT) {
  console.error(
    `Silent Contract drift regression: ${dogfood.silentContractTokenSavingPct}% vs baseline ${baseline.silentContractTokenSavingPct}%`
  );
  process.exit(1);
}
if (dogfood.riskMatrixAccuracy !== '4/4') {
  console.error(`Risk matrix accuracy regression: ${dogfood.riskMatrixAccuracy} !== 4/4`);
  process.exit(1);
}

const paretoOut = execFileSync(process.execPath, ['scripts/bench-history.mjs'], { encoding: 'utf8' });
const pareto = JSON.parse(paretoOut);
if (!Array.isArray(pareto.paretoFrontier) || !pareto.paretoFrontier.includes('gemini')) {
  console.error(`Pareto frontier regression: expected gemini in ${JSON.stringify(pareto.paretoFrontier)}`);
  process.exit(1);
}
if (pareto.paretoFrontier.includes('legacy-slow')) {
  console.error(`Pareto frontier regression: dominated legacy-slow should not be Pareto-optimal`);
  process.exit(1);
}
if (typeof pareto.summary?.totalEstimatedUsd === 'number' && pareto.summary.totalEstimatedUsd > MAX_BENCH_USD) {
  console.error(`USD drift regression: $${pareto.summary.totalEstimatedUsd} > $${MAX_BENCH_USD}`);
  process.exit(1);
}
if (typeof pareto.summary?.p95LatencyMs === 'number' && pareto.summary.p95LatencyMs > MAX_BENCH_P95_MS) {
  console.error(`Latency drift regression: p95=${pareto.summary.p95LatencyMs}ms > ${MAX_BENCH_P95_MS}ms`);
  process.exit(1);
}

// v4.0 Modular Source Budget Gate
const MODULE_SIZE_LIMITS_KB = {
  'src/server/storage/db.ts': 27,
  'src/server/storage/db-control-plane.ts': 25,
  'src/server/storage/db-telemetry.ts': 25,
  'src/server/storage/db-governance.ts': 25,
  'src/server/storage/db-backup.ts': 15,
  'src/server/storage/db-schedules.ts': 20,
  'src/server/routes/sessions.ts': 18,
  'src/server/routes/sessions-worktree.ts': 10,
  'src/server/routes/sessions-audit.ts': 25,
  'src/server/routes/sessions-visual-pr.ts': 16,
  'src/server/routes/ops.ts': 16,
  'src/server/routes/ops-config-agents.ts': 16,
  'src/server/routes/ops-benchmarks.ts': 16,
  'src/server/routes/ops-knowledge.ts': 16,
  'src/server/routes/schedules.ts': 14,
  'src/server/control-plane/outbound-webhook.ts': 25,
  'src/server/control-plane/doctor.ts': 16,
  'src/server/control-plane/cron-parser.ts': 8,
  'src/server/control-plane/scheduler-engine.ts': 22,
  'src/server/control-plane/scheduler-jobs.ts': 14,
  'src/server/orchestrator/delivery-attestation.ts': 25,
  'src/web/views/MonitorView.tsx': 18,
  'src/web/components/monitor/MonitorTelemetryTables.tsx': 15,
  'src/web/components/FinOpsPanel.tsx': 15,
  'src/web/components/OpsGovernancePanel.tsx': 18,
  'src/web/components/SchedulesPanel.tsx': 15,
  'src/web/components/InspectorPanel.tsx': 35,
  'src/web/components/CheckpointDrawer.tsx': 15,
  // v4.2 Modular Hygiene & Agent Productivity Budgets (M11-M15)
  'src/server/orchestrator/turn-runner.ts': 22,
  'src/server/orchestrator/turn-failure-handler.ts': 8,
  'src/server/orchestrator/plan-dag-controller.ts': 14,
  'src/server/orchestrator/turn-verify-executor.ts': 16,
  'src/web/components/SettingsModal.tsx': 12,
  'src/web/components/settings/SettingsModelPoolTab.tsx': 16,
  'src/server/storage/db-model-pool.ts': 14,
  'src/server/providers/pool-router.ts': 18,
  'src/server/routes/model-pool.ts': 14,
  'src/server/storage/db-attachments.ts': 10,
  'src/server/routes/attachments.ts': 11,
  'src/server/providers/vision-relay.ts': 12,
  'src/server/workflows/skill-loader.ts': 14,
  'src/server/storage/db-workflows.ts': 12,
  'src/server/workflows/workflow-engine.ts': 18,
  'src/server/routes/skills-workflows.ts': 14,
  'src/web/components/SkillsWorkflowsPanel.tsx': 15,
  'src/server/storage/db-evals.ts': 12,
  'src/server/evals/judge.ts': 12,
  'src/server/evals/eval-engine.ts': 16,
  'src/server/routes/evals.ts': 12,
  'src/web/components/EvalLabPanel.tsx': 17,
  // v4.3 HITL 2.0, DLP Security, Scoped Keys & MCP Parity Budgets (M16-M20)
  'src/mcp/mcp-tools-v42.ts': 16,
  'src/server/orchestrator/steering-controller.ts': 10,
  'src/web/components/inspector/TaskDagGraph.tsx': 10,
  'src/server/security/dlp-redactor.ts': 12,
  'src/server/storage/db-security-audit.ts': 15,
  'src/server/routes/security.ts': 12,
  'src/web/components/settings/SettingsSecurityTab.tsx': 14,
  'src/server/workflows/skill-distiller.ts': 12,
  // v4.4 Architecture Hygiene, Pool Tools/Protocols, Mobile/ChatOps, Context X-Ray & OTLP (M21-M25)
  'src/mcp/mcp-server.ts': 14,
  'src/mcp/mcp-tools-core.ts': 18,
  'src/web/components/chat/MessageTimeline.tsx': 12,
  'src/web/components/chat/MessageCard.tsx': 14,
  'src/web/components/chat/SkillDistillModal.tsx': 8,
  'src/web/views/MobileConsoleView.tsx': 14,
  'src/web/components/mobile/MobileApprovalsTab.tsx': 14,
  'src/web/components/mobile/MobileDeliveriesTab.tsx': 10,
  'src/web/components/mobile/MobileControlSheet.tsx': 12,
  'src/server/providers/builtin-workspace-tools.ts': 15,
  'src/server/providers/protocol-adapters.ts': 18,
  'src/server/control-plane/chatops-approvals.ts': 18,
  'src/server/routes/approvals.ts': 14,
  'src/server/context/context-engine.ts': 16,
  'src/server/context/context-brief.ts': 14,
  'src/server/context/context-compactor.ts': 12,
  'src/web/components/inspector/ContextXRayCard.tsx': 10,
  'src/server/telemetry/otlp-exporter.ts': 14,
  'src/web/components/ObservabilityWaterfallPanel.tsx': 14,
  'src/server/workflows/project-bundle.ts': 14,
  // v4.5 M26-M30 Tightened Hotspots & New Autopilot / Sub-Session / Ops / Knowledge Budgets
  'src/server/git/worktree-manager.ts': 18,
  'src/server/git/worktree-diff.ts': 12,
  'src/web/views/WatchdogView.tsx': 14,
  'src/web/components/ControlPlanePanel.tsx': 16,
  'src/web/components/chat/DeliveryModal.tsx': 14,
  'src/web/components/chat/WorktreeMergeTab.tsx': 14,
  'src/web/views/WritesView.tsx': 14,
  'src/web/components/DesktopApprovalsTabs.tsx': 14,
  'src/web/utils/desktop-notify.ts': 5,
  'src/server/git/issue-autopilot.ts': 16,
  'src/server/routes/autopilot.ts': 10,
  'src/server/orchestrator/subsession-manager.ts': 14,
  'src/server/telemetry/prometheus-metrics.ts': 10,
  'src/web/views/HistoryView.tsx': 12,
  'src/web/components/KnowledgeGovernanceTab.tsx': 14,
  // v4.6 M31-M35 Onboarding, Sandbox, Canary, PR Copilot, OpenAPI, RBAC & Audit Chain
  'src/server/providers/demo-sandbox-provider.ts': 10,
  'src/web/components/OnboardingWizard.tsx': 10,
  'src/server/orchestrator/sandbox-runner.ts': 16,
  'src/server/storage/db-canary.ts': 14,
  'src/server/evals/canary-optimizer.ts': 16,
  'src/server/routes/canary.ts': 12,
  'src/web/components/CanaryExperimentsTab.tsx': 12,
  'src/server/control-plane/pr-comment-copilot.ts': 14,
  'src/server/routes/openapi.ts': 12,
  'src/web/utils/ide-links.ts': 5,
  'src/server/security/rbac.ts': 14,
  'src/server/storage/db-audit-chain.ts': 12,
  // v4.7 M36-M40 Deterministic Replay, Remote Workers, Bandit Router & Anti-Rot Governance
  'src/server/storage/db-replay.ts': 10,
  'src/server/orchestrator/replay-engine.ts': 12,
  'src/server/routes/replay.ts': 8,
  'src/web/components/ReplayDiffDrawer.tsx': 10,
  'src/server/storage/db-workers.ts': 20,
  'src/server/routes/workers.ts': 12,
  'src/server/storage/db-bandit.ts': 10,
  'src/server/providers/bandit-router.ts': 12,
  'src/server/routes/bandit.ts': 8,
  'src/web/components/BanditStatsCard.tsx': 8,
  'src/server/git/merge-train.ts': 10,
  'src/server/memory/memory-drift-guard.ts': 8,
  'src/shared/schemas.ts': 4,
  'src/shared/schemas-core.ts': 12,
  'src/shared/schemas-session.ts': 16,
  'src/shared/schemas-governance.ts': 14,
  'src/server/storage/db-bootstrap.ts': 14,
  'src/server/routes/sessions-lifecycle.ts': 16,
  'src/web/components/SessionModal.tsx': 23,
  'src/web/components/session/SessionModalAdvancedSection.tsx': 10,
  'src/server/storage/db-flywheel.ts': 10,
  'src/server/evals/flywheel-service.ts': 10,
  'src/server/evals/flywheel-scheduler.ts': 8,
  'src/server/routes/flywheel.ts': 8,
  'src/web/components/FlywheelCard.tsx': 8,
  // v4.9 M46-M50 Zero-Debt, Workspace Quota Breaker, Overnight Flywheel & Repo Benchmark Budgets
  'src/server/storage/db-workspace-quotas.ts': 8,
  'src/server/telemetry/finops-breaker.ts': 8,
  'src/server/routes/finops-quotas.ts': 6,
  'src/server/storage/db-benchmarks.ts': 6,
  'src/server/evals/repo-benchmark.ts': 10,
  'src/web/components/RepoLeaderboardCard.tsx': 8,
};
const moduleSizesKb = {};
for (const [relPath, maxKb] of Object.entries(MODULE_SIZE_LIMITS_KB)) {
  const full = path.resolve(relPath);
  if (!fs.existsSync(full)) {
    console.error(`Missing modular source file: ${relPath}`);
    process.exit(1);
  }
  const kb = Number((fs.statSync(full).size / 1024).toFixed(2));
  moduleSizesKb[relPath] = kb;
  if (kb > maxKb) {
    console.error(`Source bloat regression: ${relPath} is ${kb} kB (max ${maxKb} kB)`);
    process.exit(1);
  }
}

console.log(
  JSON.stringify(
    {
      ok: true,
      entryBundle: entryFiles[0],
      entryBundleKb: entryKb,
      entryBundleDeltaKb,
      maxEntryBundleKb: MAX_ENTRY_BUNDLE_KB,
      silentContractTokenSavingPct: dogfood.silentContractTokenSavingPct,
      riskMatrixAccuracy: dogfood.riskMatrixAccuracy,
      paretoFrontier: pareto.paretoFrontier,
      totalEstimatedUsd: pareto.summary?.totalEstimatedUsd ?? null,
      p95LatencyMs: pareto.summary?.p95LatencyMs ?? null,
      moduleSizesKb,
    },
    null,
    2
  )
);

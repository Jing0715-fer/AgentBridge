import type { WorktreeManager } from '../git/worktree-manager.js';
import type { ActiveTurnRegistry } from '../runners/process-runner.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { getDatabaseHealth } from '../storage/db-backup.js';
import { buildCostAttribution, buildProviderParetoBenchmarks } from './metrics-budget.js';

function escLabel(value: string): string {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, '\\n');
}

function metricLine(name: string, value: number, labels?: Record<string, string>): string {
  const num = Number.isFinite(value) ? value : 0;
  if (!labels || Object.keys(labels).length === 0) {
    return `${name} ${num}`;
  }
  const pairs = Object.entries(labels)
    .map(([k, v]) => `${k}="${escLabel(v)}"`)
    .join(',');
  return `${name}{${pairs}} ${num}`;
}

/**
 * Zero-dependency Prometheus / OpenMetrics exposition text renderer (`text/plain; version=0.0.4`).
 * Must always be served behind `auth.apiAuthMiddleware()` to prevent unauthorized LAN scraping.
 */
export function renderPrometheusMetrics(opts: {
  store: AgentBridgeStore;
  activeTurns: ActiveTurnRegistry;
  worktrees?: WorktreeManager;
}): string {
  const { store, activeTurns } = opts;
  const lines: string[] = [];

  // 1. Process uptime
  lines.push('# HELP agentbridge_uptime_seconds Process uptime in seconds.');
  lines.push('# TYPE agentbridge_uptime_seconds gauge');
  lines.push(metricLine('agentbridge_uptime_seconds', Math.floor(process.uptime())));

  // 2. Sessions by status
  const sessions = store.listSessions();
  const statusCounts = new Map<string, number>();
  let planGateCount = 0;
  let activeWorktreeCount = 0;
  for (const s of sessions) {
    statusCounts.set(s.status, (statusCounts.get(s.status) || 0) + 1);
    if (s.status === 'awaiting_approval' && s.pendingPlan) planGateCount += 1;
    if (s.worktree?.status === 'active') activeWorktreeCount += 1;
  }
  lines.push('# HELP agentbridge_sessions_total Total sessions grouped by lifecycle status.');
  lines.push('# TYPE agentbridge_sessions_total gauge');
  if (statusCounts.size === 0) {
    lines.push(metricLine('agentbridge_sessions_total', 0, { status: 'idle' }));
  } else {
    for (const [status, count] of statusCounts.entries()) {
      lines.push(metricLine('agentbridge_sessions_total', count, { status }));
    }
  }

  // 3. Active in-flight turns
  lines.push('# HELP agentbridge_active_turns Currently running agent turns.');
  lines.push('# TYPE agentbridge_active_turns gauge');
  lines.push(metricLine('agentbridge_active_turns', activeTurns.list().length));

  // 4. Pending approval gates across all 4 governance queues
  const pendingWrites = store
    .listWriteProposals({ limit: 200 })
    .filter((w) => w.status === 'pending' || w.status === 'failed').length;
  const pendingWorkflowGates = store.workflows
    .listRuns(80)
    .filter((r) => r.status === 'awaiting_gate').length;
  lines.push('# HELP agentbridge_pending_approvals Pending human approval items by queue kind.');
  lines.push('# TYPE agentbridge_pending_approvals gauge');
  lines.push(metricLine('agentbridge_pending_approvals', pendingWrites, { kind: 'writes' }));
  lines.push(metricLine('agentbridge_pending_approvals', planGateCount, { kind: 'plan_gates' }));
  lines.push(metricLine('agentbridge_pending_approvals', pendingWorkflowGates, { kind: 'workflow_gates' }));
  lines.push(metricLine('agentbridge_pending_approvals', activeWorktreeCount, { kind: 'deliveries' }));

  // 5. Provider turns & average latency
  const pareto = buildProviderParetoBenchmarks(store);
  lines.push('# HELP agentbridge_turns_total Recorded agent turns grouped by provider.');
  lines.push('# TYPE agentbridge_turns_total counter');
  lines.push('# HELP agentbridge_turn_duration_ms_avg Average turn duration in milliseconds by provider.');
  lines.push('# TYPE agentbridge_turn_duration_ms_avg gauge');
  if (pareto.providers.length === 0) {
    lines.push(metricLine('agentbridge_turns_total', 0, { provider: 'none' }));
    lines.push(metricLine('agentbridge_turn_duration_ms_avg', 0, { provider: 'none' }));
  } else {
    for (const p of pareto.providers) {
      lines.push(metricLine('agentbridge_turns_total', p.turns, { provider: p.providerId }));
      lines.push(metricLine('agentbridge_turn_duration_ms_avg', Math.round(p.p50LatencyMs), { provider: p.providerId }));
    }
  }

  // 6. FinOps total estimated USD
  const cost = buildCostAttribution(store);
  lines.push('# HELP agentbridge_estimated_usd_total Cumulative estimated LLM spend in USD.');
  lines.push('# TYPE agentbridge_estimated_usd_total counter');
  lines.push(metricLine('agentbridge_estimated_usd_total', Number(cost.totalEstimatedUsd.toFixed(6))));

  // 7. DLP 24h security hits
  const dlp = store.security.getDlpSummary(24);
  lines.push('# HELP agentbridge_dlp_events_24h DLP security redaction and block events in the last 24h.');
  lines.push('# TYPE agentbridge_dlp_events_24h gauge');
  lines.push(metricLine('agentbridge_dlp_events_24h', dlp.redactedEvents, { action: 'redacted' }));
  lines.push(metricLine('agentbridge_dlp_events_24h', dlp.blockedEvents, { action: 'blocked' }));

  // 8. Autonomous scheduled jobs
  const sched = store.schedules.getSummaryCounts();
  lines.push('# HELP agentbridge_schedules_total Autonomous scheduled jobs by state.');
  lines.push('# TYPE agentbridge_schedules_total gauge');
  lines.push(metricLine('agentbridge_schedules_total', sched.enabled, { state: 'enabled' }));
  lines.push(metricLine('agentbridge_schedules_total', sched.pausedByBreaker, { state: 'paused_breaker' }));
  lines.push(
    metricLine(
      'agentbridge_schedules_total',
      Math.max(0, sched.total - sched.enabled - sched.pausedByBreaker),
      { state: 'disabled' }
    )
  );

  // 9. SQLite DB & WAL byte footprint
  const dbHealth = getDatabaseHealth(store);
  lines.push('# HELP agentbridge_sqlite_bytes SQLite database and WAL file size in bytes.');
  lines.push('# TYPE agentbridge_sqlite_bytes gauge');
  lines.push(metricLine('agentbridge_sqlite_bytes', dbHealth.dbSizeBytes, { kind: 'db' }));
  lines.push(metricLine('agentbridge_sqlite_bytes', dbHealth.walSizeBytes, { kind: 'wal' }));

  return `${lines.join('\n')}\n`;
}

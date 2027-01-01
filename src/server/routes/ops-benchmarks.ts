import type { Hono } from 'hono';
import type { AppContext } from '../app-context.js';
import { createHotBackup, listHotBackups, runWalCheckpointAndVacuum } from '../storage/db-backup.js';
import {
  buildCostAttribution,
  buildProviderParetoBenchmarks,
  recommendParetoProvider,
} from '../telemetry/metrics-budget.js';

function csvCell(value: string | number): string {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function registerOpsBenchmarkRoutes(app: Hono, ctx: AppContext): void {
  // v3.5: Provider Pareto Frontier Benchmarks
  app.get('/api/benchmarks/providers', (c) => {
    return c.json(buildProviderParetoBenchmarks(ctx.store));
  });

  // v3.6: Pareto Auto-Router recommendation
  app.get('/api/orchestrator/recommend-provider', (c) => {
    const raw = c.req.query('candidates') || '';
    const candidates = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return c.json(recommendParetoProvider(ctx.store, candidates.length > 0 ? candidates : undefined));
  });

  // v3.8: FinOps Cost Attribution (by Workspace, Session & Provider)
  app.get('/api/benchmarks/cost-attribution', (c) => {
    return c.json(buildCostAttribution(ctx.store));
  });

  // v3.9: FinOps Cost Attribution CSV Export
  app.get('/api/benchmarks/cost-attribution.csv', (c) => {
    const report = buildCostAttribution(ctx.store);
    const lines = ['scope,key,label,turns,tokens,estimatedUsd'];
    for (const row of report.byWorkspace) {
      lines.push(
        [csvCell('workspace'), csvCell(row.workspaceDir), csvCell(row.workspaceDir), row.turns, row.tokens, row.estimatedUsd].join(',')
      );
    }
    for (const row of report.bySession) {
      lines.push(
        [csvCell('session'), csvCell(row.sessionId), csvCell(row.title), row.turns, row.tokens, row.estimatedUsd].join(',')
      );
    }
    for (const row of report.byProvider) {
      lines.push(
        [csvCell('provider'), csvCell(row.providerId), csvCell(row.providerId), row.turns, row.tokens, row.estimatedUsd].join(',')
      );
    }
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="agentbridge-cost-attribution.csv"');
    return c.body(`${lines.join('\n')}\n`);
  });

  // v3.9: SQLite WAL Checkpoint & VACUUM
  app.post('/api/ops/db/vacuum', (c) => {
    const res = runWalCheckpointAndVacuum(ctx.store);
    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: null,
      messageId: null,
      senderId: 'ops',
      targetId: null,
      summary: `已执行 SQLite WAL Checkpoint + VACUUM (WAL ${res.walSizeBytesBefore}B -> ${res.walSizeBytesAfter}B, ${res.durationMs}ms)`,
    });
    ctx.sse.broadcast('trace', tr);
    return c.json(res);
  });

  // v3.9: SQLite Hot Backup Snapshot & Listing
  app.post('/api/ops/backup', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { label?: string; maxRetention?: number };
    const res = createHotBackup(ctx.store, {
      label: body.label,
      maxRetention: body.maxRetention,
    });
    const tr = ctx.store.addTrace({
      level: 'info',
      sessionId: null,
      messageId: null,
      senderId: 'ops',
      targetId: res.backup.filename,
      summary: `已创建 SQLite 热备份快照 ${res.backup.filename} (SHA-256: ${res.backup.sha256.slice(0, 12)}...)`,
    });
    ctx.sse.broadcast('trace', tr);
    return c.json(res, 201);
  });

  app.get('/api/ops/backups', (c) => {
    return c.json({ backups: listHotBackups(ctx.store) });
  });
}

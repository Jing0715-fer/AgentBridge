import fs from 'node:fs';
import type { Hono } from 'hono';
import { LedgerCategorySchema, type LedgerCategory } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { buildWorkspaceRepoMap } from '../context/repo-map.js';
import { runGovernanceDoctor } from '../control-plane/doctor.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import {
  createHotBackup,
  getDatabaseHealth,
  listHotBackups,
  runWalCheckpointAndVacuum,
  verifyHotBackup,
} from '../storage/db-backup.js';
import {
  buildCostAttribution,
  buildCostTrends,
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

  // v4.0: FinOps Multi-Day Cost Trends & Anomaly Detection
  app.get('/api/benchmarks/cost-trends', (c) => {
    const days = Number(c.req.query('days') || 14);
    const threshold = Number(c.req.query('threshold') || 2.0);
    return c.json(buildCostTrends(ctx.store, { days, dailyUsdThreshold: threshold }));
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

  // v4.0: SQLite WAL & Backup Health Summary
  app.get('/api/ops/db/health', (c) => {
    return c.json(getDatabaseHealth(ctx.store));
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

  // v4.0: Verify SQLite Hot Backup Integrity (SHA-256 + PRAGMA integrity_check)
  app.post('/api/ops/backups/:filename/verify', (c) => {
    try {
      const result = verifyHotBackup(ctx.store, c.req.param('filename'));
      return c.json(result, result.ok ? 200 : 422);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // v4.0/v4.1: Governance Doctor (Policy-as-Code + SQLite WAL/Backup + Webhooks + Pareto + Scheduler)
  app.get('/api/ops/doctor', (c) => {
    const repoDir = c.req.query('repoDir') || undefined;
    const report = runGovernanceDoctor(ctx.store, { repoDir });
    return c.json(report, report.ok ? 200 : 422);
  });

  // v4.1: SQLite FTS5 Cross-Session Decision Ledger Search
  app.get('/api/ledger/search', (c) => {
    const q = (c.req.query('q') || '').trim();
    const ws = (c.req.query('workspaceDir') || '').trim() || undefined;
    const rawCat = (c.req.query('category') || '').trim();
    const catParsed = rawCat ? LedgerCategorySchema.safeParse(rawCat) : null;
    const category: LedgerCategory | undefined = catParsed?.success ? catParsed.data : undefined;
    const limit = Math.min(50, Math.max(1, Number(c.req.query('limit') || 10)));
    const results = ctx.store.searchLedger({ query: q, workspaceDir: ws, category, limit });
    return c.json({ query: q, count: results.length, ledger: results });
  });

  // v4.1: Zero-Dependency Repo Map (bounded directory tree + exported symbols, 30s cached)
  app.get('/api/workspace/repo-map', (c) => {
    const rawDir = (c.req.query('workspaceDir') || c.req.query('dir') || '').trim();
    const query = (c.req.query('query') || c.req.query('q') || '').trim();
    const maxChars = Number(c.req.query('maxChars') || 1800);
    const forceRefresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), rawDir || null);
      if (!fs.existsSync(safeDir) || !fs.statSync(safeDir).isDirectory()) {
        return c.json({ error: '目录不存在' }, 404);
      }
      return c.json(buildWorkspaceRepoMap(safeDir, { query, maxChars, forceRefresh }));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }
  });
}

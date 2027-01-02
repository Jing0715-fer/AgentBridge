import fs from 'node:fs';
import type { Hono } from 'hono';
import { LedgerCategorySchema, type LedgerCategory } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { buildWorkspaceRepoMap } from '../context/repo-map.js';
import { runGovernanceDoctor, runGovernanceDoctorFix } from '../control-plane/doctor.js';
import { runRealWorldRepoBenchmark } from '../evals/repo-benchmark.js';
import { createOnboardingDemoSandbox } from '../providers/demo-sandbox-provider.js';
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
import {
  buildSessionWaterfall,
  exportSpansToOtlp,
  getOtlpConfig,
  recordSessionSpan,
  saveOtlpConfig,
} from '../telemetry/otlp-exporter.js';
import {
  exportProjectBundle,
  importProjectBundle,
  scaffoldProjectWorkspace,
} from '../workflows/project-bundle.js';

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

  // M48: Real-World Mini-Repo Benchmark Harness & Cost-Quality Leaderboard
  app.post('/api/benchmarks/repo/run', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      suiteName?: string;
      candidateArms?: string[];
    };
    const run = runRealWorldRepoBenchmark(ctx, body);
    return c.json({ ok: true, run }, 201);
  });

  app.get('/api/benchmarks/repo/leaderboard', (c) => {
    const limit = Number(c.req.query('limit') || 20);
    const runs = ctx.store.benchmarks.listRuns(Number.isFinite(limit) ? limit : 20);
    return c.json({ ok: true, latest: runs[0] || null, runs });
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

  // v4.4 M25: Interactive Session Trace Waterfall & Zero-Dep OTLP/HTTP JSON Exporter
  app.get('/api/sessions/:id/waterfall', (c) => {
    const wf = buildSessionWaterfall(ctx.store, c.req.param('id'));
    if (!wf) return c.json({ error: 'Session not found' }, 404);
    return c.json(wf);
  });

  app.get('/api/ops/otlp', (c) => {
    return c.json({ config: getOtlpConfig(ctx.store) });
  });

  app.patch('/api/ops/otlp', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<{
      enabled: boolean;
      endpoint: string;
      serviceName: string;
      headersEnv: string;
    }> | null;
    if (!body) return c.json({ error: '参数无效' }, 400);
    try {
      const config = saveOtlpConfig(ctx.store, body);
      return c.json({ ok: true, config });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '保存 OTLP 配置失败' }, 400);
    }
  });

  app.post('/api/ops/otlp/test', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: string };
    const now = Date.now();
    const probeSpan = recordSessionSpan(ctx.store, {
      sessionId: null,
      kind: 'agent_turn',
      name: 'agentbridge.otlp.test_probe',
      status: 'ok',
      startMs: now - 12,
      endMs: now,
      attributes: { probe: true, version: '4.4.0' },
    });
    const res = await exportSpansToOtlp(ctx.store, [probeSpan], body.endpoint);
    return c.json(res, res.ok ? 200 : 502);
  });

  // v4.4 M25: Portable Sanitized Project Bundles & Workspace Scaffold
  app.post('/api/ops/bundle/export', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repoDir?: string };
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), body.repoDir || null);
      return c.json(exportProjectBundle(ctx.store, safeDir));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '导出失败' }, 403);
    }
  });

  app.post('/api/ops/bundle/import', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      repoDir?: string;
      bundle?: unknown;
      dryRun?: boolean;
      overwrite?: boolean;
    } | null;
    if (!body?.bundle) return c.json({ error: '缺少 bundle 数据' }, 400);
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), body.repoDir || null);
      const result = importProjectBundle(ctx.store, safeDir, body.bundle, {
        dryRun: Boolean(body.dryRun),
        overwrite: Boolean(body.overwrite),
      });
      return c.json({ ok: true, ...result }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '导入失败' }, 400);
    }
  });

  app.post('/api/ops/scaffold', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repoDir?: string; force?: boolean };
    try {
      const safeDir = resolveSafeWorkingDir(ctx.store.getConfig(), body.repoDir || null);
      const res = scaffoldProjectWorkspace(safeDir, { force: Boolean(body.force) });
      return c.json({ ok: true, ...res }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '初始化失败' }, 403);
    }
  });

  // v4.6 M31: Zero-API-Key Onboarding Demo Sandbox
  app.post('/api/ops/onboarding/demo', (c) => {
    const res = createOnboardingDemoSandbox(ctx);
    return c.json({ ok: true, ...res }, 201);
  });

  // v4.6 M34: Self-Healing Governance Doctor (--fix)
  app.post('/api/ops/doctor/fix', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repoDir?: string; dryRun?: boolean };
    const res = runGovernanceDoctorFix(ctx.store, { repoDir: body.repoDir, dryRun: Boolean(body.dryRun) });
    return c.json(res, res.ok ? 200 : 422);
  });
}

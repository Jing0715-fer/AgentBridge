import type { DatabaseSync } from 'node:sqlite';
import { nowIso, safeJsonParse, uid } from '../utils/ids.js';

export type BenchmarkStrategyMode = 'static_primary' | 'bandit_balanced';

export interface RepoBenchmarkTaskResult {
  taskId: string;
  title: string;
  strategy: BenchmarkStrategyMode;
  selectedArm: string;
  passed: boolean;
  estimatedUsd: number;
  latencyMs: number;
  verifySummary: string;
}

export interface RepoBenchmarkStrategySummary {
  strategy: BenchmarkStrategyMode;
  tasksTotal: number;
  tasksPassed: number;
  passAt1Pct: number;
  avgUsd: number;
  totalUsd: number;
  p95LatencyMs: number;
}

export interface RepoBenchmarkRun {
  id: string;
  suiteName: string;
  taskCount: number;
  strategies: RepoBenchmarkStrategySummary[];
  costDeltaPct: number;
  qualityDeltaPct: number;
  tasks: RepoBenchmarkTaskResult[];
  createdAt: string;
}

const BENCHMARKS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS repo_benchmark_runs (
  id TEXT PRIMARY KEY,
  suite_name TEXT NOT NULL,
  task_count INTEGER NOT NULL DEFAULT 3,
  strategies_json TEXT NOT NULL DEFAULT '[]',
  cost_delta_pct REAL NOT NULL DEFAULT 0,
  quality_delta_pct REAL NOT NULL DEFAULT 0,
  tasks_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_repo_bench_created ON repo_benchmark_runs(created_at DESC);
`;

export class RepoBenchmarkRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(BENCHMARKS_SCHEMA_SQL);
  }

  saveRun(input: Omit<RepoBenchmarkRun, 'id' | 'createdAt'>): RepoBenchmarkRun {
    const id = uid('rbench');
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO repo_benchmark_runs (
           id, suite_name, task_count, strategies_json, cost_delta_pct,
           quality_delta_pct, tasks_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.suiteName,
        input.taskCount,
        JSON.stringify(input.strategies),
        Number(input.costDeltaPct.toFixed(2)),
        Number(input.qualityDeltaPct.toFixed(2)),
        JSON.stringify(input.tasks),
        createdAt
      );
    return { id, ...input, createdAt };
  }

  listRuns(limit = 20): RepoBenchmarkRun[] {
    const rows = this.db
      .prepare('SELECT * FROM repo_benchmark_runs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      suiteName: String(r.suite_name),
      taskCount: Number(r.task_count ?? 0),
      strategies: safeJsonParse<RepoBenchmarkStrategySummary[]>(String(r.strategies_json || '[]'), []),
      costDeltaPct: Number(r.cost_delta_pct ?? 0),
      qualityDeltaPct: Number(r.quality_delta_pct ?? 0),
      tasks: safeJsonParse<RepoBenchmarkTaskResult[]>(String(r.tasks_json || '[]'), []),
      createdAt: String(r.created_at),
    }));
  }
}

import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../utils/ids.js';

export type BanditTaskClass = 'code_fix' | 'review' | 'plan' | 'general';

export interface BanditArmStat {
  armId: string;
  taskClass: BanditTaskClass;
  alpha: number;
  beta: number;
  pulls: number;
  avgCostUsd: number;
  avgLatencyMs: number;
  expectedWinRate: number;
  updatedAt: string;
}

const BANDIT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS router_bandit_stats (
  arm_id TEXT NOT NULL,
  task_class TEXT NOT NULL DEFAULT 'general',
  alpha REAL NOT NULL DEFAULT 1.0,
  beta REAL NOT NULL DEFAULT 1.0,
  pulls INTEGER NOT NULL DEFAULT 0,
  avg_cost_usd REAL NOT NULL DEFAULT 0,
  avg_latency_ms REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (arm_id, task_class)
);
`;

function mapArm(r: Record<string, unknown>): BanditArmStat {
  const alpha = Math.max(0.01, Number(r.alpha ?? 1));
  const beta = Math.max(0.01, Number(r.beta ?? 1));
  return {
    armId: String(r.arm_id),
    taskClass: String(r.task_class) as BanditTaskClass,
    alpha: Number(alpha.toFixed(4)),
    beta: Number(beta.toFixed(4)),
    pulls: Number(r.pulls ?? 0),
    avgCostUsd: Number(Number(r.avg_cost_usd ?? 0).toFixed(6)),
    avgLatencyMs: Math.round(Number(r.avg_latency_ms ?? 0)),
    expectedWinRate: Number((alpha / (alpha + beta)).toFixed(4)),
    updatedAt: String(r.updated_at),
  };
}

export class BanditRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(BANDIT_SCHEMA_SQL);
  }

  getArm(armId: string, taskClass: BanditTaskClass = 'general'): BanditArmStat | null {
    const row = this.db
      .prepare('SELECT * FROM router_bandit_stats WHERE arm_id = ? AND task_class = ?')
      .get(armId, taskClass) as Record<string, unknown> | undefined;
    return row ? mapArm(row) : null;
  }

  listStats(taskClass?: BanditTaskClass): BanditArmStat[] {
    const rows = taskClass
      ? (this.db
          .prepare('SELECT * FROM router_bandit_stats WHERE task_class = ? ORDER BY pulls DESC, arm_id ASC')
          .all(taskClass) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM router_bandit_stats ORDER BY task_class ASC, pulls DESC, arm_id ASC')
          .all() as Array<Record<string, unknown>>);
    return rows.map(mapArm);
  }

  /**
   * Updates Beta(alpha, beta) posterior with exponential decay (0.98) so recent
   * verification & human-approval feedback outweighs stale history.
   */
  recordFeedback(input: {
    armId: string;
    taskClass?: BanditTaskClass;
    reward: number; // clamped to [0, 1]
    costUsd?: number;
    latencyMs?: number;
  }): BanditArmStat {
    const taskClass: BanditTaskClass = input.taskClass || 'general';
    const reward = Math.max(0, Math.min(1, Number(input.reward)));
    const costUsd = Math.max(0, Number(input.costUsd ?? 0));
    const latencyMs = Math.max(0, Number(input.latencyMs ?? 0));
    const decay = 0.98;
    const existing = this.getArm(input.armId, taskClass);
    const ts = nowIso();

    if (!existing) {
      const alpha = 1 + reward;
      const beta = 1 + (1 - reward);
      this.db
        .prepare(
          `INSERT INTO router_bandit_stats (arm_id, task_class, alpha, beta, pulls, avg_cost_usd, avg_latency_ms, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)`
        )
        .run(input.armId, taskClass, alpha, beta, costUsd, latencyMs, ts);
      return this.getArm(input.armId, taskClass)!;
    }

    const nextPulls = existing.pulls + 1;
    const nextAlpha = Math.max(1.0, existing.alpha * decay + reward);
    const nextBeta = Math.max(1.0, existing.beta * decay + (1 - reward));
    const ema = Math.min(0.25, 1 / nextPulls);
    const nextCost = existing.avgCostUsd * (1 - ema) + costUsd * ema;
    const nextLatency = existing.avgLatencyMs * (1 - ema) + latencyMs * ema;

    this.db
      .prepare(
        `UPDATE router_bandit_stats
         SET alpha = ?, beta = ?, pulls = ?, avg_cost_usd = ?, avg_latency_ms = ?, updated_at = ?
         WHERE arm_id = ? AND task_class = ?`
      )
      .run(nextAlpha, nextBeta, nextPulls, nextCost, nextLatency, ts, input.armId, taskClass);

    return this.getArm(input.armId, taskClass)!;
  }

  resetStats(taskClass?: BanditTaskClass): number {
    const res = taskClass
      ? this.db.prepare('DELETE FROM router_bandit_stats WHERE task_class = ?').run(taskClass)
      : this.db.prepare('DELETE FROM router_bandit_stats').run();
    return Number(res.changes || 0);
  }
}

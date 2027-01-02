import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../utils/ids.js';

export type QuotaDegradeStrategy = 'cost_first' | 'balanced';

export interface WorkspaceQuota {
  workspaceDir: string;
  dailyUsdLimit: number;
  weeklyUsdLimit: number;
  softDegradePct: number;
  degradeStrategy: QuotaDegradeStrategy;
  hardBlockEnabled: boolean;
  updatedAt: string;
}

const QUOTAS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace_quotas (
  workspace_dir TEXT PRIMARY KEY,
  daily_usd_limit REAL NOT NULL DEFAULT 5.0,
  weekly_usd_limit REAL NOT NULL DEFAULT 25.0,
  soft_degrade_pct INTEGER NOT NULL DEFAULT 80,
  degrade_strategy TEXT NOT NULL DEFAULT 'cost_first',
  hard_block_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
`;

export function normalizeQuotaWorkspaceKey(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'default') return '*';
  return path.resolve(trimmed);
}

function mapQuotaRow(r: Record<string, unknown>): WorkspaceQuota {
  const strat = String(r.degrade_strategy || 'cost_first');
  return {
    workspaceDir: String(r.workspace_dir),
    dailyUsdLimit: Number(r.daily_usd_limit ?? 5.0),
    weeklyUsdLimit: Number(r.weekly_usd_limit ?? 25.0),
    softDegradePct: Math.min(99, Math.max(10, Number(r.soft_degrade_pct ?? 80))),
    degradeStrategy: strat === 'balanced' ? 'balanced' : 'cost_first',
    hardBlockEnabled: Boolean(r.hard_block_enabled),
    updatedAt: String(r.updated_at),
  };
}

export class WorkspaceQuotaRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(QUOTAS_SCHEMA_SQL);
  }

  upsertQuota(input: {
    workspaceDir: string;
    dailyUsdLimit?: number;
    weeklyUsdLimit?: number;
    softDegradePct?: number;
    degradeStrategy?: QuotaDegradeStrategy;
    hardBlockEnabled?: boolean;
  }): WorkspaceQuota {
    const key = normalizeQuotaWorkspaceKey(input.workspaceDir);
    const existing = this.getExactQuota(key);
    const dailyUsdLimit = Math.max(
      0.0001,
      Number(input.dailyUsdLimit ?? existing?.dailyUsdLimit ?? 5.0)
    );
    const weeklyUsdLimit = Math.max(
      dailyUsdLimit,
      Number(input.weeklyUsdLimit ?? existing?.weeklyUsdLimit ?? Math.max(25.0, dailyUsdLimit * 5))
    );
    const softDegradePct = Math.min(
      99,
      Math.max(10, Math.round(Number(input.softDegradePct ?? existing?.softDegradePct ?? 80)))
    );
    const degradeStrategy: QuotaDegradeStrategy =
      input.degradeStrategy === 'balanced'
        ? 'balanced'
        : input.degradeStrategy === 'cost_first'
          ? 'cost_first'
          : existing?.degradeStrategy || 'cost_first';
    const hardBlockEnabled =
      typeof input.hardBlockEnabled === 'boolean'
        ? input.hardBlockEnabled
        : (existing?.hardBlockEnabled ?? true);
    const ts = nowIso();

    this.db
      .prepare(
        `INSERT INTO workspace_quotas (
           workspace_dir, daily_usd_limit, weekly_usd_limit, soft_degrade_pct,
           degrade_strategy, hard_block_enabled, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_dir) DO UPDATE SET
           daily_usd_limit = excluded.daily_usd_limit,
           weekly_usd_limit = excluded.weekly_usd_limit,
           soft_degrade_pct = excluded.soft_degrade_pct,
           degrade_strategy = excluded.degrade_strategy,
           hard_block_enabled = excluded.hard_block_enabled,
           updated_at = excluded.updated_at`
      )
      .run(
        key,
        Number(dailyUsdLimit.toFixed(4)),
        Number(weeklyUsdLimit.toFixed(4)),
        softDegradePct,
        degradeStrategy,
        hardBlockEnabled ? 1 : 0,
        ts
      );
    return this.getExactQuota(key)!;
  }

  getExactQuota(workspaceDir: string): WorkspaceQuota | null {
    const key = normalizeQuotaWorkspaceKey(workspaceDir);
    const row = this.db.prepare('SELECT * FROM workspace_quotas WHERE workspace_dir = ?').get(key) as
      | Record<string, unknown>
      | undefined;
    return row ? mapQuotaRow(row) : null;
  }

  getEffectiveQuota(workspaceDir: string): WorkspaceQuota | null {
    return this.getExactQuota(workspaceDir) ?? this.getExactQuota('*');
  }

  listQuotas(): WorkspaceQuota[] {
    const rows = this.db.prepare('SELECT * FROM workspace_quotas ORDER BY updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map(mapQuotaRow);
  }

  deleteQuota(workspaceDir: string): boolean {
    const key = normalizeQuotaWorkspaceKey(workspaceDir);
    const res = this.db.prepare('DELETE FROM workspace_quotas WHERE workspace_dir = ?').run(key);
    return Number(res.changes || 0) > 0;
  }
}

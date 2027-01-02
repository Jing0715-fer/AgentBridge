import type { DatabaseSync } from 'node:sqlite';
import { nowIso, safeJsonParse, uid } from '../utils/ids.js';

export type FlywheelFailureKind = 'verify_fail' | 'approval_rejected' | 'runtime_error';
export type FlywheelStatus = 'promoted' | 'replaying' | 'resolved' | 'dismissed';

export interface FlywheelArmOutcome {
  armId: string;
  score: number;
  passed: boolean;
  estimatedUsd: number;
  durationMs: number;
}

export interface FlywheelCase {
  id: string;
  sourceSessionId: string;
  sourceSnapshotId: string;
  failureKind: FlywheelFailureKind;
  evalSuiteId: string;
  evalCaseId: string;
  candidateArms: string[];
  armOutcomes: FlywheelArmOutcome[];
  winningArmId: string | null;
  banditUpdated: boolean;
  memoryEntryId: string | null;
  status: FlywheelStatus;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface FlywheelSummary {
  totalCases: number;
  promoted: number;
  resolved: number;
  banditUpdates: number;
  crystallizedMemories: number;
}

export interface OvernightFlywheelRun {
  id: string;
  lookbackHours: number;
  maxCases: number;
  maxBudgetUsd: number;
  scannedFailures: number;
  promotedCount: number;
  sweptCount: number;
  crystallizedCount: number;
  estimatedUsd: number;
  stoppedByQuota: boolean;
  digestMarkdown: string;
  createdAt: string;
}

export class FlywheelRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS flywheel_cases (
        id TEXT PRIMARY KEY,
        source_session_id TEXT NOT NULL,
        source_snapshot_id TEXT NOT NULL UNIQUE,
        failure_kind TEXT NOT NULL,
        eval_suite_id TEXT NOT NULL,
        eval_case_id TEXT NOT NULL,
        candidate_arms_json TEXT NOT NULL DEFAULT '[]',
        arm_outcomes_json TEXT NOT NULL DEFAULT '[]',
        winning_arm_id TEXT,
        bandit_updated INTEGER NOT NULL DEFAULT 0,
        memory_entry_id TEXT,
        status TEXT NOT NULL DEFAULT 'promoted',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_flywheel_status ON flywheel_cases(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS flywheel_overnight_runs (
        id TEXT PRIMARY KEY,
        lookback_hours INTEGER NOT NULL DEFAULT 24,
        max_cases INTEGER NOT NULL DEFAULT 10,
        max_budget_usd REAL NOT NULL DEFAULT 1.0,
        scanned_failures INTEGER NOT NULL DEFAULT 0,
        promoted_count INTEGER NOT NULL DEFAULT 0,
        swept_count INTEGER NOT NULL DEFAULT 0,
        crystallized_count INTEGER NOT NULL DEFAULT 0,
        estimated_usd REAL NOT NULL DEFAULT 0,
        stopped_by_quota INTEGER NOT NULL DEFAULT 0,
        digest_markdown TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
  }

  private mapRow(r: Record<string, unknown>): FlywheelCase {
    return {
      id: String(r.id),
      sourceSessionId: String(r.source_session_id),
      sourceSnapshotId: String(r.source_snapshot_id),
      failureKind: String(r.failure_kind) as FlywheelFailureKind,
      evalSuiteId: String(r.eval_suite_id),
      evalCaseId: String(r.eval_case_id),
      candidateArms: safeJsonParse<string[]>(String(r.candidate_arms_json || '[]'), []),
      armOutcomes: safeJsonParse<FlywheelArmOutcome[]>(String(r.arm_outcomes_json || '[]'), []),
      winningArmId: r.winning_arm_id ? String(r.winning_arm_id) : null,
      banditUpdated: Boolean(r.bandit_updated),
      memoryEntryId: r.memory_entry_id ? String(r.memory_entry_id) : null,
      status: String(r.status) as FlywheelStatus,
      notes: String(r.notes || ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  getById(id: string): FlywheelCase | null {
    const row = this.db.prepare('SELECT * FROM flywheel_cases WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  getBySnapshotId(snapshotId: string): FlywheelCase | null {
    const row = this.db.prepare('SELECT * FROM flywheel_cases WHERE source_snapshot_id = ?').get(snapshotId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  list(limit = 50): FlywheelCase[] {
    const rows = this.db
      .prepare('SELECT * FROM flywheel_cases ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  createOrGet(input: {
    sourceSessionId: string;
    sourceSnapshotId: string;
    failureKind: FlywheelFailureKind;
    evalSuiteId: string;
    evalCaseId: string;
    candidateArms?: string[];
    notes?: string;
  }): { record: FlywheelCase; created: boolean } {
    const existing = this.getBySnapshotId(input.sourceSnapshotId);
    if (existing) return { record: existing, created: false };

    const id = uid('fw');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO flywheel_cases (
          id, source_session_id, source_snapshot_id, failure_kind, eval_suite_id, eval_case_id,
          candidate_arms_json, arm_outcomes_json, winning_arm_id, bandit_updated, memory_entry_id,
          status, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', NULL, 0, NULL, 'promoted', ?, ?, ?)`
      )
      .run(
        id,
        input.sourceSessionId,
        input.sourceSnapshotId,
        input.failureKind,
        input.evalSuiteId,
        input.evalCaseId,
        JSON.stringify(input.candidateArms || []),
        input.notes || '',
        ts,
        ts
      );
    return { record: this.getById(id)!, created: true };
  }

  updateSweepResult(
    id: string,
    input: {
      candidateArms: string[];
      armOutcomes: FlywheelArmOutcome[];
      winningArmId: string | null;
      banditUpdated: boolean;
      status: FlywheelStatus;
    }
  ): FlywheelCase | null {
    this.db
      .prepare(
        `UPDATE flywheel_cases
         SET candidate_arms_json = ?, arm_outcomes_json = ?, winning_arm_id = ?,
             bandit_updated = ?, status = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        JSON.stringify(input.candidateArms),
        JSON.stringify(input.armOutcomes),
        input.winningArmId,
        input.banditUpdated ? 1 : 0,
        input.status,
        nowIso(),
        id
      );
    return this.getById(id);
  }

  updateMemoryEntry(id: string, memoryEntryId: string): FlywheelCase | null {
    this.db
      .prepare('UPDATE flywheel_cases SET memory_entry_id = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(memoryEntryId, 'resolved', nowIso(), id);
    return this.getById(id);
  }

  getSummary(): FlywheelSummary {
    const cases = this.list(200);
    return {
      totalCases: cases.length,
      promoted: cases.filter((c) => c.status === 'promoted').length,
      resolved: cases.filter((c) => c.status === 'resolved').length,
      banditUpdates: cases.filter((c) => c.banditUpdated).length,
      crystallizedMemories: cases.filter((c) => Boolean(c.memoryEntryId)).length,
    };
  }

  recordOvernightRun(input: Omit<OvernightFlywheelRun, 'id' | 'createdAt'>): OvernightFlywheelRun {
    const id = uid('fwo');
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO flywheel_overnight_runs (
          id, lookback_hours, max_cases, max_budget_usd, scanned_failures,
          promoted_count, swept_count, crystallized_count, estimated_usd,
          stopped_by_quota, digest_markdown, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.lookbackHours,
        input.maxCases,
        Number(input.maxBudgetUsd.toFixed(4)),
        input.scannedFailures,
        input.promotedCount,
        input.sweptCount,
        input.crystallizedCount,
        Number(input.estimatedUsd.toFixed(4)),
        input.stoppedByQuota ? 1 : 0,
        input.digestMarkdown,
        createdAt
      );
    return { id, ...input, createdAt };
  }

  listOvernightRuns(limit = 20): OvernightFlywheelRun[] {
    const rows = this.db
      .prepare('SELECT * FROM flywheel_overnight_runs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      lookbackHours: Number(r.lookback_hours ?? 24),
      maxCases: Number(r.max_cases ?? 10),
      maxBudgetUsd: Number(r.max_budget_usd ?? 1.0),
      scannedFailures: Number(r.scanned_failures ?? 0),
      promotedCount: Number(r.promoted_count ?? 0),
      sweptCount: Number(r.swept_count ?? 0),
      crystallizedCount: Number(r.crystallized_count ?? 0),
      estimatedUsd: Number(r.estimated_usd ?? 0),
      stoppedByQuota: Boolean(r.stopped_by_quota),
      digestMarkdown: String(r.digest_markdown || ''),
      createdAt: String(r.created_at),
    }));
  }
}

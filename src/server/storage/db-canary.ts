import type { DatabaseSync } from 'node:sqlite';
import { nowIso, uid } from '../utils/ids.js';

export type CanaryTargetKind = 'model_route' | 'skill_version';
export type CanaryStatus = 'running' | 'ready_to_promote' | 'promoted' | 'rolled_back' | 'paused';
export type CanaryArm = 'baseline' | 'candidate';

export interface CanaryExperiment {
  id: string;
  name: string;
  targetKind: CanaryTargetKind;
  baselineRef: string;
  candidateRef: string;
  trafficPct: number;
  minSamples: number;
  maxPassDropPct: number;
  minUsdSavingPct: number;
  status: CanaryStatus;
  promotionProposalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CanarySample {
  id: string;
  experimentId: string;
  arm: CanaryArm;
  sessionId: string | null;
  verifyPassed: boolean | null;
  durationMs: number;
  estimatedUsd: number;
  createdAt: string;
}

const CANARY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS canary_experiments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  baseline_ref TEXT NOT NULL,
  candidate_ref TEXT NOT NULL,
  traffic_pct INTEGER NOT NULL DEFAULT 10,
  min_samples INTEGER NOT NULL DEFAULT 10,
  max_pass_drop_pct REAL NOT NULL DEFAULT 1.0,
  min_usd_saving_pct REAL NOT NULL DEFAULT 15.0,
  status TEXT NOT NULL DEFAULT 'running',
  promotion_proposal_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS canary_samples (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  arm TEXT NOT NULL,
  session_id TEXT,
  verify_passed INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  estimated_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (experiment_id) REFERENCES canary_experiments(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_canary_samples_exp ON canary_samples(experiment_id, created_at DESC);
`;

function mapExp(r: Record<string, unknown>): CanaryExperiment {
  return {
    id: String(r.id),
    name: String(r.name),
    targetKind: String(r.target_kind) as CanaryTargetKind,
    baselineRef: String(r.baseline_ref),
    candidateRef: String(r.candidate_ref),
    trafficPct: Number(r.traffic_pct ?? 10),
    minSamples: Number(r.min_samples ?? 10),
    maxPassDropPct: Number(r.max_pass_drop_pct ?? 1.0),
    minUsdSavingPct: Number(r.min_usd_saving_pct ?? 15.0),
    status: String(r.status) as CanaryStatus,
    promotionProposalId: r.promotion_proposal_id ? String(r.promotion_proposal_id) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapSample(r: Record<string, unknown>): CanarySample {
  return {
    id: String(r.id),
    experimentId: String(r.experiment_id),
    arm: String(r.arm) as CanaryArm,
    sessionId: r.session_id ? String(r.session_id) : null,
    verifyPassed: r.verify_passed === null || r.verify_passed === undefined ? null : Boolean(r.verify_passed),
    durationMs: Number(r.duration_ms ?? 0),
    estimatedUsd: Number(r.estimated_usd ?? 0),
    createdAt: String(r.created_at),
  };
}

export class CanaryRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(CANARY_SCHEMA_SQL);
  }

  createExperiment(input: {
    name: string;
    targetKind: CanaryTargetKind;
    baselineRef: string;
    candidateRef: string;
    trafficPct?: number;
    minSamples?: number;
    maxPassDropPct?: number;
    minUsdSavingPct?: number;
  }): CanaryExperiment {
    const id = uid('cnry');
    const ts = nowIso();
    const trafficPct = Math.min(50, Math.max(5, Math.round(input.trafficPct ?? 10)));
    const minSamples = Math.min(500, Math.max(2, Math.round(input.minSamples ?? 10)));
    const maxPassDropPct = Math.min(50, Math.max(0, Number(input.maxPassDropPct ?? 1.0)));
    const minUsdSavingPct = Math.min(95, Math.max(0, Number(input.minUsdSavingPct ?? 15.0)));
    this.db
      .prepare(
        `INSERT INTO canary_experiments
         (id, name, target_kind, baseline_ref, candidate_ref, traffic_pct, min_samples, max_pass_drop_pct, min_usd_saving_pct, status, promotion_proposal_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, ?)`
      )
      .run(
        id,
        input.name.trim(),
        input.targetKind,
        input.baselineRef.trim(),
        input.candidateRef.trim(),
        trafficPct,
        minSamples,
        maxPassDropPct,
        minUsdSavingPct,
        ts,
        ts
      );
    return this.getExperiment(id)!;
  }

  getExperiment(id: string): CanaryExperiment | null {
    const row = this.db.prepare('SELECT * FROM canary_experiments WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapExp(row) : null;
  }

  listExperiments(status?: CanaryStatus): CanaryExperiment[] {
    const rows = status
      ? (this.db.prepare('SELECT * FROM canary_experiments WHERE status = ? ORDER BY created_at DESC').all(status) as Array<
          Record<string, unknown>
        >)
      : (this.db.prepare('SELECT * FROM canary_experiments ORDER BY created_at DESC').all() as Array<Record<string, unknown>>);
    return rows.map(mapExp);
  }

  updateExperimentStatus(id: string, status: CanaryStatus, promotionProposalId?: string | null): CanaryExperiment | null {
    const cur = this.getExperiment(id);
    if (!cur) return null;
    this.db
      .prepare('UPDATE canary_experiments SET status = ?, promotion_proposal_id = ?, updated_at = ? WHERE id = ?')
      .run(status, promotionProposalId !== undefined ? promotionProposalId : cur.promotionProposalId, nowIso(), id);
    return this.getExperiment(id);
  }

  deleteExperiment(id: string): boolean {
    const res = this.db.prepare('DELETE FROM canary_experiments WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  recordSample(input: {
    experimentId: string;
    arm: CanaryArm;
    sessionId?: string | null;
    verifyPassed: boolean | null;
    durationMs: number;
    estimatedUsd: number;
  }): CanarySample {
    const id = uid('csmp');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO canary_samples (id, experiment_id, arm, session_id, verify_passed, duration_ms, estimated_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.experimentId,
        input.arm,
        input.sessionId ?? null,
        input.verifyPassed === null ? null : input.verifyPassed ? 1 : 0,
        Math.max(0, Math.round(input.durationMs)),
        Math.max(0, Number(input.estimatedUsd)),
        ts
      );
    return mapSample(
      this.db.prepare('SELECT * FROM canary_samples WHERE id = ?').get(id) as Record<string, unknown>
    );
  }

  listSamples(experimentId: string, limit = 500): CanarySample[] {
    const rows = this.db
      .prepare('SELECT * FROM canary_samples WHERE experiment_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(experimentId, Math.min(2000, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapSample);
  }
}

import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse } from '../utils/ids.js';

export interface EvalCaseAssertions {
  regexMatch?: string[];
  regexForbid?: string[];
  jsonKeys?: string[];
  verifyCommand?: string;
  maxLatencyMs?: number;
  maxUsd?: number;
}

export interface EvalCaseSpec {
  id: string;
  name: string;
  prompt: string;
  repoDir?: string;
  skillIds?: string[];
  assertions?: EvalCaseAssertions;
}

export interface EvalCandidateSpec {
  id: string;
  label: string;
  providerId: string;
  model?: string;
  skillIds?: string[];
  systemPrefix?: string;
}

export interface EvalRubricDimension {
  id: string;
  name: string;
  weight: number;
  criteria: string;
}

export interface EvalSuiteRecord {
  id: string;
  name: string;
  description: string;
  source: 'manual' | 'repo_config';
  repoDir: string | null;
  cases: EvalCaseSpec[];
  candidates: EvalCandidateSpec[];
  rubric: EvalRubricDimension[];
  judgeProviderId: string | null;
  judgeModel: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EvalCandidateSummary {
  candidateId: string;
  label: string;
  providerId: string;
  model: string;
  totalCases: number;
  passedCases: number;
  passRatePct: number;
  avgDeterministicScore: number;
  avgJudgeScore: number | null;
  avgFinalScore: number;
  p95LatencyMs: number;
  totalEstimatedUsd: number;
}

export interface EvalRunSummary {
  candidates: EvalCandidateSummary[];
  paretoFrontier: string[];
  overallPassRatePct: number;
}

export interface EvalRunRecord {
  id: string;
  suiteId: string;
  suiteName: string;
  status: 'running' | 'completed' | 'failed';
  totalTasks: number;
  completedTasks: number;
  summary: EvalRunSummary;
  startedAt: string;
  finishedAt: string | null;
}

export interface EvalCaseResultRecord {
  id: string;
  runId: string;
  caseId: string;
  candidateId: string;
  providerId: string;
  model: string;
  passed: boolean;
  deterministicScore: number;
  judgeScore: number | null;
  finalScore: number;
  latencyMs: number;
  estimatedUsd: number;
  assertions: Array<{ kind: string; ok: boolean; detail: string }>;
  judgeDetails: { dimensions?: Array<{ id: string; score: number; reason: string }>; overallReason?: string } | null;
  outputExcerpt: string;
  error: string | null;
  createdAt: string;
}

const EVALS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS eval_suites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  repo_dir TEXT,
  cases_json TEXT NOT NULL DEFAULT '[]',
  candidates_json TEXT NOT NULL DEFAULT '[]',
  rubric_json TEXT NOT NULL DEFAULT '[]',
  judge_provider_id TEXT,
  judge_model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  suite_id TEXT NOT NULL,
  suite_name TEXT NOT NULL,
  status TEXT NOT NULL,
  total_tasks INTEGER NOT NULL,
  completed_tasks INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  FOREIGN KEY (suite_id) REFERENCES eval_suites(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS eval_case_results (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  passed INTEGER NOT NULL DEFAULT 0,
  deterministic_score REAL NOT NULL DEFAULT 0,
  judge_score REAL,
  final_score REAL NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  estimated_usd REAL NOT NULL DEFAULT 0,
  assertions_json TEXT NOT NULL DEFAULT '[]',
  judge_details_json TEXT,
  output_excerpt TEXT NOT NULL DEFAULT '',
  error TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES eval_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_eval_runs_started ON eval_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_results_run ON eval_case_results(run_id, candidate_id);
`;

function mapSuite(r: Record<string, unknown>): EvalSuiteRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ''),
    source: r.source === 'repo_config' ? 'repo_config' : 'manual',
    repoDir: r.repo_dir ? String(r.repo_dir) : null,
    cases: safeJsonParse<EvalCaseSpec[]>(r.cases_json as string, []),
    candidates: safeJsonParse<EvalCandidateSpec[]>(r.candidates_json as string, []),
    rubric: safeJsonParse<EvalRubricDimension[]>(r.rubric_json as string, []),
    judgeProviderId: r.judge_provider_id ? String(r.judge_provider_id) : null,
    judgeModel: r.judge_model ? String(r.judge_model) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapRun(r: Record<string, unknown>): EvalRunRecord {
  return {
    id: String(r.id),
    suiteId: String(r.suite_id),
    suiteName: String(r.suite_name),
    status: (r.status as EvalRunRecord['status']) || 'running',
    totalTasks: Number(r.total_tasks ?? 0),
    completedTasks: Number(r.completed_tasks ?? 0),
    summary: safeJsonParse<EvalRunSummary>(r.summary_json as string, {
      candidates: [],
      paretoFrontier: [],
      overallPassRatePct: 0,
    }),
    startedAt: String(r.started_at),
    finishedAt: r.finished_at ? String(r.finished_at) : null,
  };
}

function mapResult(r: Record<string, unknown>): EvalCaseResultRecord {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    caseId: String(r.case_id),
    candidateId: String(r.candidate_id),
    providerId: String(r.provider_id),
    model: String(r.model ?? ''),
    passed: Boolean(r.passed),
    deterministicScore: Number(r.deterministic_score ?? 0),
    judgeScore: r.judge_score == null ? null : Number(r.judge_score),
    finalScore: Number(r.final_score ?? 0),
    latencyMs: Number(r.latency_ms ?? 0),
    estimatedUsd: Number(r.estimated_usd ?? 0),
    assertions: safeJsonParse<Array<{ kind: string; ok: boolean; detail: string }>>(r.assertions_json as string, []),
    judgeDetails: r.judge_details_json ? safeJsonParse(r.judge_details_json as string, null) : null,
    outputExcerpt: String(r.output_excerpt ?? ''),
    error: r.error ? String(r.error) : null,
    createdAt: String(r.created_at),
  };
}

export class EvalsRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(EVALS_SCHEMA_SQL);
  }

  listSuites(): EvalSuiteRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM eval_suites ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapSuite);
  }

  getSuite(id: string): EvalSuiteRecord | null {
    const row = this.db.prepare('SELECT * FROM eval_suites WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapSuite(row) : null;
  }

  upsertSuite(s: EvalSuiteRecord): EvalSuiteRecord {
    this.db
      .prepare(
        `INSERT INTO eval_suites (
          id, name, description, source, repo_dir, cases_json, candidates_json,
          rubric_json, judge_provider_id, judge_model, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          source = excluded.source,
          repo_dir = excluded.repo_dir,
          cases_json = excluded.cases_json,
          candidates_json = excluded.candidates_json,
          rubric_json = excluded.rubric_json,
          judge_provider_id = excluded.judge_provider_id,
          judge_model = excluded.judge_model,
          updated_at = excluded.updated_at`
      )
      .run(
        s.id,
        s.name,
        s.description,
        s.source,
        s.repoDir,
        JSON.stringify(s.cases),
        JSON.stringify(s.candidates),
        JSON.stringify(s.rubric),
        s.judgeProviderId,
        s.judgeModel,
        s.createdAt,
        s.updatedAt
      );
    return this.getSuite(s.id)!;
  }

  deleteSuite(id: string): boolean {
    const res = this.db.prepare('DELETE FROM eval_suites WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  upsertRun(run: EvalRunRecord): EvalRunRecord {
    this.db
      .prepare(
        `INSERT INTO eval_runs (
          id, suite_id, suite_name, status, total_tasks, completed_tasks, summary_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          completed_tasks = excluded.completed_tasks,
          summary_json = excluded.summary_json,
          finished_at = excluded.finished_at`
      )
      .run(
        run.id,
        run.suiteId,
        run.suiteName,
        run.status,
        run.totalTasks,
        run.completedTasks,
        JSON.stringify(run.summary),
        run.startedAt,
        run.finishedAt
      );
    return this.getRun(run.id)!;
  }

  getRun(id: string): EvalRunRecord | null {
    const row = this.db.prepare('SELECT * FROM eval_runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapRun(row) : null;
  }

  listRuns(limit = 30): EvalRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM eval_runs ORDER BY started_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }

  insertCaseResult(res: EvalCaseResultRecord): void {
    this.db
      .prepare(
        `INSERT INTO eval_case_results (
          id, run_id, case_id, candidate_id, provider_id, model, passed,
          deterministic_score, judge_score, final_score, latency_ms, estimated_usd,
          assertions_json, judge_details_json, output_excerpt, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        res.id,
        res.runId,
        res.caseId,
        res.candidateId,
        res.providerId,
        res.model,
        res.passed ? 1 : 0,
        res.deterministicScore,
        res.judgeScore,
        res.finalScore,
        res.latencyMs,
        res.estimatedUsd,
        JSON.stringify(res.assertions),
        res.judgeDetails ? JSON.stringify(res.judgeDetails) : null,
        res.outputExcerpt,
        res.error,
        res.createdAt
      );
  }

  listCaseResults(runId: string): EvalCaseResultRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM eval_case_results WHERE run_id = ? ORDER BY created_at ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map(mapResult);
  }
}

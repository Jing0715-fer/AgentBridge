import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse } from '../utils/ids.js';

export type WorkflowRunStatus = 'running' | 'awaiting_gate' | 'completed' | 'failed' | 'aborted';
export type WorkflowStageGate = 'none' | 'plan_approval' | 'verify_green' | 'manual_confirm';
export type WorkflowStageStatus = 'pending' | 'running' | 'awaiting_gate' | 'passed' | 'failed' | 'skipped';

export interface WorkflowRunRecord {
  id: string;
  workflowId: string;
  workflowName: string;
  sessionId: string;
  repoDir: string | null;
  status: WorkflowRunStatus;
  currentStageIndex: number;
  totalStages: number;
  inputPrompt: string;
  context: Record<string, unknown>;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface WorkflowStageRunRecord {
  id: string;
  runId: string;
  stageIndex: number;
  stageId: string;
  stageName: string;
  agentId: string;
  resolvedProvider: string | null;
  skillIds: string[];
  gate: WorkflowStageGate;
  status: WorkflowStageStatus;
  attempts: number;
  outputSummary: string | null;
  gateEvidence: Record<string, unknown> | null;
  startedAt: string | null;
  finishedAt: string | null;
}

const WORKFLOWS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  session_id TEXT NOT NULL,
  repo_dir TEXT,
  status TEXT NOT NULL,
  current_stage_index INTEGER NOT NULL DEFAULT 0,
  total_stages INTEGER NOT NULL,
  input_prompt TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS workflow_stage_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  stage_index INTEGER NOT NULL,
  stage_id TEXT NOT NULL,
  stage_name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  resolved_provider TEXT,
  skill_ids_json TEXT NOT NULL DEFAULT '[]',
  gate TEXT NOT NULL DEFAULT 'none',
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  output_summary TEXT,
  gate_evidence_json TEXT,
  started_at TEXT,
  finished_at TEXT,
  FOREIGN KEY (run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_wf_runs_created ON workflow_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wf_stages_run ON workflow_stage_runs(run_id, stage_index ASC);
`;

function mapRun(r: Record<string, unknown>): WorkflowRunRecord {
  return {
    id: String(r.id),
    workflowId: String(r.workflow_id),
    workflowName: String(r.workflow_name),
    sessionId: String(r.session_id),
    repoDir: r.repo_dir ? String(r.repo_dir) : null,
    status: String(r.status) as WorkflowRunStatus,
    currentStageIndex: Number(r.current_stage_index ?? 0),
    totalStages: Number(r.total_stages ?? 0),
    inputPrompt: String(r.input_prompt ?? ''),
    context: safeJsonParse<Record<string, unknown>>(r.context_json as string, {}),
    error: r.error ? String(r.error) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    finishedAt: r.finished_at ? String(r.finished_at) : null,
  };
}

function mapStage(r: Record<string, unknown>): WorkflowStageRunRecord {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    stageIndex: Number(r.stage_index ?? 0),
    stageId: String(r.stage_id),
    stageName: String(r.stage_name),
    agentId: String(r.agent_id),
    resolvedProvider: r.resolved_provider ? String(r.resolved_provider) : null,
    skillIds: safeJsonParse<string[]>(r.skill_ids_json as string, []),
    gate: String(r.gate || 'none') as WorkflowStageGate,
    status: String(r.status || 'pending') as WorkflowStageStatus,
    attempts: Number(r.attempts ?? 0),
    outputSummary: r.output_summary ? String(r.output_summary) : null,
    gateEvidence: r.gate_evidence_json
      ? safeJsonParse<Record<string, unknown> | null>(r.gate_evidence_json as string, null)
      : null,
    startedAt: r.started_at ? String(r.started_at) : null,
    finishedAt: r.finished_at ? String(r.finished_at) : null,
  };
}

export class WorkflowsRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(WORKFLOWS_SCHEMA_SQL);
  }

  upsertRun(run: WorkflowRunRecord): WorkflowRunRecord {
    this.db
      .prepare(
        `INSERT INTO workflow_runs (
          id, workflow_id, workflow_name, session_id, repo_dir, status,
          current_stage_index, total_stages, input_prompt, context_json,
          error, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          current_stage_index = excluded.current_stage_index,
          context_json = excluded.context_json,
          error = excluded.error,
          updated_at = excluded.updated_at,
          finished_at = excluded.finished_at`
      )
      .run(
        run.id,
        run.workflowId,
        run.workflowName,
        run.sessionId,
        run.repoDir,
        run.status,
        run.currentStageIndex,
        run.totalStages,
        run.inputPrompt,
        JSON.stringify(run.context || {}),
        run.error,
        run.createdAt,
        run.updatedAt,
        run.finishedAt
      );
    return this.getRun(run.id)!;
  }

  getRun(id: string): WorkflowRunRecord | null {
    const row = this.db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapRun(row) : null;
  }

  listRuns(limit = 30): WorkflowRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM workflow_runs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }

  upsertStageRun(stage: WorkflowStageRunRecord): WorkflowStageRunRecord {
    this.db
      .prepare(
        `INSERT INTO workflow_stage_runs (
          id, run_id, stage_index, stage_id, stage_name, agent_id, resolved_provider,
          skill_ids_json, gate, status, attempts, output_summary, gate_evidence_json,
          started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          agent_id = excluded.agent_id,
          resolved_provider = excluded.resolved_provider,
          status = excluded.status,
          attempts = excluded.attempts,
          output_summary = excluded.output_summary,
          gate_evidence_json = excluded.gate_evidence_json,
          started_at = excluded.started_at,
          finished_at = excluded.finished_at`
      )
      .run(
        stage.id,
        stage.runId,
        stage.stageIndex,
        stage.stageId,
        stage.stageName,
        stage.agentId,
        stage.resolvedProvider,
        JSON.stringify(stage.skillIds || []),
        stage.gate,
        stage.status,
        stage.attempts,
        stage.outputSummary,
        stage.gateEvidence ? JSON.stringify(stage.gateEvidence) : null,
        stage.startedAt,
        stage.finishedAt
      );
    const row = this.db.prepare('SELECT * FROM workflow_stage_runs WHERE id = ?').get(stage.id) as Record<
      string,
      unknown
    >;
    return mapStage(row);
  }

  listStageRuns(runId: string): WorkflowStageRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM workflow_stage_runs WHERE run_id = ? ORDER BY stage_index ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map(mapStage);
  }
}

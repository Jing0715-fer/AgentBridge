import type { DatabaseSync } from 'node:sqlite';
import { nowIso, safeJsonParse } from '../utils/ids.js';

export type ScheduledJobType =
  | 'ops.backup_verify'
  | 'ops.db_vacuum'
  | 'ops.webhook_replay_failed'
  | 'ops.doctor_digest'
  | 'session.run'
  | 'workflow.run'
  | 'eval.run'
  | 'flywheel.overnight';

export type ScheduleKind = 'cron' | 'interval';
export type MisfirePolicy = 'skip' | 'run_once';
export type ScheduleSource = 'manual' | 'repo_config';
export type ScheduleTriggerSource = 'cron' | 'interval' | 'manual' | 'misfire';
export type ScheduledRunStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped_budget'
  | 'skipped_unchanged'
  | 'skipped_locked'
  | 'skipped_doctor';

export interface ScheduledJob {
  id: string;
  name: string;
  enabled: boolean;
  source: ScheduleSource;
  repoDir: string | null;
  jobType: ScheduledJobType;
  scheduleKind: ScheduleKind;
  cronExpr: string | null;
  intervalMs: number | null;
  timezone: string;
  misfirePolicy: MisfirePolicy;
  onlyWhenRepoChanged: boolean;
  lastSeenCommit: string | null;
  maxDailyUsd: number | null;
  requireDoctorOk: boolean;
  maxConsecutiveFailures: number;
  consecutiveFailures: number;
  payload: Record<string, unknown>;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: Exclude<ScheduledRunStatus, 'running'> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledJobRun {
  id: string;
  jobId: string;
  triggerSource: ScheduleTriggerSource;
  status: ScheduledRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  sessionId: string | null;
  estimatedUsd: number;
  repoCommit: string | null;
  summary: string | null;
  error: string | null;
}

const MAX_RUNS_PER_JOB = 200;

export const SCHEDULES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'manual',
  repo_dir TEXT,
  job_type TEXT NOT NULL,
  schedule_kind TEXT NOT NULL,
  cron_expr TEXT,
  interval_ms INTEGER,
  timezone TEXT NOT NULL DEFAULT 'local',
  misfire_policy TEXT NOT NULL DEFAULT 'skip',
  only_when_repo_changed INTEGER NOT NULL DEFAULT 0,
  last_seen_commit TEXT,
  max_daily_usd REAL,
  require_doctor_ok INTEGER NOT NULL DEFAULT 0,
  max_consecutive_failures INTEGER NOT NULL DEFAULT 3,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}',
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_job_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  trigger_source TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  session_id TEXT,
  estimated_usd REAL NOT NULL DEFAULT 0,
  repo_commit TEXT,
  summary TEXT,
  error TEXT,
  FOREIGN KEY (job_id) REFERENCES scheduled_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sched_runs_job_started ON scheduled_job_runs(job_id, started_at DESC);
`;

export class SchedulesRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(SCHEDULES_SCHEMA_SQL);
  }

  private mapJob(r: Record<string, unknown>): ScheduledJob {
    return {
      id: String(r.id),
      name: String(r.name),
      enabled: Boolean(r.enabled),
      source: r.source === 'repo_config' ? 'repo_config' : 'manual',
      repoDir: r.repo_dir ? String(r.repo_dir) : null,
      jobType: String(r.job_type) as ScheduledJobType,
      scheduleKind: r.schedule_kind === 'interval' ? 'interval' : 'cron',
      cronExpr: r.cron_expr ? String(r.cron_expr) : null,
      intervalMs: r.interval_ms != null ? Number(r.interval_ms) : null,
      timezone: String(r.timezone || 'local'),
      misfirePolicy: r.misfire_policy === 'run_once' ? 'run_once' : 'skip',
      onlyWhenRepoChanged: Boolean(r.only_when_repo_changed),
      lastSeenCommit: r.last_seen_commit ? String(r.last_seen_commit) : null,
      maxDailyUsd: r.max_daily_usd != null ? Number(r.max_daily_usd) : null,
      requireDoctorOk: Boolean(r.require_doctor_ok),
      maxConsecutiveFailures: Math.max(1, Number(r.max_consecutive_failures || 3)),
      consecutiveFailures: Math.max(0, Number(r.consecutive_failures || 0)),
      payload: safeJsonParse<Record<string, unknown>>(r.payload_json as string, {}),
      nextRunAt: r.next_run_at ? String(r.next_run_at) : null,
      lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
      lastStatus: r.last_status ? (String(r.last_status) as ScheduledJob['lastStatus']) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapRun(r: Record<string, unknown>): ScheduledJobRun {
    return {
      id: String(r.id),
      jobId: String(r.job_id),
      triggerSource: String(r.trigger_source) as ScheduleTriggerSource,
      status: String(r.status) as ScheduledRunStatus,
      startedAt: String(r.started_at),
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      durationMs: r.duration_ms != null ? Number(r.duration_ms) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      estimatedUsd: Number(r.estimated_usd || 0),
      repoCommit: r.repo_commit ? String(r.repo_commit) : null,
      summary: r.summary != null ? String(r.summary) : null,
      error: r.error != null ? String(r.error) : null,
    };
  }

  listJobs(opts: { enabledOnly?: boolean; source?: ScheduleSource; repoDir?: string } = {}): ScheduledJob[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.enabledOnly) where.push('enabled = 1');
    if (opts.source) {
      where.push('source = ?');
      params.push(opts.source);
    }
    if (opts.repoDir) {
      where.push('LOWER(repo_dir) = LOWER(?)');
      params.push(opts.repoDir);
    }
    const sql = `SELECT * FROM scheduled_jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  getJob(id: string): ScheduledJob | null {
    const row = this.db.prepare('SELECT * FROM scheduled_jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapJob(row) : null;
  }

  upsertJob(job: ScheduledJob): ScheduledJob {
    const ts = job.updatedAt || nowIso();
    this.db
      .prepare(
        `INSERT INTO scheduled_jobs(
          id, name, enabled, source, repo_dir, job_type, schedule_kind, cron_expr, interval_ms,
          timezone, misfire_policy, only_when_repo_changed, last_seen_commit, max_daily_usd,
          require_doctor_ok, max_consecutive_failures, consecutive_failures, payload_json,
          next_run_at, last_run_at, last_status, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          enabled = excluded.enabled,
          source = excluded.source,
          repo_dir = excluded.repo_dir,
          job_type = excluded.job_type,
          schedule_kind = excluded.schedule_kind,
          cron_expr = excluded.cron_expr,
          interval_ms = excluded.interval_ms,
          timezone = excluded.timezone,
          misfire_policy = excluded.misfire_policy,
          only_when_repo_changed = excluded.only_when_repo_changed,
          last_seen_commit = excluded.last_seen_commit,
          max_daily_usd = excluded.max_daily_usd,
          require_doctor_ok = excluded.require_doctor_ok,
          max_consecutive_failures = excluded.max_consecutive_failures,
          consecutive_failures = excluded.consecutive_failures,
          payload_json = excluded.payload_json,
          next_run_at = excluded.next_run_at,
          last_run_at = excluded.last_run_at,
          last_status = excluded.last_status,
          updated_at = excluded.updated_at`
      )
      .run(
        job.id,
        job.name,
        job.enabled ? 1 : 0,
        job.source,
        job.repoDir,
        job.jobType,
        job.scheduleKind,
        job.cronExpr,
        job.intervalMs,
        job.timezone || 'local',
        job.misfirePolicy || 'skip',
        job.onlyWhenRepoChanged ? 1 : 0,
        job.lastSeenCommit,
        job.maxDailyUsd,
        job.requireDoctorOk ? 1 : 0,
        job.maxConsecutiveFailures,
        job.consecutiveFailures,
        JSON.stringify(job.payload || {}),
        job.nextRunAt,
        job.lastRunAt,
        job.lastStatus,
        job.createdAt,
        ts
      );
    return { ...job, updatedAt: ts };
  }

  deleteJob(id: string): boolean {
    const res = this.db.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  listDueJobs(atIso: string): ScheduledJob[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM scheduled_jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC'
      )
      .all(atIso) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  insertRun(run: ScheduledJobRun): ScheduledJobRun {
    this.db
      .prepare(
        `INSERT INTO scheduled_job_runs(
          id, job_id, trigger_source, status, started_at, finished_at, duration_ms,
          session_id, estimated_usd, repo_commit, summary, error
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.jobId,
        run.triggerSource,
        run.status,
        run.startedAt,
        run.finishedAt,
        run.durationMs,
        run.sessionId,
        run.estimatedUsd,
        run.repoCommit,
        run.summary,
        run.error
      );
    // Rolling retention: cap at 200 runs per job
    this.db
      .prepare(
        `DELETE FROM scheduled_job_runs
         WHERE job_id = ? AND id NOT IN (
           SELECT id FROM scheduled_job_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ?
         )`
      )
      .run(run.jobId, run.jobId, MAX_RUNS_PER_JOB);
    return run;
  }

  updateRun(runId: string, patch: Partial<ScheduledJobRun>): ScheduledJobRun | null {
    const existing = this.db.prepare('SELECT * FROM scheduled_job_runs WHERE id = ?').get(runId) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return null;
    const merged: ScheduledJobRun = { ...this.mapRun(existing), ...patch };
    this.db
      .prepare(
        `UPDATE scheduled_job_runs SET
          status = ?, finished_at = ?, duration_ms = ?, session_id = ?,
          estimated_usd = ?, repo_commit = ?, summary = ?, error = ?
         WHERE id = ?`
      )
      .run(
        merged.status,
        merged.finishedAt,
        merged.durationMs,
        merged.sessionId,
        merged.estimatedUsd,
        merged.repoCommit,
        merged.summary,
        merged.error,
        runId
      );
    return merged;
  }

  listRuns(jobId: string, limit = 30): ScheduledJobRun[] {
    const safeLimit = Math.min(Math.max(limit, 1), MAX_RUNS_PER_JOB);
    const rows = this.db
      .prepare('SELECT * FROM scheduled_job_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(jobId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRun(r));
  }

  listRecentRuns(sinceIso: string, limit = 200): ScheduledJobRun[] {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const rows = this.db
      .prepare('SELECT * FROM scheduled_job_runs WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?')
      .all(sinceIso, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRun(r));
  }

  healStaleRunningRuns(): number {
    const ts = nowIso();
    const res = this.db
      .prepare(
        "UPDATE scheduled_job_runs SET status = 'failed', finished_at = ?, error = COALESCE(error, '服务端重启中断') WHERE status = 'running'"
      )
      .run(ts);
    return Number(res.changes || 0);
  }

  getSummaryCounts(): { total: number; enabled: number; pausedByBreaker: number } {
    const jobs = this.listJobs();
    const total = jobs.length;
    const enabled = jobs.filter((j) => j.enabled).length;
    const pausedByBreaker = jobs.filter(
      (j) => !j.enabled && j.consecutiveFailures >= j.maxConsecutiveFailures
    ).length;
    return { total, enabled, pausedByBreaker };
  }
}

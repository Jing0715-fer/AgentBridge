import type { DatabaseSync } from 'node:sqlite';
import { scanAndRedactText } from '../security/dlp-redactor.js';
import { checkWorkspaceAcl, type AuthActor } from '../security/rbac.js';
import { nowIso, safeJsonParse, uid } from '../utils/ids.js';

export type WorkerStatus = 'online' | 'busy' | 'offline';
export type WorkerJobStatus = 'queued' | 'leased' | 'succeeded' | 'failed' | 'expired';

export interface RemoteWorker {
  id: string;
  name: string;
  actorId: string;
  tags: string[];
  capabilities: Record<string, unknown>;
  status: WorkerStatus;
  lastHeartbeatAt: string;
  createdAt: string;
}

export interface WorkerJob {
  id: string;
  sessionId: string | null;
  requiredTags: string[];
  repoDir: string;
  command: string;
  sandboxPolicy: Record<string, unknown>;
  status: WorkerJobStatus;
  assignedWorkerId: string | null;
  leaseExpiresAt: string | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  createdAt: string;
  updatedAt: string;
}

const WORKERS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS remote_workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'online',
  last_heartbeat_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  required_tags_json TEXT NOT NULL DEFAULT '[]',
  repo_dir TEXT NOT NULL,
  command TEXT NOT NULL,
  sandbox_policy_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  assigned_worker_id TEXT,
  lease_expires_at TEXT,
  exit_code INTEGER,
  stdout TEXT NOT NULL DEFAULT '',
  stderr TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_status ON worker_jobs(status, created_at);
`;

function mapWorker(r: Record<string, unknown>): RemoteWorker {
  return {
    id: String(r.id),
    name: String(r.name),
    actorId: String(r.actor_id),
    tags: safeJsonParse<string[]>(String(r.tags_json || '[]'), []),
    capabilities: safeJsonParse<Record<string, unknown>>(String(r.capabilities_json || '{}'), {}),
    status: String(r.status) as WorkerStatus,
    lastHeartbeatAt: String(r.last_heartbeat_at),
    createdAt: String(r.created_at),
  };
}

function mapJob(r: Record<string, unknown>): WorkerJob {
  return {
    id: String(r.id),
    sessionId: r.session_id ? String(r.session_id) : null,
    requiredTags: safeJsonParse<string[]>(String(r.required_tags_json || '[]'), []),
    repoDir: String(r.repo_dir),
    command: String(r.command),
    sandboxPolicy: safeJsonParse<Record<string, unknown>>(String(r.sandbox_policy_json || '{}'), {}),
    status: String(r.status) as WorkerJobStatus,
    assignedWorkerId: r.assigned_worker_id ? String(r.assigned_worker_id) : null,
    leaseExpiresAt: r.lease_expires_at ? String(r.lease_expires_at) : null,
    exitCode: r.exit_code === null || r.exit_code === undefined ? null : Number(r.exit_code),
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    durationMs: Number(r.duration_ms ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function normalizeTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))].slice(0, 16);
}

export class WorkersRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(WORKERS_SCHEMA_SQL);
  }

  registerWorker(input: {
    id?: string;
    name: string;
    actorId: string;
    tags?: string[];
    capabilities?: Record<string, unknown>;
  }): RemoteWorker {
    const id = input.id?.trim() || uid('wrk');
    const ts = nowIso();
    const tags = normalizeTags(input.tags);
    this.db
      .prepare(
        `INSERT INTO remote_workers (id, name, actor_id, tags_json, capabilities_json, status, last_heartbeat_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'online', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           actor_id = excluded.actor_id,
           tags_json = excluded.tags_json,
           capabilities_json = excluded.capabilities_json,
           status = 'online',
           last_heartbeat_at = excluded.last_heartbeat_at`
      )
      .run(id, input.name.trim() || id, input.actorId, JSON.stringify(tags), JSON.stringify(input.capabilities || {}), ts, ts);
    return this.getWorker(id)!;
  }

  getWorker(id: string): RemoteWorker | null {
    const row = this.db.prepare('SELECT * FROM remote_workers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapWorker(row) : null;
  }

  listWorkers(): RemoteWorker[] {
    const rows = this.db.prepare('SELECT * FROM remote_workers ORDER BY last_heartbeat_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map(mapWorker);
  }

  heartbeat(workerId: string, status: WorkerStatus = 'online'): RemoteWorker | null {
    const ts = nowIso();
    this.db
      .prepare('UPDATE remote_workers SET status = ?, last_heartbeat_at = ? WHERE id = ?')
      .run(status, ts, workerId);
    return this.getWorker(workerId);
  }

  enqueueJob(input: {
    sessionId?: string | null;
    requiredTags?: string[];
    repoDir: string;
    command: string;
    sandboxPolicy?: Record<string, unknown>;
  }): WorkerJob {
    const id = uid('wjob');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO worker_jobs (
           id, session_id, required_tags_json, repo_dir, command, sandbox_policy_json,
           status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`
      )
      .run(
        id,
        input.sessionId ?? null,
        JSON.stringify(normalizeTags(input.requiredTags)),
        input.repoDir,
        input.command,
        JSON.stringify(input.sandboxPolicy || {}),
        ts,
        ts
      );
    return this.getJob(id)!;
  }

  getJob(id: string): WorkerJob | null {
    const row = this.db.prepare('SELECT * FROM worker_jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapJob(row) : null;
  }

  listJobs(limit = 50): WorkerJob[] {
    const rows = this.db
      .prepare('SELECT * FROM worker_jobs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapJob);
  }

  /**
   * Atomically claims the oldest queued job whose requiredTags are satisfied by worker.tags
   * and whose repoDir passes the claiming actor's Workspace ACL.
   */
  claimNextJob(workerId: string, actor: AuthActor, leaseSec = 120): WorkerJob | null {
    const worker = this.getWorker(workerId);
    if (!worker) return null;
    const workerTags = new Set(worker.tags);
    const queued = this.db
      .prepare("SELECT * FROM worker_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 50")
      .all() as Array<Record<string, unknown>>;

    for (const row of queued) {
      const job = mapJob(row);
      const tagsMatch = job.requiredTags.every((t) => workerTags.has(t));
      if (!tagsMatch) continue;
      const acl = checkWorkspaceAcl(actor, job.repoDir);
      if (!acl.ok) continue;

      const ts = nowIso();
      const leaseExpiresAt = new Date(Date.now() + Math.max(10, leaseSec) * 1000).toISOString();
      const res = this.db
        .prepare(
          `UPDATE worker_jobs
           SET status = 'leased', assigned_worker_id = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'queued'`
        )
        .run(workerId, leaseExpiresAt, ts, job.id);
      if (Number(res.changes) > 0) {
        this.heartbeat(workerId, 'busy');
        return this.getJob(job.id);
      }
    }
    return null;
  }

  completeJob(
    workerId: string,
    jobId: string,
    result: { ok: boolean; exitCode: number; stdout?: string; stderr?: string; durationMs?: number }
  ): WorkerJob | null {
    const job = this.getJob(jobId);
    if (!job || job.assignedWorkerId !== workerId || job.status !== 'leased') return null;
    const ts = nowIso();
    const safeOut = scanAndRedactText(String(result.stdout || '').slice(0, 32_000), {
      mode: 'redact',
      redactPii: true,
      skipLoopbackLlm: false,
    }).text;
    const safeErr = scanAndRedactText(String(result.stderr || '').slice(0, 16_000), {
      mode: 'redact',
      redactPii: true,
      skipLoopbackLlm: false,
    }).text;
    this.db
      .prepare(
        `UPDATE worker_jobs
         SET status = ?, exit_code = ?, stdout = ?, stderr = ?, duration_ms = ?, updated_at = ?
         WHERE id = ? AND assigned_worker_id = ?`
      )
      .run(
        result.ok ? 'succeeded' : 'failed',
        Math.round(result.exitCode),
        safeOut,
        safeErr,
        Math.max(0, Math.round(Number(result.durationMs || 0))),
        ts,
        jobId,
        workerId
      );
    this.heartbeat(workerId, 'online');
    return this.getJob(jobId);
  }

  reapExpiredLeases(nowMs = Date.now(), workerStaleSec = 45): { requeuedJobs: number; offlinedWorkers: number } {
    const nowIsoStr = new Date(nowMs).toISOString();
    const staleBefore = new Date(nowMs - workerStaleSec * 1000).toISOString();
    const offRes = this.db
      .prepare("UPDATE remote_workers SET status = 'offline' WHERE status != 'offline' AND last_heartbeat_at < ?")
      .run(staleBefore);
    const jobRes = this.db
      .prepare(
        `UPDATE worker_jobs
         SET status = 'queued', assigned_worker_id = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`
      )
      .run(nowIsoStr, nowIsoStr);
    return {
      requeuedJobs: Number(jobRes.changes || 0),
      offlinedWorkers: Number(offRes.changes || 0),
    };
  }
}

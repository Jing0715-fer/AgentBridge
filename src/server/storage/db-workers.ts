import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { scanAndRedactText } from '../security/dlp-redactor.js';
import { checkWorkspaceAcl, type AuthActor } from '../security/rbac.js';
import { nowIso, safeJsonParse, uid } from '../utils/ids.js';

export type WorkerStatus = 'online' | 'busy' | 'offline';
export type WorkerJobStatus = 'queued' | 'leased' | 'succeeded' | 'failed' | 'expired';
export type WorkerTrustTier = 'restricted' | 'standard' | 'trusted';

const TRUST_RANK: Record<WorkerTrustTier, number> = {
  restricted: 0,
  standard: 1,
  trusted: 2,
};

export interface RemoteWorker {
  id: string;
  name: string;
  actorId: string;
  tags: string[];
  capabilities: Record<string, unknown>;
  trustTier: WorkerTrustTier;
  taints: string[];
  hasSigningSecret: boolean;
  signingSecretHash: string;
  status: WorkerStatus;
  lastHeartbeatAt: string;
  createdAt: string;
}

export interface WorkerJob {
  id: string;
  sessionId: string | null;
  requiredTags: string[];
  requiredTrustTier: WorkerTrustTier;
  tolerations: string[];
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

export interface WorkerJobLogEntry {
  id: number;
  jobId: string;
  stream: 'stdout' | 'stderr';
  chunk: string;
  createdAt: string;
}

const WORKERS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS remote_workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  trust_tier TEXT NOT NULL DEFAULT 'standard',
  taints_json TEXT NOT NULL DEFAULT '[]',
  signing_secret TEXT NOT NULL DEFAULT '',
  signing_secret_hash TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'online',
  last_heartbeat_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  required_tags_json TEXT NOT NULL DEFAULT '[]',
  required_trust_tier TEXT NOT NULL DEFAULT 'standard',
  tolerations_json TEXT NOT NULL DEFAULT '[]',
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

CREATE TABLE IF NOT EXISTS worker_job_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  stream TEXT NOT NULL DEFAULT 'stdout',
  chunk TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_job_logs_job ON worker_job_logs(job_id, id);
`;

function parseTrustTier(raw: unknown): WorkerTrustTier {
  const v = String(raw || 'standard').trim().toLowerCase();
  if (v === 'restricted' || v === 'trusted') return v;
  return 'standard';
}

function normalizeTokens(items?: string[]): string[] {
  if (!Array.isArray(items)) return [];
  return [...new Set(items.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))].slice(0, 16);
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeWorkerHmacSignature(secret: string, timestampSec: string, rawBody: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`, 'utf8').digest('hex');
}

function mapWorker(r: Record<string, unknown>): RemoteWorker {
  const secretHash = String(r.signing_secret_hash || '');
  return {
    id: String(r.id),
    name: String(r.name),
    actorId: String(r.actor_id),
    tags: safeJsonParse<string[]>(String(r.tags_json || '[]'), []),
    capabilities: safeJsonParse<Record<string, unknown>>(String(r.capabilities_json || '{}'), {}),
    trustTier: parseTrustTier(r.trust_tier),
    taints: safeJsonParse<string[]>(String(r.taints_json || '[]'), []),
    hasSigningSecret: Boolean(secretHash),
    signingSecretHash: secretHash,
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
    requiredTrustTier: parseTrustTier(r.required_trust_tier),
    tolerations: safeJsonParse<string[]>(String(r.tolerations_json || '[]'), []),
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

export class WorkersRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(WORKERS_SCHEMA_SQL);
    this.ensureMigrations();
  }

  private ensureMigrations(): void {
    const addCol = (table: string, col: string, defSql: string) => {
      try {
        const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === col)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
        }
      } catch {}
    };
    addCol('remote_workers', 'trust_tier', "TEXT NOT NULL DEFAULT 'standard'");
    addCol('remote_workers', 'taints_json', "TEXT NOT NULL DEFAULT '[]'");
    addCol('remote_workers', 'signing_secret', "TEXT NOT NULL DEFAULT ''");
    addCol('remote_workers', 'signing_secret_hash', "TEXT NOT NULL DEFAULT ''");
    addCol('worker_jobs', 'required_trust_tier', "TEXT NOT NULL DEFAULT 'standard'");
    addCol('worker_jobs', 'tolerations_json', "TEXT NOT NULL DEFAULT '[]'");
  }

  registerWorker(input: {
    id?: string;
    name: string;
    actorId: string;
    tags?: string[];
    capabilities?: Record<string, unknown>;
    trustTier?: WorkerTrustTier;
    taints?: string[];
    signingSecret?: string;
  }): RemoteWorker {
    const id = input.id?.trim() || uid('wrk');
    const ts = nowIso();
    const tags = normalizeTokens(input.tags);
    const taints = normalizeTokens(input.taints);
    const trustTier = parseTrustTier(input.trustTier);
    const rawSecret = String(input.signingSecret || '').trim();
    const secretHash = rawSecret ? sha256Hex(rawSecret) : '';

    this.db
      .prepare(
        `INSERT INTO remote_workers (
           id, name, actor_id, tags_json, capabilities_json, trust_tier, taints_json,
           signing_secret, signing_secret_hash, status, last_heartbeat_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           actor_id = excluded.actor_id,
           tags_json = excluded.tags_json,
           capabilities_json = excluded.capabilities_json,
           trust_tier = excluded.trust_tier,
           taints_json = excluded.taints_json,
           signing_secret = CASE WHEN excluded.signing_secret != '' THEN excluded.signing_secret ELSE remote_workers.signing_secret END,
           signing_secret_hash = CASE WHEN excluded.signing_secret_hash != '' THEN excluded.signing_secret_hash ELSE remote_workers.signing_secret_hash END,
           status = 'online',
           last_heartbeat_at = excluded.last_heartbeat_at`
      )
      .run(
        id,
        input.name.trim() || id,
        input.actorId,
        JSON.stringify(tags),
        JSON.stringify(input.capabilities || {}),
        trustTier,
        JSON.stringify(taints),
        rawSecret,
        secretHash,
        ts,
        ts
      );
    return this.getWorker(id)!;
  }

  getWorker(id: string): RemoteWorker | null {
    const row = this.db.prepare('SELECT * FROM remote_workers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapWorker(row) : null;
  }

  /**
   * M50: Verifies Worker HMAC-SHA256 request signature with ±300s anti-replay window.
   * Workers registered without a signingSecret remain backward-compatible.
   */
  verifyWorkerSignature(
    workerId: string,
    headers: { workerIdHeader?: string | null; timestampHeader?: string | null; signatureHeader?: string | null },
    rawBody: string,
    nowMs = Date.now()
  ): { ok: boolean; reason?: string } {
    const row = this.db
      .prepare('SELECT signing_secret, signing_secret_hash FROM remote_workers WHERE id = ?')
      .get(workerId) as { signing_secret?: string; signing_secret_hash?: string } | undefined;
    if (!row) return { ok: false, reason: 'Worker 不存在' };
    const secret = String(row.signing_secret || '');
    if (!secret) return { ok: true };

    const hdrId = String(headers.workerIdHeader || '').trim();
    const hdrTs = String(headers.timestampHeader || '').trim();
    const hdrSig = String(headers.signatureHeader || '').trim().toLowerCase();
    if (!hdrId || hdrId !== workerId || !hdrTs || !hdrSig) {
      return { ok: false, reason: '缺少或无效的 Worker HMAC 签名请求头 (X-AB-Worker-Id/Timestamp/Signature)' };
    }
    const tsSec = Number(hdrTs);
    if (!Number.isFinite(tsSec) || Math.abs(Math.floor(nowMs / 1000) - tsSec) > 300) {
      return { ok: false, reason: 'Worker 请求时间戳超出 ±300s 防重放窗口' };
    }
    const expected = computeWorkerHmacSignature(secret, hdrTs, rawBody);
    const a = Buffer.from(hdrSig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, reason: 'Worker HMAC-SHA256 签名校验失败' };
    }
    return { ok: true };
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
    requiredTrustTier?: WorkerTrustTier;
    tolerations?: string[];
    repoDir: string;
    command: string;
    sandboxPolicy?: Record<string, unknown>;
  }): WorkerJob {
    const id = uid('wjob');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO worker_jobs (
           id, session_id, required_tags_json, required_trust_tier, tolerations_json,
           repo_dir, command, sandbox_policy_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`
      )
      .run(
        id,
        input.sessionId ?? null,
        JSON.stringify(normalizeTokens(input.requiredTags)),
        parseTrustTier(input.requiredTrustTier),
        JSON.stringify(normalizeTokens(input.tolerations)),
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
   * Atomically claims the oldest queued job whose requiredTags, requiredTrustTier,
   * taint/toleration rules, and Workspace ACL are all satisfied by the worker.
   */
  claimNextJob(workerId: string, actor: AuthActor, leaseSec = 120): WorkerJob | null {
    const worker = this.getWorker(workerId);
    if (!worker) return null;
    const workerTags = new Set(worker.tags);
    const workerRank = TRUST_RANK[worker.trustTier];
    const queued = this.db
      .prepare("SELECT * FROM worker_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 50")
      .all() as Array<Record<string, unknown>>;

    for (const row of queued) {
      const job = mapJob(row);
      const tagsMatch = job.requiredTags.every((t) => workerTags.has(t));
      if (!tagsMatch) continue;
      if (workerRank < TRUST_RANK[job.requiredTrustTier]) continue;
      const tolerationSet = new Set(job.tolerations);
      const taintsOk =
        worker.taints.length === 0 ||
        tolerationSet.has('*') ||
        worker.taints.every((taint) => tolerationSet.has(taint));
      if (!taintsOk) continue;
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

  appendJobLog(jobId: string, stream: 'stdout' | 'stderr', rawChunk: string): WorkerJobLogEntry | null {
    const job = this.getJob(jobId);
    if (!job) return null;
    const safeChunk = scanAndRedactText(String(rawChunk || '').slice(0, 16_000), {
      mode: 'redact',
      redactPii: true,
      skipLoopbackLlm: false,
    }).text;
    const ts = nowIso();
    const res = this.db
      .prepare('INSERT INTO worker_job_logs (job_id, stream, chunk, created_at) VALUES (?, ?, ?, ?)')
      .run(jobId, stream === 'stderr' ? 'stderr' : 'stdout', safeChunk, ts);
    return {
      id: Number(res.lastInsertRowid),
      jobId,
      stream: stream === 'stderr' ? 'stderr' : 'stdout',
      chunk: safeChunk,
      createdAt: ts,
    };
  }

  listJobLogs(jobId: string, afterId = 0, limit = 200): WorkerJobLogEntry[] {
    const rows = this.db
      .prepare('SELECT id, job_id, stream, chunk, created_at FROM worker_job_logs WHERE job_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
      .all(jobId, Math.max(0, Math.floor(afterId)), Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      stream: String(r.stream) === 'stderr' ? 'stderr' : 'stdout',
      chunk: String(r.chunk),
      createdAt: String(r.created_at),
    }));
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

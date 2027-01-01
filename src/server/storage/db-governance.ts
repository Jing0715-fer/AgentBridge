import type { DatabaseSync } from 'node:sqlite';
import type {
  ArenaRecord,
  BlackboardPin,
  LedgerEntry,
  StateTransition,
  VerificationRun,
  Watchdog,
  WriteProposal,
} from '../../shared/schemas.js';
import { normalizeWorkspaceKey, safeJsonParse } from '../utils/ids.js';

export class GovernanceRepo {
  constructor(private readonly db: DatabaseSync) {}

  // ==================== WRITE PROPOSALS ====================

  private mapWriteRow(r: Record<string, unknown>): WriteProposal {
    return {
      id: String(r.id),
      sessionId: r.session_id ? String(r.session_id) : null,
      messageId: r.message_id ? String(r.message_id) : null,
      requestedBy: String(r.requested_by),
      targetPath: String(r.target_path),
      sourcePath: r.source_path ? String(r.source_path) : null,
      kind: (r.kind as WriteProposal['kind']) || 'overwrite',
      status: (r.status as WriteProposal['status']) || 'pending',
      sizeBytes: Number(r.size_bytes || 0),
      bytesWritten: Number(r.bytes_written || 0),
      existsBefore: Boolean(r.exists_before),
      preWriteSha256: r.pre_write_sha256 ? String(r.pre_write_sha256) : null,
      postWriteSha256: r.post_write_sha256 ? String(r.post_write_sha256) : null,
      backupBlobId: r.backup_blob_id ? String(r.backup_blob_id) : null,
      contentBlobId: r.content_blob_id ? String(r.content_blob_id) : null,
      preview: String(r.preview || ''),
      diff: safeJsonParse<WriteProposal['diff']>(r.diff_json as string, null),
      reason: String(r.reason || ''),
      rejectReason: r.reject_reason ? String(r.reject_reason) : null,
      error: r.error ? String(r.error) : null,
      resolvedBy: r.resolved_by ? String(r.resolved_by) : null,
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
      rolledBackAt: r.rolled_back_at ? String(r.rolled_back_at) : null,
    };
  }

  upsertWriteProposal(p: WriteProposal): WriteProposal {
    this.db
      .prepare(
        `INSERT INTO write_proposals(
          id, session_id, message_id, requested_by, target_path, source_path, kind, status,
          size_bytes, bytes_written, exists_before, pre_write_sha256, post_write_sha256,
          backup_blob_id, content_blob_id, preview, diff_json, reason, reject_reason,
          error, resolved_by, created_at, resolved_at, rolled_back_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          target_path = excluded.target_path,
          status = excluded.status,
          size_bytes = excluded.size_bytes,
          bytes_written = excluded.bytes_written,
          exists_before = excluded.exists_before,
          pre_write_sha256 = excluded.pre_write_sha256,
          post_write_sha256 = excluded.post_write_sha256,
          backup_blob_id = excluded.backup_blob_id,
          content_blob_id = excluded.content_blob_id,
          preview = excluded.preview,
          diff_json = excluded.diff_json,
          reject_reason = excluded.reject_reason,
          error = excluded.error,
          resolved_by = excluded.resolved_by,
          resolved_at = excluded.resolved_at,
          rolled_back_at = excluded.rolled_back_at`
      )
      .run(
        p.id,
        p.sessionId,
        p.messageId,
        p.requestedBy,
        p.targetPath,
        p.sourcePath,
        p.kind,
        p.status,
        p.sizeBytes,
        p.bytesWritten,
        p.existsBefore ? 1 : 0,
        p.preWriteSha256,
        p.postWriteSha256,
        p.backupBlobId,
        p.contentBlobId,
        p.preview,
        p.diff ? JSON.stringify(p.diff) : null,
        p.reason,
        p.rejectReason,
        p.error,
        p.resolvedBy,
        p.createdAt,
        p.resolvedAt,
        p.rolledBackAt
      );
    return p;
  }

  getWriteProposal(id: string): WriteProposal | null {
    const row = this.db.prepare('SELECT * FROM write_proposals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWriteRow(row) : null;
  }

  listWriteProposals(filter: { status?: string; sessionId?: string; messageId?: string; limit?: number } = {}): WriteProposal[] {
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 500);
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.sessionId) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.messageId) {
      where.push('message_id = ?');
      params.push(filter.messageId);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM write_proposals ${whereSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWriteRow(r));
  }

  countPendingWrites(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM write_proposals WHERE status = 'pending'").get() as {
      c: number;
    };
    return Number(row?.c || 0);
  }

  // ==================== BLACKBOARD, VERIFICATIONS, TRANSITIONS, LEDGER ====================

  listBlackboardPins(sessionId: string): BlackboardPin[] {
    const rows = this.db
      .prepare('SELECT * FROM blackboard_pins WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      text: String(r.text),
      kind: (r.kind as BlackboardPin['kind']) || 'consensus',
      by: String(r.by_agent || 'you'),
      createdAt: String(r.created_at),
    }));
  }

  addBlackboardPin(pin: BlackboardPin): BlackboardPin {
    this.db
      .prepare('INSERT INTO blackboard_pins(id, session_id, text, kind, by_agent, created_at) VALUES(?, ?, ?, ?, ?, ?)')
      .run(pin.id, pin.sessionId, pin.text, pin.kind, pin.by, pin.createdAt);
    return pin;
  }

  removeBlackboardPin(sessionId: string, pinId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM blackboard_pins WHERE session_id = ? AND id = ?')
      .run(sessionId, pinId);
    return Number(res.changes || 0) > 0;
  }

  addVerificationRun(run: VerificationRun): VerificationRun {
    this.db
      .prepare(
        `INSERT INTO verification_runs(id, session_id, command, cwd, exit_code, ok, duration_ms, stdout, stderr, timed_out, at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.sessionId,
        run.command,
        run.cwd,
        run.exitCode,
        run.ok ? 1 : 0,
        run.durationMs,
        run.stdout,
        run.stderr,
        run.timedOut ? 1 : 0,
        run.at
      );
    return run;
  }

  listVerificationRuns(sessionId: string, limit = 25): VerificationRun[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM (SELECT * FROM verification_runs WHERE session_id = ? ORDER BY at DESC LIMIT ?) ORDER BY at ASC'
      )
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      command: String(r.command),
      cwd: String(r.cwd),
      exitCode: Number(r.exit_code),
      ok: Boolean(r.ok),
      durationMs: Number(r.duration_ms),
      stdout: String(r.stdout || ''),
      stderr: String(r.stderr || ''),
      timedOut: Boolean(r.timed_out),
      at: String(r.at),
    }));
  }

  addStateTransition(tr: StateTransition): StateTransition {
    this.db
      .prepare(
        `INSERT INTO state_transitions(id, session_id, from_status, to_status, round, max_rounds, speaker, reason, at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(tr.id, tr.sessionId, tr.fromStatus, tr.toStatus, tr.round, tr.maxRounds, tr.speaker, tr.reason, tr.at);
    return tr;
  }

  listStateTransitions(sessionId: string, limit = 60): StateTransition[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM (SELECT * FROM state_transitions WHERE session_id = ? ORDER BY at DESC LIMIT ?) ORDER BY at ASC'
      )
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      fromStatus: String(r.from_status),
      toStatus: String(r.to_status),
      round: Number(r.round),
      maxRounds: Number(r.max_rounds),
      speaker: r.speaker ? String(r.speaker) : null,
      reason: String(r.reason),
      at: String(r.at),
    }));
  }

  listLedger(workspaceDir?: string, limit = 100): LedgerEntry[] {
    let rows: Array<Record<string, unknown>>;
    if (workspaceDir && workspaceDir.trim()) {
      const key = normalizeWorkspaceKey(workspaceDir);
      rows = this.db
        .prepare(
          "SELECT * FROM decision_ledger WHERE active = 1 AND (workspace_key = ? OR workspace_key = 'global') ORDER BY created_at DESC LIMIT ?"
        )
        .all(key, limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare('SELECT * FROM decision_ledger WHERE active = 1 ORDER BY created_at DESC LIMIT ?')
        .all(limit) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      summary: String(r.summary),
      tags: safeJsonParse<string[]>(r.tags_json as string, []),
      workspaceDir: String(r.workspace_dir || ''),
      workspaceKey: String(r.workspace_key || 'global'),
      sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
      active: Boolean(r.active),
      createdAt: String(r.created_at),
    }));
  }

  insertLedgerEntry(entry: LedgerEntry): LedgerEntry {
    this.db
      .prepare(
        `INSERT INTO decision_ledger(id, title, summary, tags_json, workspace_dir, workspace_key, source_session_id, active, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.title,
        entry.summary,
        JSON.stringify(entry.tags || []),
        entry.workspaceDir,
        entry.workspaceKey,
        entry.sourceSessionId,
        entry.active ? 1 : 0,
        entry.createdAt
      );
    return entry;
  }

  deleteLedgerEntry(id: string): boolean {
    const res = this.db.prepare('DELETE FROM decision_ledger WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  // ==================== ARENAS ====================

  listArenas(limit = 50): ArenaRecord[] {
    const rows = this.db.prepare('SELECT * FROM arenas ORDER BY created_at DESC LIMIT ?').all(limit) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      sourceSessionId: String(r.source_session_id),
      goal: String(r.goal),
      branchASessionId: String(r.branch_a_session_id),
      branchALabel: String(r.branch_a_label),
      branchBSessionId: String(r.branch_b_session_id),
      branchBLabel: String(r.branch_b_label),
      winner: r.winner ? (String(r.winner) as ArenaRecord['winner']) : null,
      notes: String(r.notes || ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertArena(a: ArenaRecord): ArenaRecord {
    this.db
      .prepare(
        `INSERT INTO arenas(
          id, source_session_id, goal, branch_a_session_id, branch_a_label,
          branch_b_session_id, branch_b_label, winner, notes, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          winner = excluded.winner,
          notes = excluded.notes,
          updated_at = excluded.updated_at`
      )
      .run(
        a.id,
        a.sourceSessionId,
        a.goal,
        a.branchASessionId,
        a.branchALabel,
        a.branchBSessionId,
        a.branchBLabel,
        a.winner,
        a.notes,
        a.createdAt,
        a.updatedAt
      );
    return a;
  }

  getArena(id: string): ArenaRecord | null {
    return this.listArenas(200).find((a) => a.id === id) ?? null;
  }

  deleteArena(id: string): boolean {
    const res = this.db.prepare('DELETE FROM arenas WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  // ==================== WATCHDOGS ====================

  listWatchdogs(): Watchdog[] {
    const rows = this.db.prepare('SELECT * FROM watchdogs ORDER BY created_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      workspaceDir: String(r.workspace_dir),
      command: String(r.command),
      intervalSec: Number(r.interval_sec || 300),
      enabled: Boolean(r.enabled),
      runCount: Number(r.run_count || 0),
      failCount: Number(r.fail_count || 0),
      lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
      lastOk: r.last_ok === null || r.last_ok === undefined ? null : Boolean(r.last_ok),
      lastExitCode: r.last_exit_code != null ? Number(r.last_exit_code) : null,
      lastDurationMs: r.last_duration_ms != null ? Number(r.last_duration_ms) : null,
      lastOutput: String(r.last_output || ''),
      createdAt: String(r.created_at),
    }));
  }

  getWatchdog(id: string): Watchdog | null {
    return this.listWatchdogs().find((w) => w.id === id) ?? null;
  }

  upsertWatchdog(w: Watchdog): Watchdog {
    this.db
      .prepare(
        `INSERT INTO watchdogs(
          id, name, workspace_dir, command, interval_sec, enabled, run_count, fail_count,
          last_run_at, last_ok, last_exit_code, last_duration_ms, last_output, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          workspace_dir = excluded.workspace_dir,
          command = excluded.command,
          interval_sec = excluded.interval_sec,
          enabled = excluded.enabled,
          run_count = excluded.run_count,
          fail_count = excluded.fail_count,
          last_run_at = excluded.last_run_at,
          last_ok = excluded.last_ok,
          last_exit_code = excluded.last_exit_code,
          last_duration_ms = excluded.last_duration_ms,
          last_output = excluded.last_output`
      )
      .run(
        w.id,
        w.name,
        w.workspaceDir,
        w.command,
        w.intervalSec,
        w.enabled ? 1 : 0,
        w.runCount,
        w.failCount,
        w.lastRunAt,
        w.lastOk === null ? null : w.lastOk ? 1 : 0,
        w.lastExitCode,
        w.lastDurationMs,
        w.lastOutput,
        w.createdAt
      );
    return w;
  }

  deleteWatchdog(id: string): boolean {
    const res = this.db.prepare('DELETE FROM watchdogs WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }
}

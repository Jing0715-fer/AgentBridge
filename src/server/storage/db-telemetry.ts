import type { DatabaseSync } from 'node:sqlite';
import type { FailureSnapshot, PitfallEntry, VisualVerifyRun } from '../../shared/schemas.js';
import { normalizeWorkspaceKey, nowIso, safeJsonParse, uid } from '../utils/ids.js';

export class TelemetryMemoryRepo {
  constructor(private readonly db: DatabaseSync) {}

  addFailureSnapshot(input: Omit<FailureSnapshot, 'id' | 'createdAt'>): FailureSnapshot {
    const snap: FailureSnapshot = {
      id: uid('fsnap'),
      createdAt: nowIso(),
      ...input,
      dirtyDiff: String(input.dirtyDiff || '').slice(0, 64_000),
      errorExcerpt: String(input.errorExcerpt || '').slice(0, 4000),
    };
    this.db
      .prepare(
        `INSERT INTO failure_snapshots(
          id, session_id, round, reason, git_head, dirty_diff, verify_run_id, error_signature, error_excerpt, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        snap.id,
        snap.sessionId,
        snap.round,
        snap.reason,
        snap.gitHead,
        snap.dirtyDiff,
        snap.verifyRunId,
        snap.errorSignature,
        snap.errorExcerpt,
        snap.createdAt
      );
    return snap;
  }

  private mapFailureSnapshotRow(r: Record<string, unknown>): FailureSnapshot {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      round: Number(r.round || 0),
      reason: String(r.reason || ''),
      gitHead: r.git_head ? String(r.git_head) : null,
      dirtyDiff: String(r.dirty_diff || ''),
      verifyRunId: r.verify_run_id ? String(r.verify_run_id) : null,
      errorSignature: String(r.error_signature || ''),
      errorExcerpt: String(r.error_excerpt || ''),
      createdAt: String(r.created_at),
    };
  }

  listFailureSnapshots(sessionId: string, limit = 20): FailureSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM failure_snapshots WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(sessionId, Math.min(100, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFailureSnapshotRow(r));
  }

  getFailureSnapshot(id: string): FailureSnapshot | null {
    const row = this.db.prepare('SELECT * FROM failure_snapshots WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapFailureSnapshotRow(row) : null;
  }

  private mapPitfallRow(r: Record<string, unknown>): PitfallEntry {
    return {
      id: String(r.id),
      repoKey: String(r.repo_key),
      sessionId: r.session_id ? String(r.session_id) : null,
      errorSignature: String(r.error_signature),
      command: String(r.command || ''),
      symptom: String(r.symptom || ''),
      fixSummary: String(r.fix_summary || ''),
      files: safeJsonParse<string[]>(r.files_json as string, []),
      hitCount: Number(r.hit_count || 1),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  upsertPitfallEntry(input: {
    workspaceDir: string;
    sessionId?: string | null;
    errorSignature: string;
    command?: string;
    symptom: string;
    fixSummary: string;
    files?: string[];
  }): PitfallEntry {
    const repoKey = normalizeWorkspaceKey(input.workspaceDir) || 'global';
    const sig = String(input.errorSignature || '').trim() || uid('sig');
    const ts = nowIso();
    const existing = this.db
      .prepare('SELECT * FROM pitfall_entries WHERE repo_key = ? AND error_signature = ?')
      .get(repoKey, sig) as Record<string, unknown> | undefined;

    if (existing) {
      const nextHits = Number(existing.hit_count || 1) + 1;
      const mergedFiles = Array.from(
        new Set([...safeJsonParse<string[]>(existing.files_json as string, []), ...(input.files || [])])
      ).slice(0, 20);
      this.db
        .prepare(
          `UPDATE pitfall_entries
           SET session_id = ?, command = ?, symptom = ?, fix_summary = ?, files_json = ?, hit_count = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.sessionId ?? (existing.session_id ? String(existing.session_id) : null),
          input.command || String(existing.command || ''),
          input.symptom.slice(0, 800),
          input.fixSummary.slice(0, 1200),
          JSON.stringify(mergedFiles),
          nextHits,
          ts,
          String(existing.id)
        );
      const updated = this.db.prepare('SELECT * FROM pitfall_entries WHERE id = ?').get(String(existing.id)) as Record<
        string,
        unknown
      >;
      return this.mapPitfallRow(updated);
    }

    const entry: PitfallEntry = {
      id: uid('pit'),
      repoKey,
      sessionId: input.sessionId ?? null,
      errorSignature: sig,
      command: (input.command || '').slice(0, 240),
      symptom: input.symptom.slice(0, 800),
      fixSummary: input.fixSummary.slice(0, 1200),
      files: (input.files || []).slice(0, 20),
      hitCount: 1,
      createdAt: ts,
      updatedAt: ts,
    };
    this.db
      .prepare(
        `INSERT INTO pitfall_entries(
          id, repo_key, session_id, error_signature, command, symptom, fix_summary, files_json, hit_count, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.repoKey,
        entry.sessionId,
        entry.errorSignature,
        entry.command,
        entry.symptom,
        entry.fixSummary,
        JSON.stringify(entry.files),
        entry.hitCount,
        entry.createdAt,
        entry.updatedAt
      );
    return entry;
  }

  listPitfallEntries(workspaceDir?: string, limit = 30): PitfallEntry[] {
    const max = Math.min(200, Math.max(1, limit));
    if (workspaceDir && workspaceDir.trim()) {
      const repoKey = normalizeWorkspaceKey(workspaceDir);
      const rows = this.db
        .prepare('SELECT * FROM pitfall_entries WHERE repo_key = ? ORDER BY hit_count DESC, updated_at DESC LIMIT ?')
        .all(repoKey, max) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapPitfallRow(r));
    }
    const rows = this.db
      .prepare('SELECT * FROM pitfall_entries ORDER BY updated_at DESC LIMIT ?')
      .all(max) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPitfallRow(r));
  }

  searchPitfalls(workspaceDir: string, query = '', limit = 3): PitfallEntry[] {
    const all = this.listPitfallEntries(workspaceDir, 50);
    if (all.length === 0) return [];
    const tokens = String(query || '')
      .toLowerCase()
      .split(/[\s,.;:/\\()[\]{}"'`]+/)
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return all.slice(0, limit);

    const scored = all.map((entry) => {
      const haystack = `${entry.command} ${entry.symptom} ${entry.fixSummary} ${entry.files.join(' ')}`.toLowerCase();
      let score = entry.hitCount * 0.5;
      for (const tok of tokens) {
        if (haystack.includes(tok)) score += 3;
      }
      return { entry, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.entry);
  }

  deletePitfallEntry(id: string): boolean {
    const res = this.db.prepare('DELETE FROM pitfall_entries WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  private mapVisualVerifyRow(r: Record<string, unknown>): VisualVerifyRun {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      url: String(r.url),
      viewport: {
        width: Number(r.viewport_width || 1440),
        height: Number(r.viewport_height || 900),
      },
      ok: Boolean(r.ok),
      durationMs: Number(r.duration_ms || 0),
      screenshotPath: r.screenshot_path ? String(r.screenshot_path) : null,
      baselineRunId: r.baseline_run_id ? String(r.baseline_run_id) : null,
      diffPath: r.diff_path ? String(r.diff_path) : null,
      diffRatio: typeof r.diff_ratio === 'number' ? r.diff_ratio : null,
      diffPixels: typeof r.diff_pixels === 'number' ? r.diff_pixels : null,
      consoleErrors: safeJsonParse<string[]>(r.console_errors_json as string, []),
      pageErrors: safeJsonParse<string[]>(r.page_errors_json as string, []),
      missingSelectors: safeJsonParse<string[]>(r.missing_selectors_json as string, []),
      horizontalOverflowPx: Number(r.horizontal_overflow_px || 0),
      summary: String(r.summary || ''),
      reviewerPrompt: String(r.reviewer_prompt || ''),
      at: String(r.at),
    };
  }

  addVisualVerifyRun(run: VisualVerifyRun): VisualVerifyRun {
    this.db
      .prepare(
        `INSERT INTO visual_verify_runs(
          id, session_id, url, viewport_width, viewport_height, ok, duration_ms,
          screenshot_path, baseline_run_id, diff_path, diff_ratio, diff_pixels,
          console_errors_json, page_errors_json, missing_selectors_json,
          horizontal_overflow_px, summary, reviewer_prompt, at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.sessionId,
        run.url,
        run.viewport.width,
        run.viewport.height,
        run.ok ? 1 : 0,
        run.durationMs,
        run.screenshotPath,
        run.baselineRunId ?? null,
        run.diffPath ?? null,
        typeof run.diffRatio === 'number' ? run.diffRatio : null,
        typeof run.diffPixels === 'number' ? run.diffPixels : null,
        JSON.stringify(run.consoleErrors || []),
        JSON.stringify(run.pageErrors || []),
        JSON.stringify(run.missingSelectors || []),
        run.horizontalOverflowPx,
        run.summary,
        run.reviewerPrompt,
        run.at
      );
    return run;
  }

  listVisualVerifyRuns(sessionId: string, limit = 15): VisualVerifyRun[] {
    const rows = this.db
      .prepare('SELECT * FROM visual_verify_runs WHERE session_id = ? ORDER BY at DESC LIMIT ?')
      .all(sessionId, Math.min(50, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVisualVerifyRow(r));
  }

  listAllVisualVerifyRuns(limit = 500): VisualVerifyRun[] {
    const rows = this.db
      .prepare('SELECT * FROM visual_verify_runs ORDER BY at DESC LIMIT ?')
      .all(Math.min(1000, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVisualVerifyRow(r));
  }

  findLatestPassVisualVerifyRun(
    sessionId: string,
    url: string,
    viewportWidth: number,
    viewportHeight: number
  ): VisualVerifyRun | null {
    const row = this.db
      .prepare(
        `SELECT * FROM visual_verify_runs
         WHERE session_id = ? AND url = ? AND viewport_width = ? AND viewport_height = ?
           AND ok = 1 AND screenshot_path IS NOT NULL
         ORDER BY at DESC LIMIT 1`
      )
      .get(sessionId, url, viewportWidth, viewportHeight) as Record<string, unknown> | undefined;
    return row ? this.mapVisualVerifyRow(row) : null;
  }

  getVisualVerifyRun(id: string): VisualVerifyRun | null {
    const row = this.db.prepare('SELECT * FROM visual_verify_runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapVisualVerifyRow(row) : null;
  }
}

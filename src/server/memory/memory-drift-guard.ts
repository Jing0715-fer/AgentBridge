import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse, sha256 } from '../utils/ids.js';

export interface MemoryDriftReport {
  repoDir: string;
  scanned: number;
  markedStale: number;
  recovered: number;
  staleCount: number;
  staleIds: string[];
}

export function ensureMemoryDriftColumns(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(decision_ledger)').all() as Array<{ name: string }>;
  const existing = new Set(cols.map((c) => c.name));
  if (!existing.has('source_files_json')) {
    db.exec("ALTER TABLE decision_ledger ADD COLUMN source_files_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!existing.has('source_hashes_json')) {
    db.exec("ALTER TABLE decision_ledger ADD COLUMN source_hashes_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!existing.has('stale')) {
    db.exec('ALTER TABLE decision_ledger ADD COLUMN stale INTEGER NOT NULL DEFAULT 0');
  }
}

export function computeFileHashForMemory(repoDir: string, filePath: string): string | null {
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(repoDir, filePath);
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
    return sha256(fs.readFileSync(resolved, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Binds a decision_ledger memory entry to one or more source files by recording
 * their SHA-256 content hashes so future refactors can detect memory drift.
 */
export function bindMemorySourceFiles(
  db: DatabaseSync,
  entryId: string,
  repoDir: string,
  filePaths: string[]
): { files: string[]; hashes: Record<string, string> } {
  ensureMemoryDriftColumns(db);
  const files = [...new Set(filePaths.map((f) => f.trim()).filter(Boolean))].slice(0, 20);
  const hashes: Record<string, string> = {};
  for (const f of files) {
    const h = computeFileHashForMemory(repoDir, f);
    if (h) hashes[f] = h;
  }
  db.prepare(
    'UPDATE decision_ledger SET source_files_json = ?, source_hashes_json = ?, stale = 0 WHERE id = ?'
  ).run(JSON.stringify(files), JSON.stringify(hashes), entryId);
  return { files, hashes };
}

/**
 * Scans decision_ledger entries that track source files and marks entries as stale=1
 * whenever any bound file was deleted or modified since the memory was recorded.
 */
export function scanMemoryDrift(db: DatabaseSync, repoDir: string): MemoryDriftReport {
  ensureMemoryDriftColumns(db);
  const rows = db
    .prepare("SELECT id, source_files_json, source_hashes_json, stale FROM decision_ledger WHERE source_files_json != '[]'")
    .all() as Array<{ id: string; source_files_json: string; source_hashes_json: string; stale: number }>;

  let markedStale = 0;
  let recovered = 0;
  const staleIds: string[] = [];

  for (const r of rows) {
    const files = safeJsonParse<string[]>(r.source_files_json || '[]', []);
    const recorded = safeJsonParse<Record<string, string>>(r.source_hashes_json || '{}', {});
    let drifted = false;

    for (const f of files) {
      const current = computeFileHashForMemory(repoDir, f);
      const expected = recorded[f];
      if (!current || (expected && current !== expected)) {
        drifted = true;
        break;
      }
    }

    const wasStale = Number(r.stale) === 1;
    if (drifted) {
      staleIds.push(r.id);
      if (!wasStale) {
        db.prepare('UPDATE decision_ledger SET stale = 1 WHERE id = ?').run(r.id);
        markedStale += 1;
      }
    } else if (wasStale) {
      db.prepare('UPDATE decision_ledger SET stale = 0 WHERE id = ?').run(r.id);
      recovered += 1;
    }
  }

  return {
    repoDir: path.resolve(repoDir),
    scanned: rows.length,
    markedStale,
    recovered,
    staleCount: staleIds.length,
    staleIds,
  };
}

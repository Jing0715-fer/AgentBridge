import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentBridgeStore } from './db.js';

export interface HotBackupMetadata {
  filename: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export interface WalVacuumResult {
  ok: true;
  checkpoint: { busy: number; log: number; checkpointed: number };
  dbSizeBytesBefore: number;
  dbSizeBytesAfter: number;
  walSizeBytesBefore: number;
  walSizeBytesAfter: number;
  durationMs: number;
}

export interface CreateHotBackupResult {
  ok: true;
  backup: HotBackupMetadata;
  prunedCount: number;
  totalBackups: number;
}

function fileSizeOrZero(filePath: string): number {
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  } catch {
    return 0;
  }
}

function sha256File(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sanitizeLabel(label?: string): string {
  if (!label) return '';
  return label
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function getBackupsDir(store: AgentBridgeStore): string {
  return path.join(store.dataDir, 'backups');
}

export function runWalCheckpointAndVacuum(store: AgentBridgeStore): WalVacuumResult {
  const started = Date.now();
  const walPath = `${store.dbPath}-wal`;
  const dbSizeBytesBefore = fileSizeOrZero(store.dbPath);
  const walSizeBytesBefore = fileSizeOrZero(walPath);

  const row = store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
    | { busy?: number; log?: number; checkpointed?: number }
    | undefined;
  store.db.exec('VACUUM');

  const dbSizeBytesAfter = fileSizeOrZero(store.dbPath);
  const walSizeBytesAfter = fileSizeOrZero(walPath);

  return {
    ok: true,
    checkpoint: {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    },
    dbSizeBytesBefore,
    dbSizeBytesAfter,
    walSizeBytesBefore,
    walSizeBytesAfter,
    durationMs: Date.now() - started,
  };
}

export function listHotBackups(store: AgentBridgeStore): HotBackupMetadata[] {
  const dir = getBackupsDir(store);
  if (!fs.existsSync(dir)) return [];
  const entries = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.db'))
    .map((filename) => {
      const full = path.join(dir, filename);
      const stat = fs.statSync(full);
      const shaPath = `${full}.sha256`;
      let sha256 = '';
      if (fs.existsSync(shaPath)) {
        sha256 = fs.readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0] || '';
      }
      if (!sha256) {
        sha256 = sha256File(full);
      }
      return {
        filename,
        sizeBytes: stat.size,
        sha256,
        createdAt: stat.mtime.toISOString(),
        mtimeMs: stat.mtimeMs,
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.filename.localeCompare(a.filename));

  return entries.map((e) => ({
    filename: e.filename,
    sizeBytes: e.sizeBytes,
    sha256: e.sha256,
    createdAt: e.createdAt,
  }));
}

export function createHotBackup(
  store: AgentBridgeStore,
  opts: { label?: string; maxRetention?: number } = {}
): CreateHotBackupResult {
  const dir = getBackupsDir(store);
  fs.mkdirSync(dir, { recursive: true });

  // Flush WAL into main database file before copying
  store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = sanitizeLabel(opts.label);
  const filename = suffix ? `agentbridge-${ts}_${suffix}.db` : `agentbridge-${ts}.db`;
  const destPath = path.join(dir, filename);

  fs.copyFileSync(store.dbPath, destPath);
  const sha256 = sha256File(destPath);
  fs.writeFileSync(`${destPath}.sha256`, `${sha256}  ${filename}\n`, 'utf8');

  const stat = fs.statSync(destPath);
  const backup: HotBackupMetadata = {
    filename,
    sizeBytes: stat.size,
    sha256,
    createdAt: stat.mtime.toISOString(),
  };

  const maxRetention = Math.min(Math.max(Number(opts.maxRetention ?? 10) || 10, 1), 100);
  const all = listHotBackups(store);
  let prunedCount = 0;
  if (all.length > maxRetention) {
    const toDelete = all.slice(maxRetention);
    for (const old of toDelete) {
      try {
        fs.unlinkSync(path.join(dir, old.filename));
        const shaFile = path.join(dir, `${old.filename}.sha256`);
        if (fs.existsSync(shaFile)) fs.unlinkSync(shaFile);
        prunedCount += 1;
      } catch {
        // ignore individual unlink failure
      }
    }
  }

  return {
    ok: true,
    backup,
    prunedCount,
    totalBackups: Math.min(all.length, maxRetention),
  };
}

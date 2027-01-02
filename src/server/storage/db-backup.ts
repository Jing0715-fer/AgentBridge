import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

export interface VerifyHotBackupResult {
  ok: boolean;
  filename: string;
  sha256: string;
  expectedSha256: string | null;
  sha256Valid: boolean;
  integrityOk: boolean;
  integrityMessage: string;
  tableCount: number;
  sizeBytes: number;
}

export interface DatabaseHealthSummary {
  dbSizeBytes: number;
  walSizeBytes: number;
  walRatio: number;
  backupCount: number;
  latestBackup: HotBackupMetadata | null;
}

export interface RestoreHotBackupResult {
  ok: true;
  restoredFrom: string;
  targetDbPath: string;
  preRestoreBackup: HotBackupMetadata | null;
  verification: VerifyHotBackupResult;
}

const SAFE_BACKUP_FILENAME = /^[a-zA-Z0-9._-]+\.db$/;
const REQUIRED_CORE_TABLES = ['sessions', 'messages', 'config_kv'];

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

export function getDatabaseHealth(store: AgentBridgeStore): DatabaseHealthSummary {
  const dbSizeBytes = fileSizeOrZero(store.dbPath);
  const walSizeBytes = fileSizeOrZero(`${store.dbPath}-wal`);
  const walRatio = dbSizeBytes > 0 ? Number((walSizeBytes / dbSizeBytes).toFixed(2)) : 0;
  const backups = listHotBackups(store);
  return {
    dbSizeBytes,
    walSizeBytes,
    walRatio,
    backupCount: backups.length,
    latestBackup: backups[0] ?? null,
  };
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

export function verifyBackupFileAtPath(fullPath: string): VerifyHotBackupResult {
  const filename = path.basename(fullPath);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new Error(`备份文件不存在: ${fullPath}`);
  }
  const sizeBytes = fs.statSync(fullPath).size;
  const actualSha = sha256File(fullPath);
  const shaPath = `${fullPath}.sha256`;
  const expectedSha256 = fs.existsSync(shaPath)
    ? fs.readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0] || null
    : null;

  let sha256Valid = expectedSha256 === null;
  if (expectedSha256) {
    const a = Buffer.from(actualSha, 'utf8');
    const b = Buffer.from(expectedSha256, 'utf8');
    sha256Valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  let integrityOk = false;
  let integrityMessage = '';
  let tableCount = 0;
  let hasCoreTables = false;
  let roDb: DatabaseSync | null = null;
  try {
    roDb = new DatabaseSync(fullPath, { readOnly: true });
    const checkRow = roDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    integrityMessage = String(checkRow?.integrity_check || 'unknown');
    integrityOk = integrityMessage.toLowerCase() === 'ok';
    const tables = (
      roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: string }>
    ).map((r) => String(r.name || ''));
    tableCount = tables.length;
    hasCoreTables = REQUIRED_CORE_TABLES.every((t) => tables.includes(t));
    if (integrityOk && !hasCoreTables) {
      integrityOk = false;
      integrityMessage = `missing core tables (${REQUIRED_CORE_TABLES.filter((t) => !tables.includes(t)).join(', ')})`;
    }
  } catch (err) {
    integrityOk = false;
    integrityMessage = err instanceof Error ? err.message : String(err);
  } finally {
    try {
      roDb?.close();
    } catch {}
  }

  return {
    ok: sha256Valid && integrityOk,
    filename,
    sha256: actualSha,
    expectedSha256,
    sha256Valid,
    integrityOk,
    integrityMessage,
    tableCount,
    sizeBytes,
  };
}

/**
 * v4.0: Verifies a hot backup's SHA-256 sidecar checksum and runs read-only SQLite PRAGMA integrity_check.
 */
export function verifyHotBackup(store: AgentBridgeStore, filename: string): VerifyHotBackupResult {
  if (!SAFE_BACKUP_FILENAME.test(filename)) {
    throw new Error('非法的备份文件名');
  }
  const dir = getBackupsDir(store);
  return verifyBackupFileAtPath(path.join(dir, filename));
}

/**
 * v4.5 M30: Offline verified disaster-recovery restore.
 * Enforces `confirm: true`, SHA-256 + PRAGMA integrity_check + core table checks,
 * creates an automatic `pre-restore-*.db` safety snapshot of current DB, then replaces atomically.
 */
export function restoreSqliteFileOffline(opts: {
  dataDir: string;
  backupFile: string;
  confirm: boolean;
}): RestoreHotBackupResult {
  if (!opts.confirm) {
    throw new Error('灾难恢复属于高危覆盖操作，必须显式传入 confirm: true (--confirm)');
  }
  const dataDir = path.resolve(opts.dataDir);
  const backupsDir = path.join(dataDir, 'backups');
  const candidate = path.isAbsolute(opts.backupFile) || opts.backupFile.includes(path.sep) || opts.backupFile.includes('/')
    ? path.resolve(opts.backupFile)
    : path.join(backupsDir, opts.backupFile);

  if (!candidate.endsWith('.db')) {
    throw new Error('备份文件必须以 .db 结尾');
  }
  const verification = verifyBackupFileAtPath(candidate);
  if (!verification.ok) {
    throw new Error(
      `备份校验失败，已拒绝恢复 (sha256Valid=${verification.sha256Valid}, integrity=${verification.integrityMessage})`
    );
  }

  fs.mkdirSync(backupsDir, { recursive: true });
  const targetDbPath = path.join(dataDir, 'agentbridge.db');
  let preRestoreBackup: HotBackupMetadata | null = null;

  if (fs.existsSync(targetDbPath)) {
    let curDb: DatabaseSync | null = null;
    try {
      curDb = new DatabaseSync(targetDbPath);
      curDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    } catch {
      // Best-effort checkpoint if current DB is degraded
    } finally {
      try {
        curDb?.close();
      } catch {}
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const preName = `pre-restore-${ts}.db`;
    const prePath = path.join(backupsDir, preName);
    fs.copyFileSync(targetDbPath, prePath);
    const preSha = sha256File(prePath);
    fs.writeFileSync(`${prePath}.sha256`, `${preSha}  ${preName}\n`, 'utf8');
    const st = fs.statSync(prePath);
    preRestoreBackup = { filename: preName, sizeBytes: st.size, sha256: preSha, createdAt: st.mtime.toISOString() };
  }

  // Remove stale WAL/SHM sidecars before swapping main database file
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${targetDbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.unlinkSync(sidecar);
    }
  }

  const tmpDest = `${targetDbPath}.restoring-${Date.now()}`;
  fs.copyFileSync(candidate, tmpDest);
  fs.renameSync(tmpDest, targetDbPath);

  const postVerify = verifyBackupFileAtPath(targetDbPath);
  if (!postVerify.integrityOk) {
    throw new Error(`恢复后完整性复验失败: ${postVerify.integrityMessage}`);
  }

  return {
    ok: true,
    restoredFrom: candidate,
    targetDbPath,
    preRestoreBackup,
    verification,
  };
}

export function restoreHotBackup(
  store: AgentBridgeStore,
  filenameOrPath: string,
  opts: { confirm: boolean }
): RestoreHotBackupResult {
  if (!opts.confirm) {
    throw new Error('灾难恢复必须显式传入 confirm: true');
  }
  const dataDir = store.dataDir;
  // Close active handle cleanly before atomic swap
  store.close();
  return restoreSqliteFileOffline({ dataDir, backupFile: filenameOrPath, confirm: true });
}

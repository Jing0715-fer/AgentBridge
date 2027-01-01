import fs from 'node:fs';
import path from 'node:path';
import { redactSensitiveText, uid } from '../utils/ids.js';

export class BlobStore {
  public readonly blobsDir: string;
  public readonly backupsDir: string;

  constructor(private readonly dataDir: string) {
    this.blobsDir = path.join(dataDir, 'blobs');
    this.backupsDir = path.join(dataDir, 'backups');
    fs.mkdirSync(this.blobsDir, { recursive: true });
    fs.mkdirSync(this.backupsDir, { recursive: true });
  }

  writeTextBlob(text: string, prefix = 'blob'): string {
    const id = uid(prefix);
    const filePath = this.resolveBlobPath(id);
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, filePath);
    return id;
  }

  readTextBlob(blobId: string | null | undefined): string | null {
    if (!blobId) return null;
    const filePath = this.resolveBlobPath(blobId);
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8');
  }

  writeBufferBlob(buf: Buffer, prefix = 'bak'): string {
    const id = uid(prefix);
    const filePath = this.resolveBlobPath(id);
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, filePath);
    return id;
  }

  readBufferBlob(blobId: string | null | undefined): Buffer | null {
    if (!blobId) return null;
    const filePath = this.resolveBlobPath(blobId);
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath);
  }

  copyFileToBackupBlob(sourceFilePath: string): string {
    const buf = fs.readFileSync(sourceFilePath);
    return this.writeBufferBlob(buf, 'bak');
  }

  deleteBlob(blobId: string | null | undefined): void {
    if (!blobId) return;
    try {
      const filePath = this.resolveBlobPath(blobId);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
  }

  pruneOldBlobs(maxFiles = 500): number {
    try {
      const entries = fs
        .readdirSync(this.blobsDir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => {
          const full = path.join(this.blobsDir, e.name);
          const stat = fs.statSync(full);
          return { full, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      let removed = 0;
      for (const item of entries.slice(maxFiles)) {
        try {
          fs.unlinkSync(item.full);
          removed += 1;
        } catch {}
      }
      return removed;
    } catch {
      return 0;
    }
  }

  appendRotatingLog(logFileName: string, line: string, maxBytes = 5 * 1024 * 1024): void {
    const logPath = path.join(this.dataDir, path.basename(logFileName));
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size >= maxBytes) {
        const rotated = `${logPath}.1`;
        try {
          if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
          fs.renameSync(logPath, rotated);
        } catch {}
      }
      const clean = redactSensitiveText(line);
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${clean}\n`, 'utf8');
    } catch {}
  }

  private resolveBlobPath(blobId: string): string {
    const safeId = String(blobId).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('Invalid blob ID');
    return path.join(this.blobsDir, `${safeId}.bin`);
  }
}

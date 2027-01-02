import type { DatabaseSync } from 'node:sqlite';

export interface StoredAttachment {
  id: string;
  sha256: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  blobId: string;
  sessionId: string | null;
  visionCaption: string | null;
  visionModel: string | null;
  createdAt: string;
}

const ATTACHMENTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  blob_id TEXT NOT NULL,
  session_id TEXT,
  vision_caption TEXT,
  vision_model TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_sha256 ON attachments(sha256);
CREATE INDEX IF NOT EXISTS idx_attachments_session ON attachments(session_id, created_at DESC);
`;

function mapRow(r: Record<string, unknown>): StoredAttachment {
  return {
    id: String(r.id),
    sha256: String(r.sha256),
    mimeType: String(r.mime_type),
    fileName: String(r.file_name),
    sizeBytes: Number(r.size_bytes ?? 0),
    blobId: String(r.blob_id),
    sessionId: r.session_id ? String(r.session_id) : null,
    visionCaption: r.vision_caption ? String(r.vision_caption) : null,
    visionModel: r.vision_model ? String(r.vision_model) : null,
    createdAt: String(r.created_at),
  };
}

export class AttachmentsRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(ATTACHMENTS_SCHEMA_SQL);
  }

  insert(att: StoredAttachment): StoredAttachment {
    this.db
      .prepare(
        `INSERT INTO attachments (
          id, sha256, mime_type, file_name, size_bytes, blob_id, session_id,
          vision_caption, vision_model, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        att.id,
        att.sha256,
        att.mimeType,
        att.fileName,
        att.sizeBytes,
        att.blobId,
        att.sessionId,
        att.visionCaption,
        att.visionModel,
        att.createdAt
      );
    return this.getById(att.id)!;
  }

  getById(id: string): StoredAttachment | null {
    const row = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapRow(row) : null;
  }

  findBySha256(sha256: string): StoredAttachment | null {
    const row = this.db
      .prepare('SELECT * FROM attachments WHERE sha256 = ? ORDER BY vision_caption IS NOT NULL DESC, created_at ASC LIMIT 1')
      .get(sha256) as Record<string, unknown> | undefined;
    return row ? mapRow(row) : null;
  }

  listByIds(ids: string[]): StoredAttachment[] {
    const clean = Array.from(new Set(ids.map((s) => String(s || '').trim()).filter(Boolean)));
    if (clean.length === 0) return [];
    const out: StoredAttachment[] = [];
    for (const id of clean) {
      const found = this.getById(id);
      if (found) out.push(found);
    }
    return out;
  }

  listBySession(sessionId: string, limit = 50): StoredAttachment[] {
    const rows = this.db
      .prepare('SELECT * FROM attachments WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(sessionId, Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  findVisionCaptionBySha256(sha256: string): { caption: string; model: string | null } | null {
    const row = this.db
      .prepare('SELECT vision_caption, vision_model FROM attachments WHERE sha256 = ? AND vision_caption IS NOT NULL LIMIT 1')
      .get(sha256) as { vision_caption?: string; vision_model?: string } | undefined;
    if (!row?.vision_caption) return null;
    return { caption: row.vision_caption, model: row.vision_model || null };
  }

  saveVisionCaptionBySha256(sha256: string, caption: string, model: string): void {
    this.db
      .prepare('UPDATE attachments SET vision_caption = ?, vision_model = ? WHERE sha256 = ?')
      .run(caption, model, sha256);
  }
}

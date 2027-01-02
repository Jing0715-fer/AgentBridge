import type { DatabaseSync } from 'node:sqlite';
import { nowIso, safeJsonParse, sha256, uid } from '../utils/ids.js';

export interface AuditChainEntry {
  id: string;
  seq: number;
  actorId: string;
  eventType: string;
  targetId: string;
  detail: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
  createdAt: string;
}

export interface AuditChainVerification {
  ok: boolean;
  totalEntries: number;
  verifiedEntries: number;
  brokenAtId: string | null;
  brokenAtSeq: number | null;
  headHash: string;
  error: string | null;
}

export interface AuditAnchorRecord {
  id: string;
  seq: number;
  headHash: string;
  totalEntries: number;
  target: string;
  anchoredAt: string;
}

const AUDIT_CHAIN_SQL = `
CREATE TABLE IF NOT EXISTS security_audit_chain (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_chain_created ON security_audit_chain(created_at DESC);
CREATE TABLE IF NOT EXISTS security_audit_anchors (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  head_hash TEXT NOT NULL,
  total_entries INTEGER NOT NULL,
  target TEXT NOT NULL DEFAULT 'json',
  anchored_at TEXT NOT NULL
);
`;

function canonicalJson(obj: Record<string, unknown>): string {
  const keys = Object.keys(obj).sort();
  const sorted: Record<string, unknown> = {};
  for (const k of keys) sorted[k] = obj[k];
  return JSON.stringify(sorted);
}

export function computeAuditEntryHash(input: {
  prevHash: string;
  id: string;
  createdAt: string;
  actorId: string;
  eventType: string;
  targetId: string;
  detailJson: string;
}): string {
  return sha256(
    `${input.prevHash}|${input.id}|${input.createdAt}|${input.actorId}|${input.eventType}|${input.targetId}|${input.detailJson}`
  );
}

function mapEntry(r: Record<string, unknown>): AuditChainEntry {
  return {
    id: String(r.id),
    seq: Number(r.seq),
    actorId: String(r.actor_id),
    eventType: String(r.event_type),
    targetId: String(r.target_id ?? ''),
    detail: safeJsonParse<Record<string, unknown>>(String(r.detail_json || '{}'), {}),
    prevHash: String(r.prev_hash),
    entryHash: String(r.entry_hash),
    createdAt: String(r.created_at),
  };
}

export class AuditChainRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(AUDIT_CHAIN_SQL);
  }

  append(input: {
    actorId: string;
    eventType: string;
    targetId?: string;
    detail?: Record<string, unknown>;
  }): AuditChainEntry {
    const prevRow = this.db
      .prepare('SELECT entry_hash FROM security_audit_chain ORDER BY seq DESC LIMIT 1')
      .get() as { entry_hash?: string } | undefined;
    const prevHash = prevRow?.entry_hash || 'GENESIS';
    const id = uid('aud');
    const createdAt = nowIso();
    const actorId = String(input.actorId || 'local-owner').slice(0, 120);
    const eventType = String(input.eventType || 'generic').slice(0, 80);
    const targetId = String(input.targetId || '').slice(0, 160);
    const detailJson = canonicalJson(input.detail || {});
    const entryHash = computeAuditEntryHash({
      prevHash,
      id,
      createdAt,
      actorId,
      eventType,
      targetId,
      detailJson,
    });
    this.db
      .prepare(
        `INSERT INTO security_audit_chain (id, actor_id, event_type, target_id, detail_json, prev_hash, entry_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, actorId, eventType, targetId, detailJson, prevHash, entryHash, createdAt);
    const row = this.db.prepare('SELECT * FROM security_audit_chain WHERE id = ?').get(id) as Record<string, unknown>;
    return mapEntry(row);
  }

  list(limit = 50): AuditChainEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM security_audit_chain ORDER BY seq DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapEntry);
  }

  verifyChain(): AuditChainVerification {
    const rows = this.db
      .prepare('SELECT * FROM security_audit_chain ORDER BY seq ASC')
      .all() as Array<Record<string, unknown>>;
    let expectedPrev = 'GENESIS';
    let verified = 0;
    for (const r of rows) {
      const id = String(r.id);
      const seq = Number(r.seq);
      const prevHash = String(r.prev_hash);
      const entryHash = String(r.entry_hash);
      if (prevHash !== expectedPrev) {
        return {
          ok: false,
          totalEntries: rows.length,
          verifiedEntries: verified,
          brokenAtId: id,
          brokenAtSeq: seq,
          headHash: expectedPrev,
          error: `哈希链在 seq=${seq} (${id}) 处前驱断裂: 期望 ${expectedPrev.slice(0, 12)}，实际 ${prevHash.slice(0, 12)}`,
        };
      }
      const recomputed = computeAuditEntryHash({
        prevHash,
        id,
        createdAt: String(r.created_at),
        actorId: String(r.actor_id),
        eventType: String(r.event_type),
        targetId: String(r.target_id ?? ''),
        detailJson: String(r.detail_json || '{}'),
      });
      if (recomputed !== entryHash) {
        return {
          ok: false,
          totalEntries: rows.length,
          verifiedEntries: verified,
          brokenAtId: id,
          brokenAtSeq: seq,
          headHash: expectedPrev,
          error: `审计记录在 seq=${seq} (${id}) 处内容被篡改: 哈希校验不匹配`,
        };
      }
      expectedPrev = entryHash;
      verified += 1;
    }
    return {
      ok: true,
      totalEntries: rows.length,
      verifiedEntries: verified,
      brokenAtId: null,
      brokenAtSeq: null,
      headHash: expectedPrev,
      error: null,
    };
  }

  createAnchor(target = 'json'): AuditAnchorRecord {
    const latest = this.db
      .prepare('SELECT seq, entry_hash FROM security_audit_chain ORDER BY seq DESC LIMIT 1')
      .get() as { seq?: number; entry_hash?: string } | undefined;
    const countRow = this.db.prepare('SELECT COUNT(*) AS c FROM security_audit_chain').get() as { c?: number };
    const anchor: AuditAnchorRecord = {
      id: uid('anc'),
      seq: Number(latest?.seq ?? 0),
      headHash: latest?.entry_hash || 'GENESIS',
      totalEntries: Number(countRow?.c ?? 0),
      target: String(target || 'json').slice(0, 40),
      anchoredAt: nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO security_audit_anchors (id, seq, head_hash, total_entries, target, anchored_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(anchor.id, anchor.seq, anchor.headHash, anchor.totalEntries, anchor.target, anchor.anchoredAt);
    return anchor;
  }

  listAnchors(limit = 20): AuditAnchorRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM security_audit_anchors ORDER BY anchored_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      seq: Number(r.seq),
      headHash: String(r.head_hash),
      totalEntries: Number(r.total_entries),
      target: String(r.target ?? 'json'),
      anchoredAt: String(r.anchored_at),
    }));
  }
}

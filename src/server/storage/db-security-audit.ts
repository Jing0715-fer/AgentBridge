import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_DLP_POLICY, type DlpMode, type DlpPolicy } from '../security/dlp-redactor.js';
import { mapScopeToDefaultRole, normalizeAllowedRepoDirs, type RbacRole } from '../security/rbac.js';
import { nowIso, safeJsonParse, sha256, uid } from '../utils/ids.js';
import { AuditChainRepo, type AuditAnchorRecord, type AuditChainEntry, type AuditChainVerification } from './db-audit-chain.js';

export type ApiKeyScope = 'read_only' | 'ci_eval' | 'operator' | 'admin';
export const VALID_API_KEY_SCOPES: readonly ApiKeyScope[] = ['read_only', 'ci_eval', 'operator', 'admin'] as const;

export interface DlpAuditEvent {
  id: string;
  source: 'llm_outbound' | 'outbound_webhook' | 'verify_output' | 'trace' | 'manual_scan';
  action: 'redacted' | 'blocked' | 'audited';
  target: string;
  categories: string[];
  matchCount: number;
  createdAt: string;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  scope: ApiKeyScope;
  role: RbacRole;
  allowedRepoDirs: string[];
  expiresAt: string | null;
  graceExpiresAt: string | null;
  replacedByKeyId: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  useCount: number;
  createdAt: string;
}

const SECURITY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dlp_audit_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  categories_json TEXT NOT NULL,
  match_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dlp_audit_created ON dlp_audit_events(created_at DESC);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
`;

function mapDlpRow(r: Record<string, unknown>): DlpAuditEvent {
  return {
    id: String(r.id),
    source: String(r.source) as DlpAuditEvent['source'],
    action: String(r.action) as DlpAuditEvent['action'],
    target: String(r.target ?? ''),
    categories: safeJsonParse<string[]>(r.categories_json as string, []),
    matchCount: Number(r.match_count ?? 0),
    createdAt: String(r.created_at),
  };
}

function mapKeyRow(r: Record<string, unknown>): ApiKeyRecord {
  const scope = String(r.scope) as ApiKeyScope;
  const rawRole = String(r.role || '');
  const role: RbacRole =
    rawRole === 'viewer' || rawRole === 'operator' || rawRole === 'approver' || rawRole === 'admin'
      ? rawRole
      : mapScopeToDefaultRole(scope);
  return {
    id: String(r.id),
    name: String(r.name),
    keyPrefix: String(r.key_prefix),
    scope,
    role,
    allowedRepoDirs: safeJsonParse<string[]>(String(r.allowed_repo_dirs_json || '[]'), []),
    expiresAt: r.expires_at ? String(r.expires_at) : null,
    graceExpiresAt: r.grace_expires_at ? String(r.grace_expires_at) : null,
    replacedByKeyId: r.replaced_by_key_id ? String(r.replaced_by_key_id) : null,
    revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
    useCount: Number(r.use_count ?? 0),
    createdAt: String(r.created_at),
  };
}

export class SecurityAuditRepo {
  private readonly auditChain: AuditChainRepo;

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(SECURITY_SCHEMA_SQL);
    const cols = (this.db.prepare('PRAGMA table_info(api_keys)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('role')) this.db.exec("ALTER TABLE api_keys ADD COLUMN role TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('allowed_repo_dirs_json')) this.db.exec("ALTER TABLE api_keys ADD COLUMN allowed_repo_dirs_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.includes('grace_expires_at')) this.db.exec('ALTER TABLE api_keys ADD COLUMN grace_expires_at TEXT');
    if (!cols.includes('replaced_by_key_id')) this.db.exec('ALTER TABLE api_keys ADD COLUMN replaced_by_key_id TEXT');
    this.auditChain = new AuditChainRepo(this.db);
  }

  recordAuditEntry(input: { actorId: string; eventType: string; targetId?: string; detail?: Record<string, unknown> }): AuditChainEntry {
    return this.auditChain.append(input);
  }

  listAuditEntries(limit = 50): AuditChainEntry[] {
    return this.auditChain.list(limit);
  }

  verifyAuditChain(): AuditChainVerification {
    return this.auditChain.verifyChain();
  }

  createAuditAnchor(target = 'json'): AuditAnchorRecord {
    return this.auditChain.createAnchor(target);
  }

  listAuditAnchors(limit = 20): AuditAnchorRecord[] {
    return this.auditChain.listAnchors(limit);
  }

  getDlpPolicy(): DlpPolicy {
    try {
      const row = this.db.prepare("SELECT value FROM meta_kv WHERE key = 'dlp_policy'").get() as
        | { value?: string }
        | undefined;
      if (!row?.value) return { ...DEFAULT_DLP_POLICY };
      const parsed = safeJsonParse<Partial<DlpPolicy>>(row.value, {});
      const mode: DlpMode =
        parsed.mode === 'block' || parsed.mode === 'audit_only' || parsed.mode === 'redact'
          ? parsed.mode
          : DEFAULT_DLP_POLICY.mode;
      return {
        mode,
        redactPii: Boolean(parsed.redactPii),
        skipLoopbackLlm: Boolean(parsed.skipLoopbackLlm),
      };
    } catch {
      return { ...DEFAULT_DLP_POLICY };
    }
  }

  saveDlpPolicy(patch: Partial<DlpPolicy>): DlpPolicy {
    const cur = this.getDlpPolicy();
    const next: DlpPolicy = {
      mode: patch.mode ?? cur.mode,
      redactPii: patch.redactPii ?? cur.redactPii,
      skipLoopbackLlm: patch.skipLoopbackLlm ?? cur.skipLoopbackLlm,
    };
    this.db
      .prepare("INSERT INTO meta_kv(key, value) VALUES('dlp_policy', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(next));
    return next;
  }

  recordDlpEvent(input: Omit<DlpAuditEvent, 'id' | 'createdAt'>): DlpAuditEvent {
    const ev: DlpAuditEvent = {
      id: uid('dlp'),
      source: input.source,
      action: input.action,
      target: String(input.target || '').slice(0, 120),
      categories: Array.from(new Set(input.categories)),
      matchCount: Math.max(1, Math.trunc(input.matchCount)),
      createdAt: nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO dlp_audit_events (id, source, action, target, categories_json, match_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(ev.id, ev.source, ev.action, ev.target, JSON.stringify(ev.categories), ev.matchCount, ev.createdAt);

    // Keep rolling window of most recent 500 events
    this.db
      .prepare(
        `DELETE FROM dlp_audit_events WHERE id NOT IN (SELECT id FROM dlp_audit_events ORDER BY created_at DESC LIMIT 500)`
      )
      .run();
    return ev;
  }

  listDlpEvents(limit = 50): DlpAuditEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM dlp_audit_events ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapDlpRow);
  }

  getDlpSummary(hours = 24): {
    totalEvents: number;
    redactedEvents: number;
    blockedEvents: number;
    totalMatches: number;
    byCategory: Record<string, number>;
  } {
    const since = new Date(Date.now() - Math.max(1, hours) * 3600_000).toISOString();
    const rows = this.db
      .prepare('SELECT * FROM dlp_audit_events WHERE created_at >= ? ORDER BY created_at DESC')
      .all(since) as Array<Record<string, unknown>>;
    const byCategory: Record<string, number> = {};
    let redactedEvents = 0;
    let blockedEvents = 0;
    let totalMatches = 0;
    for (const r of rows) {
      const ev = mapDlpRow(r);
      totalMatches += ev.matchCount;
      if (ev.action === 'redacted') redactedEvents += 1;
      if (ev.action === 'blocked') blockedEvents += 1;
      for (const c of ev.categories) {
        byCategory[c] = (byCategory[c] || 0) + 1;
      }
    }
    return {
      totalEvents: rows.length,
      redactedEvents,
      blockedEvents,
      totalMatches,
      byCategory,
    };
  }

  // ==================== SCOPED API KEYS (SHA-256 HASHED) ====================

  createApiKey(input: {
    name: string;
    scope: ApiKeyScope;
    role?: RbacRole;
    allowedRepoDirs?: string[];
    ttlHours?: number | null;
  }): { record: ApiKeyRecord; plainKey: string } {
    const prefixHex = crypto.randomBytes(4).toString('hex');
    const secretHex = crypto.randomBytes(20).toString('hex');
    const keyPrefix = `abk_${prefixHex}`;
    const plainKey = `${keyPrefix}_${secretHex}`;
    const keyHash = sha256(plainKey);
    const ts = nowIso();
    const role = input.role ?? mapScopeToDefaultRole(input.scope);
    const allowedRepoDirs = normalizeAllowedRepoDirs(input.allowedRepoDirs);
    const expiresAt =
      typeof input.ttlHours === 'number' && input.ttlHours > 0
        ? new Date(Date.now() + input.ttlHours * 3600_000).toISOString()
        : null;
    const id = uid('key');

    this.db
      .prepare(
        `INSERT INTO api_keys (id, name, key_prefix, key_hash, scope, role, allowed_repo_dirs_json, expires_at, revoked_at, last_used_at, use_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?)`
      )
      .run(id, input.name.trim(), keyPrefix, keyHash, input.scope, role, JSON.stringify(allowedRepoDirs), expiresAt, ts);

    return { record: this.getApiKey(id)!, plainKey };
  }

  getApiKey(id: string): ApiKeyRecord | null {
    const row = this.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapKeyRow(row) : null;
  }

  listApiKeys(): ApiKeyRecord[] {
    const rows = this.db.prepare('SELECT * FROM api_keys ORDER BY created_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map(mapKeyRow);
  }

  findActiveKeyByPlainToken(plainToken: string): ApiKeyRecord | null {
    if (!plainToken || !plainToken.startsWith('abk_')) return null;
    const hash = sha256(plainToken);
    const row = this.db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(hash) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const rec = mapKeyRow(row);
    if (rec.revokedAt) return null;
    const nowMs = Date.now();
    if (rec.expiresAt && new Date(rec.expiresAt).getTime() <= nowMs) return null;
    if (rec.graceExpiresAt && new Date(rec.graceExpiresAt).getTime() <= nowMs) return null;

    this.db
      .prepare('UPDATE api_keys SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?')
      .run(nowIso(), rec.id);
    return rec;
  }

  /** Zero-downtime dual-active rotation: creates successor key and sets grace window on old key. */
  rotateApiKey(id: string, graceHours = 24): { oldKey: ApiKeyRecord; newKey: ApiKeyRecord; plainKey: string } | null {
    const cur = this.getApiKey(id);
    if (!cur || cur.revokedAt) return null;
    const created = this.createApiKey({
      name: cur.name,
      scope: cur.scope,
      role: cur.role,
      allowedRepoDirs: cur.allowedRepoDirs,
      ttlHours: null,
    });
    const graceMs = Math.max(0, Number(graceHours)) * 3600_000;
    const graceExpiresAt = new Date(Date.now() + graceMs).toISOString();
    this.db
      .prepare('UPDATE api_keys SET grace_expires_at = ?, replaced_by_key_id = ? WHERE id = ?')
      .run(graceExpiresAt, created.record.id, cur.id);
    return { oldKey: this.getApiKey(cur.id)!, newKey: created.record, plainKey: created.plainKey };
  }

  purgeExpiredGraceKeys(now = new Date()): number {
    const iso = now.toISOString();
    const res = this.db
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE revoked_at IS NULL AND grace_expires_at IS NOT NULL AND grace_expires_at <= ?')
      .run(iso, iso);
    return Number(res.changes || 0);
  }

  revokeApiKey(id: string): ApiKeyRecord | null {
    const cur = this.getApiKey(id);
    if (!cur) return null;
    this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(nowIso(), id);
    return this.getApiKey(id);
  }

  deleteApiKey(id: string): boolean {
    const res = this.db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  countExpiredUnrevokedKeys(now = new Date()): number {
    const iso = now.toISOString();
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM api_keys WHERE revoked_at IS NULL AND ((expires_at IS NOT NULL AND expires_at <= ?) OR (grace_expires_at IS NOT NULL AND grace_expires_at <= ?))')
      .get(iso, iso) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }
}

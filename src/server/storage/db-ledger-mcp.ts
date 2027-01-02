import type { DatabaseSync } from 'node:sqlite';
import type {
  ExternalMcpServer,
  ExternalMcpToolSummary,
  LedgerCategory,
  LedgerEntry,
} from '../../shared/schemas.js';
import { normalizeWorkspaceKey, nowIso, safeJsonParse } from '../utils/ids.js';

const VALID_CATEGORIES = new Set<LedgerCategory>(['architecture', 'pitfall', 'convention', 'decision']);

function cleanCategory(raw: unknown): LedgerCategory {
  const s = String(raw || 'decision').toLowerCase() as LedgerCategory;
  return VALID_CATEGORIES.has(s) ? s : 'decision';
}

function extractSearchTokens(rawQuery: string): { asciiTerms: string[]; cjkTerms: string[] } {
  const q = String(rawQuery || '').trim();
  if (!q) return { asciiTerms: [], cjkTerms: [] };
  const asciiMatches = q.match(/[a-zA-Z0-9_./-]{2,}/g) || [];
  const asciiTerms = Array.from(new Set(asciiMatches.map((t) => t.toLowerCase()))).slice(0, 8);
  const cjkRuns = q.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  const cjkSet = new Set<string>();
  for (const run of cjkRuns) {
    cjkSet.add(run);
    if (run.length > 2) {
      for (let i = 0; i <= run.length - 2 && cjkSet.size < 12; i += 2) {
        cjkSet.add(run.slice(i, i + 2));
      }
    }
  }
  return { asciiTerms, cjkTerms: Array.from(cjkSet).slice(0, 8) };
}

/**
 * Modular repository owning:
 * - decision_ledger + ledger_fts (SQLite FTS5 BM25 + CJK fallback recall)
 * - external_mcp_servers (v4.1 External MCP Registry)
 */
export class LedgerMcpRepo {
  constructor(private readonly db: DatabaseSync) {
    this.backfillLedgerFtsIfNeeded();
  }

  private mapLedgerRow(r: Record<string, unknown>): LedgerEntry {
    return {
      id: String(r.id),
      title: String(r.title),
      summary: String(r.summary),
      category: cleanCategory(r.category),
      tags: safeJsonParse<string[]>(r.tags_json as string, []),
      workspaceDir: String(r.workspace_dir || ''),
      workspaceKey: String(r.workspace_key || 'global'),
      sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
      active: Boolean(r.active),
      createdAt: String(r.created_at),
    };
  }

  backfillLedgerFtsIfNeeded(): void {
    try {
      const ledgerCount = Number(
        (this.db.prepare('SELECT COUNT(*) AS c FROM decision_ledger WHERE active = 1').get() as { c: number })?.c || 0
      );
      const ftsCount = Number(
        (this.db.prepare('SELECT COUNT(*) AS c FROM ledger_fts').get() as { c: number })?.c || 0
      );
      if (ledgerCount > 0 && ftsCount === 0) {
        const rows = this.db.prepare('SELECT * FROM decision_ledger WHERE active = 1').all() as Array<
          Record<string, unknown>
        >;
        const ins = this.db.prepare(
          'INSERT INTO ledger_fts(entry_id, workspace_key, category, title, summary, tags) VALUES(?, ?, ?, ?, ?, ?)'
        );
        for (const r of rows) {
          const tags = safeJsonParse<string[]>(r.tags_json as string, []);
          ins.run(
            String(r.id),
            String(r.workspace_key || 'global'),
            cleanCategory(r.category),
            String(r.title || ''),
            String(r.summary || ''),
            tags.join(' ')
          );
        }
      }
    } catch {
      // non-fatal FTS5 backfill guard
    }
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
    return rows.map((r) => this.mapLedgerRow(r));
  }

  insertLedgerEntry(entry: LedgerEntry): LedgerEntry {
    const category = cleanCategory(entry.category);
    const normalized: LedgerEntry = { ...entry, category };
    this.db
      .prepare(
        `INSERT INTO decision_ledger(id, title, summary, category, tags_json, workspace_dir, workspace_key, source_session_id, active, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        normalized.id,
        normalized.title,
        normalized.summary,
        category,
        JSON.stringify(normalized.tags || []),
        normalized.workspaceDir,
        normalized.workspaceKey,
        normalized.sourceSessionId,
        normalized.active ? 1 : 0,
        normalized.createdAt
      );
    try {
      this.db.prepare('DELETE FROM ledger_fts WHERE entry_id = ?').run(normalized.id);
      if (normalized.active) {
        this.db
          .prepare(
            'INSERT INTO ledger_fts(entry_id, workspace_key, category, title, summary, tags) VALUES(?, ?, ?, ?, ?, ?)'
          )
          .run(
            normalized.id,
            normalized.workspaceKey,
            category,
            normalized.title,
            normalized.summary,
            (normalized.tags || []).join(' ')
          );
      }
    } catch {}
    return normalized;
  }

  deleteLedgerEntry(id: string): boolean {
    try {
      this.db.prepare('DELETE FROM ledger_fts WHERE entry_id = ?').run(id);
    } catch {}
    const res = this.db.prepare('DELETE FROM decision_ledger WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  /**
   * Relevance-ranked cross-session memory recall combining SQLite FTS5 BM25
   * (for English/identifier terms) with CJK substring overlap scoring.
   */
  searchLedger(opts: {
    query?: string;
    workspaceDir?: string;
    category?: LedgerCategory;
    limit?: number;
  }): LedgerEntry[] {
    const limit = Math.min(Math.max(opts.limit ?? 5, 1), 50);
    const q = String(opts.query || '').trim();
    const wsKey = opts.workspaceDir?.trim() ? normalizeWorkspaceKey(opts.workspaceDir) : null;
    const category = opts.category ? cleanCategory(opts.category) : null;

    if (!q) {
      const base = this.listLedger(opts.workspaceDir, Math.max(limit * 3, 30));
      return (category ? base.filter((e) => e.category === category) : base).slice(0, limit);
    }

    const { asciiTerms, cjkTerms } = extractSearchTokens(q);
    const scoreById = new Map<string, { entry: LedgerEntry; score: number }>();

    // 1. FTS5 BM25 query for ASCII/identifier tokens
    if (asciiTerms.length > 0) {
      try {
        const ftsExpr = asciiTerms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
        const where: string[] = ['l.active = 1'];
        const params: Array<string | number> = [ftsExpr];
        if (wsKey) {
          where.push("(l.workspace_key = ? OR l.workspace_key = 'global')");
          params.push(wsKey);
        }
        if (category) {
          where.push('l.category = ?');
          params.push(category);
        }
        const rows = this.db
          .prepare(
            `SELECT l.*, bm25(ledger_fts) AS rank
             FROM decision_ledger l
             JOIN ledger_fts f ON f.entry_id = l.id
             WHERE ledger_fts MATCH ? AND ${where.join(' AND ')}
             ORDER BY rank ASC, l.created_at DESC
             LIMIT ?`
          )
          .all(...params, limit * 3) as Array<Record<string, unknown>>;

        for (const r of rows) {
          const entry = this.mapLedgerRow(r);
          // bm25 is more negative for better matches; convert to positive relevance
          const bm25Raw = Number(r.rank ?? 0);
          const relevance = Math.max(0.5, 10 - bm25Raw) + (wsKey && entry.workspaceKey === wsKey ? 2 : 0);
          scoreById.set(entry.id, { entry, score: relevance });
        }
      } catch {
        // fallback below if FTS syntax cannot parse unusual query
      }
    }

    // 2. CJK + substring fallback scoring across scoped entries
    const allScoped = this.listLedger(opts.workspaceDir, 200).filter((e) => !category || e.category === category);
    const lowerQ = q.toLowerCase();
    const allNeedles = Array.from(new Set([...asciiTerms, ...cjkTerms, ...(lowerQ.length >= 2 ? [lowerQ] : [])]));

    for (const entry of allScoped) {
      const hayTitle = entry.title.toLowerCase();
      const haySummary = entry.summary.toLowerCase();
      const hayTags = (entry.tags || []).join(' ').toLowerCase();
      let bonus = 0;
      for (const needle of allNeedles) {
        if (!needle) continue;
        if (hayTitle.includes(needle)) bonus += 4;
        if (hayTags.includes(needle)) bonus += 3;
        if (haySummary.includes(needle)) bonus += 2;
      }
      if (bonus > 0) {
        if (wsKey && entry.workspaceKey === wsKey) bonus += 1.5;
        const prev = scoreById.get(entry.id);
        scoreById.set(entry.id, { entry, score: (prev?.score ?? 0) + bonus });
      }
    }

    return Array.from(scoreById.values())
      .sort((a, b) => b.score - a.score || b.entry.createdAt.localeCompare(a.entry.createdAt))
      .slice(0, limit)
      .map((x) => x.entry);
  }

  // ==================== EXTERNAL MCP SERVERS (v4.1) ====================

  private mapExternalMcpRow(r: Record<string, unknown>): ExternalMcpServer {
    return {
      id: String(r.id),
      name: String(r.name),
      transport: r.transport === 'streamable_http' ? 'streamable_http' : 'stdio',
      command: String(r.command || ''),
      args: safeJsonParse<string[]>(r.args_json as string, []),
      url: String(r.url || ''),
      enabled: Boolean(r.enabled),
      readOnly: Boolean(r.read_only),
      lastStatus:
        r.last_status === 'online' || r.last_status === 'error' ? r.last_status : 'unknown',
      lastError: r.last_error ? String(r.last_error) : null,
      cachedTools: safeJsonParse<ExternalMcpToolSummary[]>(r.cached_tools_json as string, []),
      lastProbedAt: r.last_probed_at ? String(r.last_probed_at) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listExternalMcpServers(): ExternalMcpServer[] {
    const rows = this.db
      .prepare('SELECT * FROM external_mcp_servers ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapExternalMcpRow(r));
  }

  getExternalMcpServer(id: string): ExternalMcpServer | null {
    const row = this.db.prepare('SELECT * FROM external_mcp_servers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapExternalMcpRow(row) : null;
  }

  upsertExternalMcpServer(srv: ExternalMcpServer): ExternalMcpServer {
    const ts = srv.updatedAt || nowIso();
    this.db
      .prepare(
        `INSERT INTO external_mcp_servers(
          id, name, transport, command, args_json, url, enabled, read_only,
          last_status, last_error, cached_tools_json, last_probed_at, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          transport = excluded.transport,
          command = excluded.command,
          args_json = excluded.args_json,
          url = excluded.url,
          enabled = excluded.enabled,
          read_only = excluded.read_only,
          last_status = excluded.last_status,
          last_error = excluded.last_error,
          cached_tools_json = excluded.cached_tools_json,
          last_probed_at = excluded.last_probed_at,
          updated_at = excluded.updated_at`
      )
      .run(
        srv.id,
        srv.name,
        srv.transport,
        srv.command || '',
        JSON.stringify(srv.args || []),
        srv.url || '',
        srv.enabled ? 1 : 0,
        srv.readOnly ? 1 : 0,
        srv.lastStatus || 'unknown',
        srv.lastError,
        JSON.stringify(srv.cachedTools || []),
        srv.lastProbedAt,
        srv.createdAt,
        ts
      );
    return { ...srv, updatedAt: ts };
  }

  deleteExternalMcpServer(id: string): boolean {
    const res = this.db.prepare('DELETE FROM external_mcp_servers WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }
}

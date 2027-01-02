import type { DatabaseSync } from 'node:sqlite';
import type {
  BehaviorEvent,
  Delivery,
  Message,
  TelemetryEvent,
  TraceEvent,
  TurnTelemetry,
} from '../../shared/schemas.js';
import { nowIso, safeJsonParse, uid } from '../utils/ids.js';

/**
 * Modular repository owning messages, messages_fts, deliveries, traces, behaviors, and telemetry.
 */
export class MessagesTelemetryRepo {
  constructor(private readonly db: DatabaseSync) {}

  private attachDeliveries(msgs: Message[]): Message[] {
    if (msgs.length === 0) return msgs;
    const placeholders = msgs.map(() => '?').join(',');
    const ids = msgs.map((m) => m.id);
    const rows = this.db
      .prepare(`SELECT * FROM deliveries WHERE message_id IN (${placeholders}) ORDER BY at ASC`)
      .all(...ids) as Array<Record<string, unknown>>;
    const byMsg = new Map<string, Delivery[]>();
    for (const r of rows) {
      const mid = String(r.message_id);
      const list = byMsg.get(mid) || [];
      list.push({
        id: String(r.id),
        messageId: mid,
        targetAgentId: String(r.target_agent_id),
        transport: String(r.transport),
        status: r.status as Delivery['status'],
        durationMs: r.duration_ms != null ? Number(r.duration_ms) : null,
        error: r.error ? String(r.error) : null,
        at: String(r.at),
      });
      byMsg.set(mid, list);
    }
    return msgs.map((m) => ({ ...m, deliveries: byMsg.get(m.id) || [] }));
  }

  private mapMessageRow(r: Record<string, unknown>): Message {
    return {
      id: String(r.id),
      channelId: String(r.channel_id),
      sessionId: r.session_id ? String(r.session_id) : null,
      senderId: String(r.sender_id),
      content: String(r.content),
      mentions: safeJsonParse<string[]>(r.mentions_json as string, []),
      replyTo: r.reply_to ? String(r.reply_to) : null,
      threadId: r.thread_id ? String(r.thread_id) : null,
      hopCount: Number(r.hop_count || 0),
      roundNumber: r.round_number != null ? Number(r.round_number) : null,
      sourceTransport: String(r.source_transport || 'web'),
      payload: safeJsonParse<Record<string, unknown> | null>(r.payload_json as string, null),
      deliveries: [],
      createdAt: String(r.created_at),
    };
  }

  insertMessageRow(msg: Message): Message {
    this.db
      .prepare(
        `INSERT INTO messages(
          id, channel_id, session_id, sender_id, content, mentions_json,
          reply_to, thread_id, hop_count, round_number, source_transport, payload_json, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        msg.id,
        msg.channelId,
        msg.sessionId,
        msg.senderId,
        msg.content,
        JSON.stringify(msg.mentions || []),
        msg.replyTo,
        msg.threadId,
        msg.hopCount,
        msg.roundNumber,
        msg.sourceTransport,
        msg.payload ? JSON.stringify(msg.payload) : null,
        msg.createdAt
      );
    this.db
      .prepare('INSERT INTO messages_fts(message_id, session_id, channel_id, sender_id, content) VALUES(?, ?, ?, ?, ?)')
      .run(msg.id, msg.sessionId ?? '', msg.channelId, msg.senderId, msg.content);

    for (const del of msg.deliveries || []) {
      this.upsertDelivery(del);
    }
    return msg;
  }

  updateMessagePayload(messageId: string, payload: Record<string, unknown> | null): Message | null {
    this.db
      .prepare('UPDATE messages SET payload_json = ? WHERE id = ?')
      .run(payload ? JSON.stringify(payload) : null, messageId);
    return this.getMessage(messageId);
  }

  getMessage(id: string): Message | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.attachDeliveries([this.mapMessageRow(row)])[0] ?? null;
  }

  listMessages(filter: { sessionId?: string | null; channelId?: string | null; limit?: number } = {}): Message[] {
    const limit = Math.min(Math.max(filter.limit ?? 500, 1), 2000);
    let rows: Array<Record<string, unknown>>;
    if (filter.sessionId) {
      rows = this.db
        .prepare(
          'SELECT * FROM (SELECT * FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at ASC'
        )
        .all(filter.sessionId, limit) as Array<Record<string, unknown>>;
    } else if (filter.channelId) {
      rows = this.db
        .prepare(
          'SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at ASC'
        )
        .all(filter.channelId, limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare('SELECT * FROM (SELECT * FROM messages ORDER BY created_at DESC LIMIT ?) ORDER BY created_at ASC')
        .all(limit) as Array<Record<string, unknown>>;
    }
    return this.attachDeliveries(rows.map((r) => this.mapMessageRow(r)));
  }

  upsertDelivery(del: Delivery): Delivery {
    this.db
      .prepare(
        `INSERT INTO deliveries(id, message_id, target_agent_id, transport, status, duration_ms, error, at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           transport = excluded.transport,
           status = excluded.status,
           duration_ms = excluded.duration_ms,
           error = excluded.error,
           at = excluded.at`
      )
      .run(
        del.id,
        del.messageId,
        del.targetAgentId,
        del.transport,
        del.status,
        del.durationMs,
        del.error,
        del.at
      );
    return del;
  }

  searchMessages(filter: {
    q?: string;
    sessionId?: string;
    channelId?: string;
    senderId?: string;
    limit?: number;
  }): { totalMatched: number; messages: Message[] } {
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (filter.sessionId) {
      where.push('m.session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.channelId) {
      where.push('m.channel_id = ?');
      params.push(filter.channelId);
    }
    if (filter.senderId) {
      where.push('m.sender_id = ?');
      params.push(filter.senderId.toLowerCase());
    }

    const q = (filter.q || '').trim();
    const isAsciiWordQuery = q.length >= 2 && /^[\x20-\x7E]+$/.test(q);

    if (q && isAsciiWordQuery) {
      const ftsPhrase = `"${q.replace(/"/g, '""')}"`;
      const clause = where.length ? `AND ${where.join(' AND ')}` : '';
      const totalRow = this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM messages m JOIN messages_fts f ON f.message_id = m.id WHERE messages_fts MATCH ? ${clause}`
        )
        .get(ftsPhrase, ...params) as { c: number };
      const rows = this.db
        .prepare(
          `SELECT m.* FROM messages m JOIN messages_fts f ON f.message_id = m.id WHERE messages_fts MATCH ? ${clause} ORDER BY m.created_at DESC LIMIT ?`
        )
        .all(ftsPhrase, ...params, limit) as Array<Record<string, unknown>>;
      return {
        totalMatched: Number(totalRow?.c || 0),
        messages: this.attachDeliveries(rows.map((r) => this.mapMessageRow(r))),
      };
    }

    if (q) {
      where.push("(m.content LIKE ? OR m.sender_id LIKE ? OR COALESCE(m.payload_json, '') LIKE ?)");
      const pat = `%${q}%`;
      params.push(pat, pat, pat);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS c FROM messages m ${whereSql}`).get(...params) as {
      c: number;
    };
    const rows = this.db
      .prepare(`SELECT m.* FROM messages m ${whereSql} ORDER BY m.created_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;

    return {
      totalMatched: Number(totalRow?.c || 0),
      messages: this.attachDeliveries(rows.map((r) => this.mapMessageRow(r))),
    };
  }

  // ==================== TRACES, BEHAVIORS, TELEMETRY ====================

  addTrace(input: Omit<TraceEvent, 'id' | 'timestamp'>): TraceEvent {
    const ev: TraceEvent = {
      id: uid('trc'),
      timestamp: nowIso(),
      ...input,
    };
    this.db
      .prepare(
        'INSERT INTO traces(id, level, session_id, message_id, sender_id, target_id, summary, timestamp) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(ev.id, ev.level, ev.sessionId, ev.messageId, ev.senderId, ev.targetId, ev.summary, ev.timestamp);
    this.db
      .prepare('DELETE FROM traces WHERE id NOT IN (SELECT id FROM traces ORDER BY timestamp DESC LIMIT 1000)')
      .run();
    return ev;
  }

  listTraces(limit = 200): TraceEvent[] {
    const rows = this.db.prepare('SELECT * FROM traces ORDER BY timestamp DESC LIMIT ?').all(limit) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      level: (r.level as TraceEvent['level']) || 'info',
      sessionId: r.session_id ? String(r.session_id) : null,
      messageId: r.message_id ? String(r.message_id) : null,
      senderId: r.sender_id ? String(r.sender_id) : null,
      targetId: r.target_id ? String(r.target_id) : null,
      summary: String(r.summary),
      timestamp: String(r.timestamp),
    }));
  }

  addBehavior(input: Omit<BehaviorEvent, 'id' | 'timestamp'>): BehaviorEvent {
    const ev: BehaviorEvent = {
      id: uid('beh'),
      timestamp: nowIso(),
      ...input,
    };
    this.db
      .prepare(
        'INSERT INTO behaviors(id, agent_id, action, channel_id, session_id, target_id, level, detail, meta_json, timestamp) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        ev.id,
        ev.agentId,
        ev.action,
        ev.channelId,
        ev.sessionId,
        ev.targetId,
        ev.level,
        ev.detail,
        ev.meta ? JSON.stringify(ev.meta) : null,
        ev.timestamp
      );
    this.db
      .prepare('DELETE FROM behaviors WHERE id NOT IN (SELECT id FROM behaviors ORDER BY timestamp DESC LIMIT 2000)')
      .run();
    return ev;
  }

  listBehaviors(limit = 150): BehaviorEvent[] {
    const rows = this.db.prepare('SELECT * FROM behaviors ORDER BY timestamp DESC LIMIT ?').all(limit) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      action: String(r.action),
      channelId: r.channel_id ? String(r.channel_id) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      targetId: r.target_id ? String(r.target_id) : null,
      level: (r.level as BehaviorEvent['level']) || 'info',
      detail: String(r.detail),
      meta: safeJsonParse<Record<string, unknown> | null>(r.meta_json as string, null),
      timestamp: String(r.timestamp),
    }));
  }

  addTelemetry(ev: Omit<TelemetryEvent, 'id' | 'createdAt'>): TelemetryEvent {
    const full: TelemetryEvent = {
      id: uid('tel'),
      createdAt: nowIso(),
      ...ev,
    };
    this.db
      .prepare(
        `INSERT INTO telemetry_events(
          id, session_id, agent_id, provider_id, ok, duration_ms, context_mode,
          context_chars, estimated_full_chars, input_tokens, output_tokens, error_code, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        full.id,
        full.sessionId,
        full.agentId,
        full.providerId,
        full.ok ? 1 : 0,
        full.durationMs,
        full.contextMode,
        full.contextChars,
        full.estimatedFullChars,
        full.inputTokens,
        full.outputTokens,
        full.errorCode,
        full.createdAt
      );
    return full;
  }

  addTurnTelemetry(input: Omit<TurnTelemetry, 'id' | 'createdAt'>): TurnTelemetry {
    const rec: TurnTelemetry = {
      id: uid('ttel'),
      createdAt: nowIso(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO turn_telemetry(
          id, session_id, message_id, agent_id, provider_id, model, debate_preset,
          duration_ms, prompt_chars, reply_chars, est_input_tokens, est_output_tokens,
          estimated, context_saved_chars, verify_passed, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.sessionId,
        rec.messageId,
        rec.agentId,
        rec.providerId,
        rec.model,
        rec.debatePreset,
        rec.durationMs,
        rec.promptChars,
        rec.replyChars,
        rec.estInputTokens,
        rec.estOutputTokens,
        rec.estimated ? 1 : 0,
        rec.contextSavedChars,
        rec.verifyPassed === null ? null : rec.verifyPassed ? 1 : 0,
        rec.createdAt
      );
    return rec;
  }

  listTurnTelemetry(opts: { sessionId?: string; limit?: number } = {}): TurnTelemetry[] {
    const limit = Math.min(2000, Math.max(1, opts.limit ?? 500));
    const rows = (
      opts.sessionId
        ? this.db
            .prepare('SELECT * FROM turn_telemetry WHERE session_id = ? ORDER BY created_at ASC LIMIT ?')
            .all(opts.sessionId, limit)
        : this.db.prepare('SELECT * FROM turn_telemetry ORDER BY created_at DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: r.session_id ? String(r.session_id) : null,
      messageId: r.message_id ? String(r.message_id) : null,
      agentId: String(r.agent_id),
      providerId: String(r.provider_id),
      model: String(r.model || ''),
      debatePreset: String(r.debate_preset || 'balanced'),
      durationMs: Number(r.duration_ms || 0),
      promptChars: Number(r.prompt_chars || 0),
      replyChars: Number(r.reply_chars || 0),
      estInputTokens: Number(r.est_input_tokens || 0),
      estOutputTokens: Number(r.est_output_tokens || 0),
      estimated: Boolean(r.estimated),
      contextSavedChars: Number(r.context_saved_chars || 0),
      verifyPassed: r.verify_passed === null || r.verify_passed === undefined ? null : Boolean(r.verify_passed),
      createdAt: String(r.created_at),
    }));
  }

  markLatestTurnTelemetryVerify(sessionId: string, passed: boolean): void {
    const latest = this.db
      .prepare('SELECT id FROM turn_telemetry WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(sessionId) as { id?: string } | undefined;
    if (latest?.id) {
      this.db.prepare('UPDATE turn_telemetry SET verify_passed = ? WHERE id = ?').run(passed ? 1 : 0, latest.id);
    }
  }
}

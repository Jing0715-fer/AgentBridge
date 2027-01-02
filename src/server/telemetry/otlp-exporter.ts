import crypto from 'node:crypto';
import { redactObjectDeep } from '../security/dlp-redactor.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, safeJsonParse, uid } from '../utils/ids.js';

export type SpanKind = 'agent_turn' | 'builtin_tool' | 'verify_gate' | 'dlp_guard' | 'failover';

export interface SessionSpanRecord {
  id: string;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  sessionId: string | null;
  kind: SpanKind;
  name: string;
  status: 'ok' | 'error';
  startMs: number;
  endMs: number;
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
  createdAt: string;
}

export interface OtlpExporterConfig {
  enabled: boolean;
  endpoint: string;
  serviceName: string;
  headersEnv: string;
}

const SPANS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_spans (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  session_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_spans_sess ON session_spans(session_id, start_ms ASC);
`;

function ensureSpansTable(store: AgentBridgeStore): void {
  store.db.exec(SPANS_SCHEMA_SQL);
}

function deterministicTraceId(sessionId: string | null): string {
  return crypto
    .createHash('sha256')
    .update(sessionId || 'agentbridge-global')
    .digest('hex')
    .slice(0, 32);
}

function randomSpanId(): string {
  return crypto.randomBytes(8).toString('hex');
}

function mapSpanRow(r: Record<string, unknown>): SessionSpanRecord {
  return {
    id: String(r.id),
    traceId: String(r.trace_id),
    spanId: String(r.span_id),
    parentSpanId: r.parent_span_id ? String(r.parent_span_id) : null,
    sessionId: r.session_id ? String(r.session_id) : null,
    kind: String(r.kind) as SpanKind,
    name: String(r.name),
    status: String(r.status) === 'error' ? 'error' : 'ok',
    startMs: Number(r.start_ms ?? 0),
    endMs: Number(r.end_ms ?? 0),
    durationMs: Number(r.duration_ms ?? 0),
    attributes: safeJsonParse<Record<string, string | number | boolean>>(r.attributes_json as string, {}),
    createdAt: String(r.created_at),
  };
}

export function getOtlpConfig(store: AgentBridgeStore): OtlpExporterConfig {
  const envEndpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim();
  const defaults: OtlpExporterConfig = {
    enabled: Boolean(envEndpoint),
    endpoint: envEndpoint,
    serviceName: 'agentbridge-hub',
    headersEnv: '',
  };
  try {
    const row = store.db.prepare("SELECT value FROM meta_kv WHERE key = 'otlp_config'").get() as
      | { value?: string }
      | undefined;
    if (!row?.value) return defaults;
    const parsed = safeJsonParse<Partial<OtlpExporterConfig>>(row.value, {});
    return {
      enabled: parsed.enabled ?? defaults.enabled,
      endpoint: typeof parsed.endpoint === 'string' ? parsed.endpoint : defaults.endpoint,
      serviceName: parsed.serviceName?.trim() || defaults.serviceName,
      headersEnv: typeof parsed.headersEnv === 'string' ? parsed.headersEnv : '',
    };
  } catch {
    return defaults;
  }
}

export function saveOtlpConfig(store: AgentBridgeStore, patch: Partial<OtlpExporterConfig>): OtlpExporterConfig {
  const cur = getOtlpConfig(store);
  const next: OtlpExporterConfig = {
    enabled: patch.enabled ?? cur.enabled,
    endpoint: patch.endpoint !== undefined ? patch.endpoint.trim() : cur.endpoint,
    serviceName: patch.serviceName?.trim() || cur.serviceName,
    headersEnv: patch.headersEnv !== undefined ? patch.headersEnv.trim() : cur.headersEnv,
  };
  if (next.endpoint) {
    const check = validateOutboundUrl(next.endpoint, { allowLoopback: true });
    if (!check.ok) throw new Error(check.error);
  }
  store.db
    .prepare("INSERT INTO meta_kv(key, value) VALUES('otlp_config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify(next));
  return next;
}

export function recordSessionSpan(
  store: AgentBridgeStore,
  input: {
    sessionId: string | null;
    kind: SpanKind;
    name: string;
    status: 'ok' | 'error';
    startMs: number;
    endMs: number;
    parentSpanId?: string | null;
    attributes?: Record<string, string | number | boolean | null | undefined>;
  }
): SessionSpanRecord {
  ensureSpansTable(store);
  const cleanAttrs: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(input.attributes || {})) {
    if (v === null || v === undefined) continue;
    cleanAttrs[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  const safeAttrs = redactObjectDeep(cleanAttrs, store.security.getDlpPolicy()).value;
  const startMs = Math.max(0, Math.trunc(input.startMs));
  const endMs = Math.max(startMs + 1, Math.trunc(input.endMs));
  const rec: SessionSpanRecord = {
    id: uid('spn'),
    traceId: deterministicTraceId(input.sessionId),
    spanId: randomSpanId(),
    parentSpanId: input.parentSpanId ?? null,
    sessionId: input.sessionId,
    kind: input.kind,
    name: input.name.slice(0, 120),
    status: input.status,
    startMs,
    endMs,
    durationMs: Math.max(1, endMs - startMs),
    attributes: safeAttrs,
    createdAt: nowIso(),
  };

  store.db
    .prepare(
      `INSERT INTO session_spans
        (id, trace_id, span_id, parent_span_id, session_id, kind, name, status, start_ms, end_ms, duration_ms, attributes_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      rec.id,
      rec.traceId,
      rec.spanId,
      rec.parentSpanId,
      rec.sessionId,
      rec.kind,
      rec.name,
      rec.status,
      rec.startMs,
      rec.endMs,
      rec.durationMs,
      JSON.stringify(rec.attributes),
      rec.createdAt
    );

  store.db
    .prepare(`DELETE FROM session_spans WHERE id NOT IN (SELECT id FROM session_spans ORDER BY start_ms DESC LIMIT 2000)`)
    .run();

  const cfg = getOtlpConfig(store);
  if (cfg.enabled && cfg.endpoint) {
    void exportSpansToOtlp(store, [rec]).catch(() => {});
  }
  return rec;
}

export function listSessionSpans(store: AgentBridgeStore, sessionId: string, limit = 150): SessionSpanRecord[] {
  ensureSpansTable(store);
  const rows = store.db
    .prepare('SELECT * FROM session_spans WHERE session_id = ? ORDER BY start_ms ASC LIMIT ?')
    .all(sessionId, Math.max(1, Math.min(300, limit))) as Array<Record<string, unknown>>;
  return rows.map(mapSpanRow);
}

/**
 * Builds an ordered waterfall timeline for a session, combining recorded spans with synthesized
 * telemetry / verification spans when explicit spans were not yet captured.
 */
export function buildSessionWaterfall(store: AgentBridgeStore, sessionId: string) {
  const sess = store.getSession(sessionId);
  if (!sess) return null;

  const recorded = listSessionSpans(store, sessionId, 200);
  const spans: SessionSpanRecord[] = [...recorded];
  const hasTurnSpans = recorded.some((s) => s.kind === 'agent_turn');
  const hasVerifySpans = recorded.some((s) => s.kind === 'verify_gate');
  const traceId = deterministicTraceId(sessionId);

  if (!hasTurnSpans) {
    const tele = store.listTurnTelemetry({ sessionId, limit: 80 });
    for (const t of tele) {
      const endMs = new Date(t.createdAt).getTime();
      const dur = Math.max(1, t.durationMs || 1);
      const startMs = Math.max(0, endMs - dur);
      spans.push({
        id: `syn_${t.id}`,
        traceId,
        spanId: crypto.createHash('sha256').update(t.id).digest('hex').slice(0, 16),
        parentSpanId: null,
        sessionId,
        kind: 'agent_turn',
        name: `@${t.agentId} (${t.providerId})`,
        status: t.verifyPassed === false ? 'error' : 'ok',
        startMs,
        endMs,
        durationMs: dur,
        attributes: {
          agentId: t.agentId,
          providerId: t.providerId,
          model: t.model,
          estInputTokens: t.estInputTokens,
          estOutputTokens: t.estOutputTokens,
          contextSavedChars: t.contextSavedChars,
        },
        createdAt: t.createdAt,
      });
    }
  }

  if (!hasVerifySpans) {
    const verifs = store.listVerificationRuns(sessionId, 30);
    for (const v of verifs) {
      const endMs = new Date(v.at).getTime();
      const dur = Math.max(1, v.durationMs || 1);
      spans.push({
        id: `syn_${v.id}`,
        traceId,
        spanId: crypto.createHash('sha256').update(v.id).digest('hex').slice(0, 16),
        parentSpanId: null,
        sessionId,
        kind: 'verify_gate',
        name: `verify: ${v.command.slice(0, 48)}`,
        status: v.ok ? 'ok' : 'error',
        startMs: Math.max(0, endMs - dur),
        endMs,
        durationMs: dur,
        attributes: { command: v.command, exitCode: v.exitCode, ok: v.ok },
        createdAt: v.at,
      });
    }
  }

  spans.sort((a, b) => a.startMs - b.startMs);
  const minStartMs = spans.length > 0 ? spans[0]!.startMs : Date.now();
  const maxEndMs = spans.length > 0 ? Math.max(...spans.map((s) => s.endMs)) : minStartMs + 1;
  const totalSpanMs = Math.max(1, maxEndMs - minStartMs);
  const byKind: Record<string, { count: number; totalDurationMs: number }> = {};
  for (const s of spans) {
    const cur = byKind[s.kind] || { count: 0, totalDurationMs: 0 };
    cur.count += 1;
    cur.totalDurationMs += s.durationMs;
    byKind[s.kind] = cur;
  }

  return {
    sessionId,
    title: sess.title,
    traceId,
    minStartMs,
    maxEndMs,
    totalSpanMs,
    spanCount: spans.length,
    byKind,
    spans,
  };
}

function toOtlpAttr(key: string, val: string | number | boolean) {
  if (typeof val === 'boolean') return { key, value: { boolValue: val } };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { key, value: { intValue: String(val) } } : { key, value: { doubleValue: val } };
  }
  return { key, value: { stringValue: String(val) } };
}

export function buildOtlpJsonPayload(
  spans: SessionSpanRecord[],
  serviceName: string,
  store: AgentBridgeStore
): Record<string, unknown> {
  const dlpPolicy = store.security.getDlpPolicy();
  const safeSpans = spans.map((s) => {
    const clean = redactObjectDeep({ name: s.name, attributes: s.attributes }, dlpPolicy).value;
    return {
      traceId: s.traceId,
      spanId: s.spanId,
      ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
      name: clean.name,
      kind: 1,
      startTimeUnixNano: `${BigInt(Math.max(0, s.startMs)) * 1_000_000n}`,
      endTimeUnixNano: `${BigInt(Math.max(1, s.endMs)) * 1_000_000n}`,
      attributes: [
        toOtlpAttr('agentbridge.span.kind', s.kind),
        ...(s.sessionId ? [toOtlpAttr('agentbridge.session.id', s.sessionId)] : []),
        ...Object.entries(clean.attributes).map(([k, v]) => toOtlpAttr(k, v)),
      ],
      status: { code: s.status === 'error' ? 2 : 1 },
    };
  });

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            toOtlpAttr('service.name', serviceName || 'agentbridge-hub'),
            toOtlpAttr('service.version', '4.4.0'),
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'agentbridge.observability', version: '4.4.0' },
            spans: safeSpans,
          },
        ],
      },
    ],
  };
}

function parseHeadersFromEnv(envName: string): Record<string, string> {
  if (!envName || !/^[A-Z_][A-Z0-9_]*$/.test(envName)) return {};
  const raw = (process.env[envName] || '').trim();
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

export async function exportSpansToOtlp(
  store: AgentBridgeStore,
  spans: SessionSpanRecord[],
  overrideEndpoint?: string
): Promise<{ ok: boolean; statusCode: number | null; exportedCount: number; error?: string }> {
  const cfg = getOtlpConfig(store);
  const endpoint = (overrideEndpoint || cfg.endpoint || '').trim();
  if (!endpoint) {
    return { ok: false, statusCode: null, exportedCount: 0, error: '未配置 OTLP Endpoint' };
  }
  const urlCheck = validateOutboundUrl(endpoint, { allowLoopback: true });
  if (!urlCheck.ok) {
    return { ok: false, statusCode: null, exportedCount: 0, error: urlCheck.error };
  }

  const payload = buildOtlpJsonPayload(spans, cfg.serviceName, store);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...parseHeadersFromEnv(cfg.headersEnv),
    };
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return {
      ok: resp.ok,
      statusCode: resp.status,
      exportedCount: resp.ok ? spans.length : 0,
      ...(resp.ok ? {} : { error: `HTTP ${resp.status}` }),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: null,
      exportedCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

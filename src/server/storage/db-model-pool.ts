import type { DatabaseSync } from 'node:sqlite';
import { nowIso, safeJsonParse } from '../utils/ids.js';

export type ModelCapabilityTag = 'coding' | 'vision' | 'reasoning' | 'fast' | 'long_context';
export type RoutingStrategy = 'cost_first' | 'latency_first' | 'balanced' | 'quality_first';
export type ModelProtocol = 'openai_compat' | 'anthropic' | 'gemini_native';

export const VALID_MODEL_PROTOCOLS: readonly ModelProtocol[] = [
  'openai_compat',
  'anthropic',
  'gemini_native',
] as const;

export const VALID_CAPABILITY_TAGS: readonly ModelCapabilityTag[] = [
  'coding',
  'vision',
  'reasoning',
  'fast',
  'long_context',
] as const;

export const VALID_ROUTING_STRATEGIES: readonly RoutingStrategy[] = [
  'cost_first',
  'latency_first',
  'balanced',
  'quality_first',
] as const;

export interface ModelEndpoint {
  id: string;
  name: string;
  enabled: boolean;
  protocol: ModelProtocol;
  baseUrl: string;
  apiKeyEnv: string;
  defaultModel: string;
  models: string[];
  capabilities: ModelCapabilityTag[];
  costInputPer1m: number;
  costOutputPer1m: number;
  priority: number;
  timeoutMs: number;
  supportsVision: boolean;
  supportsTools: boolean;
  enableBuiltinTools: boolean;
  lastLatencyMs: number | null;
  lastHealthOk: boolean | null;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoutingPolicy {
  id: string;
  name: string;
  strategy: RoutingStrategy;
  capabilityRules: Record<string, string[]>;
  fallbackOrder: string[];
  updatedAt: string;
}

const MODEL_POOL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS model_endpoints (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  base_url TEXT NOT NULL,
  api_key_env TEXT NOT NULL DEFAULT '',
  default_model TEXT NOT NULL,
  models_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  cost_input_per_1m REAL NOT NULL DEFAULT 0,
  cost_output_per_1m REAL NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 100,
  timeout_ms INTEGER NOT NULL DEFAULT 180000,
  supports_vision INTEGER NOT NULL DEFAULT 0,
  supports_tools INTEGER NOT NULL DEFAULT 1,
  last_latency_ms INTEGER,
  last_health_ok INTEGER,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS routing_policies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  strategy TEXT NOT NULL DEFAULT 'balanced',
  capability_rules_json TEXT NOT NULL DEFAULT '{}',
  fallback_order_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
`;

function mapEndpointRow(row: Record<string, unknown>): ModelEndpoint {
  const rawCaps = safeJsonParse<string[]>(row.capabilities_json as string, []);
  const capabilities = rawCaps.filter((c): c is ModelCapabilityTag =>
    (VALID_CAPABILITY_TAGS as readonly string[]).includes(c)
  );
  const rawProto = String(row.protocol || 'openai_compat');
  const protocol: ModelProtocol = (VALID_MODEL_PROTOCOLS as readonly string[]).includes(rawProto)
    ? (rawProto as ModelProtocol)
    : 'openai_compat';
  return {
    id: String(row.id),
    name: String(row.name),
    enabled: Boolean(row.enabled),
    protocol,
    baseUrl: String(row.base_url),
    apiKeyEnv: String(row.api_key_env ?? ''),
    defaultModel: String(row.default_model),
    models: safeJsonParse<string[]>(row.models_json as string, []),
    capabilities,
    costInputPer1m: Number(row.cost_input_per_1m ?? 0),
    costOutputPer1m: Number(row.cost_output_per_1m ?? 0),
    priority: Number(row.priority ?? 100),
    timeoutMs: Number(row.timeout_ms ?? 180_000),
    supportsVision: Boolean(row.supports_vision) || capabilities.includes('vision'),
    supportsTools: row.supports_tools === 0 ? false : true,
    enableBuiltinTools: row.enable_builtin_tools === 0 ? false : true,
    lastLatencyMs: row.last_latency_ms == null ? null : Number(row.last_latency_ms),
    lastHealthOk: row.last_health_ok == null ? null : Boolean(row.last_health_ok),
    lastCheckedAt: (row.last_checked_at as string) || null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export class ModelPoolRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(MODEL_POOL_SCHEMA_SQL);
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(model_endpoints)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!cols.has('protocol')) {
      this.db.exec("ALTER TABLE model_endpoints ADD COLUMN protocol TEXT NOT NULL DEFAULT 'openai_compat'");
    }
    if (!cols.has('enable_builtin_tools')) {
      this.db.exec('ALTER TABLE model_endpoints ADD COLUMN enable_builtin_tools INTEGER NOT NULL DEFAULT 1');
    }
  }

  listEndpoints(): ModelEndpoint[] {
    const rows = this.db
      .prepare('SELECT * FROM model_endpoints ORDER BY priority ASC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapEndpointRow);
  }

  getEndpoint(id: string): ModelEndpoint | null {
    const row = this.db.prepare('SELECT * FROM model_endpoints WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapEndpointRow(row) : null;
  }

  upsertEndpoint(ep: ModelEndpoint): ModelEndpoint {
    const caps = Array.from(new Set(ep.capabilities));
    const supportsVision = ep.supportsVision || caps.includes('vision');
    this.db
      .prepare(
        `INSERT INTO model_endpoints (
          id, name, enabled, protocol, base_url, api_key_env, default_model, models_json,
          capabilities_json, cost_input_per_1m, cost_output_per_1m, priority,
          timeout_ms, supports_vision, supports_tools, enable_builtin_tools, last_latency_ms,
          last_health_ok, last_checked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          enabled = excluded.enabled,
          protocol = excluded.protocol,
          base_url = excluded.base_url,
          api_key_env = excluded.api_key_env,
          default_model = excluded.default_model,
          models_json = excluded.models_json,
          capabilities_json = excluded.capabilities_json,
          cost_input_per_1m = excluded.cost_input_per_1m,
          cost_output_per_1m = excluded.cost_output_per_1m,
          priority = excluded.priority,
          timeout_ms = excluded.timeout_ms,
          supports_vision = excluded.supports_vision,
          supports_tools = excluded.supports_tools,
          enable_builtin_tools = excluded.enable_builtin_tools,
          last_latency_ms = excluded.last_latency_ms,
          last_health_ok = excluded.last_health_ok,
          last_checked_at = excluded.last_checked_at,
          updated_at = excluded.updated_at`
      )
      .run(
        ep.id,
        ep.name,
        ep.enabled ? 1 : 0,
        ep.protocol || 'openai_compat',
        ep.baseUrl,
        ep.apiKeyEnv,
        ep.defaultModel,
        JSON.stringify(ep.models || []),
        JSON.stringify(caps),
        ep.costInputPer1m,
        ep.costOutputPer1m,
        ep.priority,
        ep.timeoutMs,
        supportsVision ? 1 : 0,
        ep.supportsTools ? 1 : 0,
        ep.enableBuiltinTools === false ? 0 : 1,
        ep.lastLatencyMs,
        ep.lastHealthOk == null ? null : ep.lastHealthOk ? 1 : 0,
        ep.lastCheckedAt,
        ep.createdAt,
        ep.updatedAt
      );
    return this.getEndpoint(ep.id)!;
  }

  deleteEndpoint(id: string): boolean {
    const res = this.db.prepare('DELETE FROM model_endpoints WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  updateProbeResult(
    id: string,
    probe: { ok: boolean; latencyMs: number | null; models?: string[] }
  ): ModelEndpoint | null {
    const existing = this.getEndpoint(id);
    if (!existing) return null;
    const ts = nowIso();
    const nextModels = probe.models && probe.models.length > 0 ? probe.models : existing.models;
    this.db
      .prepare(
        `UPDATE model_endpoints
         SET last_health_ok = ?, last_latency_ms = ?, models_json = ?, last_checked_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(probe.ok ? 1 : 0, probe.latencyMs, JSON.stringify(nextModels), ts, ts, id);
    return this.getEndpoint(id);
  }

  getRoutingPolicy(id = 'default'): RoutingPolicy {
    const row = this.db.prepare('SELECT * FROM routing_policies WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      return {
        id,
        name: 'Default Pool Routing',
        strategy: 'balanced',
        capabilityRules: {},
        fallbackOrder: [],
        updatedAt: nowIso(),
      };
    }
    const rawStrat = String(row.strategy || 'balanced');
    const strategy: RoutingStrategy = (VALID_ROUTING_STRATEGIES as readonly string[]).includes(rawStrat)
      ? (rawStrat as RoutingStrategy)
      : 'balanced';
    return {
      id: String(row.id),
      name: String(row.name),
      strategy,
      capabilityRules: safeJsonParse<Record<string, string[]>>(row.capability_rules_json as string, {}),
      fallbackOrder: safeJsonParse<string[]>(row.fallback_order_json as string, []),
      updatedAt: String(row.updated_at),
    };
  }

  saveRoutingPolicy(policy: Partial<RoutingPolicy> & { id?: string }): RoutingPolicy {
    const id = policy.id || 'default';
    const current = this.getRoutingPolicy(id);
    const next: RoutingPolicy = {
      id,
      name: policy.name ?? current.name,
      strategy: policy.strategy ?? current.strategy,
      capabilityRules: policy.capabilityRules ?? current.capabilityRules,
      fallbackOrder: policy.fallbackOrder ?? current.fallbackOrder,
      updatedAt: nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO routing_policies (id, name, strategy, capability_rules_json, fallback_order_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           strategy = excluded.strategy,
           capability_rules_json = excluded.capability_rules_json,
           fallback_order_json = excluded.fallback_order_json,
           updated_at = excluded.updated_at`
      )
      .run(
        next.id,
        next.name,
        next.strategy,
        JSON.stringify(next.capabilityRules),
        JSON.stringify(next.fallbackOrder),
        next.updatedAt
      );
    return this.getRoutingPolicy(id);
  }
}

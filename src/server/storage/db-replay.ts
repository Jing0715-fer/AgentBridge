import type { DatabaseSync } from 'node:sqlite';
import { scanAndRedactText } from '../security/dlp-redactor.js';
import { nowIso, safeJsonParse, sha256, uid } from '../utils/ids.js';

export interface ReplayToolCall {
  name: string;
  args: Record<string, unknown>;
  result: string;
  durationMs: number;
}

export interface TurnReplaySnapshot {
  id: string;
  sessionId: string;
  turnIndex: number;
  agentId: string;
  modelId: string;
  promptHash: string;
  contextLayers: Record<string, unknown>;
  toolCalls: ReplayToolCall[];
  outputText: string;
  verifyOk: boolean | null;
  estimatedUsd: number;
  durationMs: number;
  parentSnapshotId: string | null;
  createdAt: string;
}

const REPLAY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS turn_replay_snapshots (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  context_layers_json TEXT NOT NULL DEFAULT '{}',
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  output_text TEXT NOT NULL DEFAULT '',
  verify_ok INTEGER,
  estimated_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  parent_snapshot_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_replay_session ON turn_replay_snapshots(session_id, turn_index DESC, created_at DESC);
`;

function redactStr(input: string, maxLen = 16_000): string {
  const dlp = scanAndRedactText(String(input || '').slice(0, maxLen), {
    mode: 'redact',
    redactPii: true,
    skipLoopbackLlm: false,
  });
  return dlp.text;
}

function mapSnapshot(r: Record<string, unknown>): TurnReplaySnapshot {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    turnIndex: Number(r.turn_index ?? 0),
    agentId: String(r.agent_id),
    modelId: String(r.model_id),
    promptHash: String(r.prompt_hash),
    contextLayers: safeJsonParse<Record<string, unknown>>(String(r.context_layers_json || '{}'), {}),
    toolCalls: safeJsonParse<ReplayToolCall[]>(String(r.tool_calls_json || '[]'), []),
    outputText: String(r.output_text ?? ''),
    verifyOk: r.verify_ok === null || r.verify_ok === undefined ? null : Number(r.verify_ok) === 1,
    estimatedUsd: Number(r.estimated_usd ?? 0),
    durationMs: Number(r.duration_ms ?? 0),
    parentSnapshotId: r.parent_snapshot_id ? String(r.parent_snapshot_id) : null,
    createdAt: String(r.created_at),
  };
}

export class ReplayRepo {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(REPLAY_SCHEMA_SQL);
  }

  capture(input: {
    sessionId: string;
    turnIndex: number;
    agentId: string;
    modelId: string;
    promptText?: string;
    promptHash?: string;
    contextLayers?: Record<string, unknown>;
    toolCalls?: ReplayToolCall[];
    outputText: string;
    verifyOk?: boolean | null;
    estimatedUsd?: number;
    durationMs?: number;
    parentSnapshotId?: string | null;
  }): TurnReplaySnapshot {
    const id = uid('rpl');
    const createdAt = nowIso();
    const safeOutput = redactStr(input.outputText, 24_000);
    const safeLayersJson = redactStr(JSON.stringify(input.contextLayers || {}), 20_000);
    const safeToolsJson = redactStr(
      JSON.stringify(
        (input.toolCalls || []).map((t) => ({
          name: String(t.name || 'tool').slice(0, 80),
          args: t.args || {},
          result: redactStr(String(t.result || ''), 4000),
          durationMs: Math.max(0, Math.round(Number(t.durationMs || 0))),
        }))
      ),
      24_000
    );
    const promptHash =
      input.promptHash || sha256(`${input.modelId}|${redactStr(input.promptText || '', 8000)}|${safeLayersJson}`);

    this.db
      .prepare(
        `INSERT INTO turn_replay_snapshots (
           id, session_id, turn_index, agent_id, model_id, prompt_hash,
           context_layers_json, tool_calls_json, output_text, verify_ok,
           estimated_usd, duration_ms, parent_snapshot_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.sessionId,
        Math.max(0, Math.round(input.turnIndex)),
        String(input.agentId || 'agent'),
        String(input.modelId || 'unknown'),
        promptHash,
        safeLayersJson,
        safeToolsJson,
        safeOutput,
        input.verifyOk === null || input.verifyOk === undefined ? null : input.verifyOk ? 1 : 0,
        Number(input.estimatedUsd ?? 0),
        Math.max(0, Math.round(Number(input.durationMs ?? 0))),
        input.parentSnapshotId ?? null,
        createdAt
      );

    // FIFO retention: keep latest 50 snapshots per session
    this.db
      .prepare(
        `DELETE FROM turn_replay_snapshots
         WHERE session_id = ?
           AND id NOT IN (
             SELECT id FROM turn_replay_snapshots
             WHERE session_id = ?
             ORDER BY created_at DESC
             LIMIT 50
           )`
      )
      .run(input.sessionId, input.sessionId);

    const row = this.db.prepare('SELECT * FROM turn_replay_snapshots WHERE id = ?').get(id) as Record<string, unknown>;
    return mapSnapshot(row);
  }

  getById(id: string): TurnReplaySnapshot | null {
    const row = this.db.prepare('SELECT * FROM turn_replay_snapshots WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapSnapshot(row) : null;
  }

  listBySession(sessionId: string, limit = 30): TurnReplaySnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM turn_replay_snapshots WHERE session_id = ? ORDER BY turn_index DESC, created_at DESC LIMIT ?')
      .all(sessionId, Math.max(1, Math.min(100, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapSnapshot);
  }
}

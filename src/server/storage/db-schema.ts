import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS config_kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, name TEXT NOT NULL, topic TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, handle TEXT NOT NULL, provider_id TEXT NOT NULL,
  provider_label TEXT NOT NULL, role TEXT NOT NULL, color TEXT NOT NULL, avatar TEXT NOT NULL,
  status TEXT NOT NULL, routing_mode TEXT NOT NULL, webhook_url TEXT NOT NULL, auth_token TEXT NOT NULL,
  sandbox_auto_reply INTEGER NOT NULL, last_ack_at TEXT, last_action TEXT NOT NULL,
  capabilities_json TEXT NOT NULL, last_seen TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, auto_title INTEGER NOT NULL, goal TEXT NOT NULL,
  workspace_dir TEXT NOT NULL, channel_id TEXT NOT NULL, participants_json TEXT NOT NULL,
  session_mode TEXT NOT NULL, gemini_model TEXT NOT NULL, gemini_mode TEXT NOT NULL,
  system_prompt TEXT NOT NULL, mode TEXT NOT NULL, execution_engine TEXT NOT NULL,
  debate_preset TEXT NOT NULL, auto_verify_cmd TEXT NOT NULL, require_verify_before_consensus INTEGER NOT NULL,
  silent_contract INTEGER NOT NULL DEFAULT 0, max_rounds INTEGER NOT NULL, current_round INTEGER NOT NULL,
  cooldown_sec INTEGER NOT NULL, status TEXT NOT NULL, current_speaker TEXT, turn_epoch INTEGER NOT NULL,
  step_only INTEGER NOT NULL, consecutive_errors INTEGER NOT NULL, consensus_votes_json TEXT NOT NULL,
  consensus_scores_json TEXT NOT NULL, provider_threads_json TEXT NOT NULL, gemini_conversation_url TEXT,
  gemini_prompt_injected_at TEXT, agent_cursors_json TEXT NOT NULL, active_blind_batch_json TEXT,
  last_auto_verify_fingerprint TEXT, forked_from_session_id TEXT, forked_at_message_id TEXT,
  digest_json TEXT, isolation_mode TEXT NOT NULL DEFAULT 'shared', worktree_json TEXT,
  budget_policy_json TEXT, visual_verify_json TEXT,
  require_plan_approval INTEGER NOT NULL DEFAULT 0, pending_plan_json TEXT,
  parent_session_id TEXT, depth INTEGER NOT NULL DEFAULT 0, allow_auto_spawn INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_tasks (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  owner_agent TEXT NOT NULL, depends_on_json TEXT NOT NULL DEFAULT '[]', files_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending', result_summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_session_tasks_session ON session_tasks(session_id, created_at ASC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, session_id TEXT, sender_id TEXT NOT NULL,
  content TEXT NOT NULL, mentions_json TEXT NOT NULL, reply_to TEXT, thread_id TEXT,
  hop_count INTEGER NOT NULL, round_number INTEGER, source_transport TEXT NOT NULL,
  payload_json TEXT, created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_channel_created ON messages(channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, channel_id UNINDEXED, sender_id, content);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY, message_id TEXT NOT NULL, target_agent_id TEXT NOT NULL, transport TEXT NOT NULL,
  status TEXT NOT NULL, duration_ms INTEGER, error TEXT, at TEXT NOT NULL,
  FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_deliveries_message ON deliveries(message_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_target ON deliveries(target_agent_id, status);

CREATE TABLE IF NOT EXISTS write_proposals (
  id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, requested_by TEXT NOT NULL, target_path TEXT NOT NULL,
  source_path TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  bytes_written INTEGER NOT NULL, exists_before INTEGER NOT NULL, pre_write_sha256 TEXT, post_write_sha256 TEXT,
  backup_blob_id TEXT, content_blob_id TEXT, preview TEXT NOT NULL, diff_json TEXT, reason TEXT NOT NULL,
  reject_reason TEXT, error TEXT, resolved_by TEXT, created_at TEXT NOT NULL, resolved_at TEXT, rolled_back_at TEXT,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_writes_status_created ON write_proposals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_writes_session ON write_proposals(session_id);

CREATE TABLE IF NOT EXISTS blackboard_pins (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL,
  by_agent TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS verification_runs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, command TEXT NOT NULL, cwd TEXT NOT NULL,
  exit_code INTEGER NOT NULL, ok INTEGER NOT NULL, duration_ms INTEGER NOT NULL, stdout TEXT NOT NULL,
  stderr TEXT NOT NULL, timed_out INTEGER NOT NULL, at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_verif_session ON verification_runs(session_id, at DESC);

CREATE TABLE IF NOT EXISTS state_transitions (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, from_status TEXT NOT NULL, to_status TEXT NOT NULL,
  round INTEGER NOT NULL, max_rounds INTEGER NOT NULL, speaker TEXT, reason TEXT NOT NULL, at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_transitions_session ON state_transitions(session_id, at ASC);

CREATE TABLE IF NOT EXISTS decision_ledger (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'decision',
  tags_json TEXT NOT NULL, workspace_dir TEXT NOT NULL, workspace_key TEXT NOT NULL,
  source_session_id TEXT, active INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS ledger_fts USING fts5(entry_id UNINDEXED, workspace_key UNINDEXED, category UNINDEXED, title, summary, tags);

CREATE TABLE IF NOT EXISTS external_mcp_servers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, transport TEXT NOT NULL, command TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '[]', url TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
  read_only INTEGER NOT NULL DEFAULT 1, last_status TEXT NOT NULL DEFAULT 'unknown', last_error TEXT,
  cached_tools_json TEXT NOT NULL DEFAULT '[]', last_probed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS arenas (
  id TEXT PRIMARY KEY, source_session_id TEXT NOT NULL, goal TEXT NOT NULL, branch_a_session_id TEXT NOT NULL,
  branch_a_label TEXT NOT NULL, branch_b_session_id TEXT NOT NULL, branch_b_label TEXT NOT NULL,
  winner TEXT, notes TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS watchdogs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_dir TEXT NOT NULL, command TEXT NOT NULL,
  interval_sec INTEGER NOT NULL, enabled INTEGER NOT NULL, run_count INTEGER NOT NULL, fail_count INTEGER NOT NULL,
  last_run_at TEXT, last_ok INTEGER, last_exit_code INTEGER, last_duration_ms INTEGER, last_output TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS traces (
  id TEXT PRIMARY KEY, level TEXT NOT NULL, session_id TEXT, message_id TEXT, sender_id TEXT,
  target_id TEXT, summary TEXT NOT NULL, timestamp TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_traces_ts ON traces(timestamp DESC);

CREATE TABLE IF NOT EXISTS behaviors (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, action TEXT NOT NULL, channel_id TEXT, session_id TEXT,
  target_id TEXT, level TEXT NOT NULL, detail TEXT NOT NULL, meta_json TEXT, timestamp TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_behaviors_ts ON behaviors(timestamp DESC);

CREATE TABLE IF NOT EXISTS telemetry_events (
  id TEXT PRIMARY KEY, session_id TEXT, agent_id TEXT NOT NULL, provider_id TEXT NOT NULL, ok INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL, context_mode TEXT NOT NULL, context_chars INTEGER NOT NULL,
  estimated_full_chars INTEGER NOT NULL, input_tokens INTEGER, output_tokens INTEGER, error_code TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telemetry_agent ON telemetry_events(agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS session_worktrees (
  session_id TEXT PRIMARY KEY, base_repo_dir TEXT NOT NULL, worktree_path TEXT NOT NULL,
  branch_name TEXT NOT NULL, base_commit TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS turn_telemetry (
  id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, agent_id TEXT NOT NULL, provider_id TEXT NOT NULL,
  model TEXT NOT NULL, debate_preset TEXT NOT NULL, duration_ms INTEGER NOT NULL, prompt_chars INTEGER NOT NULL,
  reply_chars INTEGER NOT NULL, est_input_tokens INTEGER NOT NULL, est_output_tokens INTEGER NOT NULL,
  estimated INTEGER NOT NULL DEFAULT 1, context_saved_chars INTEGER NOT NULL, verify_passed INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_tel_session ON turn_telemetry(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_turn_tel_preset ON turn_telemetry(debate_preset, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_turn_tel_provider ON turn_telemetry(provider_id, created_at DESC);

CREATE TABLE IF NOT EXISTS delivery_records (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, repo_dir TEXT NOT NULL,
  branch_name TEXT NOT NULL, commit_hash TEXT, pr_url TEXT, title TEXT NOT NULL, verified INTEGER NOT NULL,
  allow_unverified INTEGER NOT NULL, files_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_rec_session ON delivery_records(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_dir TEXT NOT NULL UNIQUE, default_verify_cmd TEXT NOT NULL,
  default_preset TEXT NOT NULL, default_isolation TEXT NOT NULL, enabled INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trigger_rules (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_id TEXT NOT NULL, kind TEXT NOT NULL,
  event_filter TEXT NOT NULL, verify_cmd TEXT NOT NULL, preset TEXT NOT NULL, participants_json TEXT NOT NULL,
  auto_start INTEGER NOT NULL, cooldown_sec INTEGER NOT NULL, budget_policy_json TEXT NOT NULL,
  enabled INTEGER NOT NULL, last_triggered_at TEXT, trigger_count INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS control_plane_events (
  id TEXT PRIMARY KEY, workspace_id TEXT, rule_id TEXT, kind TEXT NOT NULL, dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL, summary TEXT NOT NULL, session_id TEXT, payload_json TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cp_events_ts ON control_plane_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cp_events_dedupe ON control_plane_events(dedupe_key, created_at DESC);

CREATE TABLE IF NOT EXISTS failure_snapshots (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, round INTEGER NOT NULL, reason TEXT NOT NULL,
  git_head TEXT, dirty_diff TEXT NOT NULL, verify_run_id TEXT, error_signature TEXT NOT NULL,
  error_excerpt TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_failure_snapshots_session ON failure_snapshots(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pitfall_entries (
  id TEXT PRIMARY KEY, repo_key TEXT NOT NULL, session_id TEXT, error_signature TEXT NOT NULL,
  command TEXT NOT NULL, symptom TEXT NOT NULL, fix_summary TEXT NOT NULL, files_json TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(repo_key, error_signature)
);
CREATE INDEX IF NOT EXISTS idx_pitfall_repo ON pitfall_entries(repo_key, updated_at DESC);

CREATE TABLE IF NOT EXISTS visual_verify_runs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, url TEXT NOT NULL, viewport_width INTEGER NOT NULL,
  viewport_height INTEGER NOT NULL, ok INTEGER NOT NULL, duration_ms INTEGER NOT NULL, screenshot_path TEXT,
  baseline_run_id TEXT, diff_path TEXT, diff_ratio REAL, diff_pixels INTEGER,
  console_errors_json TEXT NOT NULL, page_errors_json TEXT NOT NULL, missing_selectors_json TEXT NOT NULL,
  horizontal_overflow_px INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '',
  reviewer_prompt TEXT NOT NULL DEFAULT '', at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_visual_verif_session ON visual_verify_runs(session_id, at DESC);
`;

export function ensureSchemaMigrations(db: DatabaseSync): void {
  const addColIfMissing = (table: string, col: string, ddl: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    }
  };

  addColIfMissing('sessions', 'isolation_mode', "TEXT NOT NULL DEFAULT 'shared'");
  addColIfMissing('sessions', 'silent_contract', 'INTEGER NOT NULL DEFAULT 0');
  addColIfMissing('sessions', 'worktree_json', 'TEXT');
  addColIfMissing('sessions', 'budget_policy_json', 'TEXT');
  addColIfMissing('sessions', 'visual_verify_json', 'TEXT');
  addColIfMissing('sessions', 'require_plan_approval', 'INTEGER NOT NULL DEFAULT 0');
  addColIfMissing('sessions', 'pending_plan_json', 'TEXT');
  addColIfMissing('sessions', 'parent_session_id', 'TEXT');
  addColIfMissing('sessions', 'depth', 'INTEGER NOT NULL DEFAULT 0');
  addColIfMissing('sessions', 'allow_auto_spawn', 'INTEGER NOT NULL DEFAULT 1');

  addColIfMissing('visual_verify_runs', 'baseline_run_id', 'TEXT');
  addColIfMissing('visual_verify_runs', 'diff_path', 'TEXT');
  addColIfMissing('visual_verify_runs', 'diff_ratio', 'REAL');
  addColIfMissing('visual_verify_runs', 'diff_pixels', 'INTEGER');

  addColIfMissing('decision_ledger', 'category', "TEXT NOT NULL DEFAULT 'decision'");
}

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BudgetPolicySchema,
  DEFAULT_BUDGET_POLICY,
  HubConfigSchema,
  type Agent,
  type ArenaRecord,
  type BehaviorEvent,
  type BlackboardPin,
  type BudgetPolicy,
  type Channel,
  type ControlPlaneEvent,
  type Delivery,
  type DeliveryRecord,
  type FailureSnapshot,
  type HubConfig,
  type IsolationMode,
  type LedgerEntry,
  type Message,
  type PitfallEntry,
  type RegisteredWorkspace,
  type Session,
  type SessionWorktree,
  type StateTransition,
  type TelemetryEvent,
  type TraceEvent,
  type TriggerRule,
  type TurnTelemetry,
  type VerificationRun,
  VisualVerifyConfigSchema,
  type VisualVerifyConfig,
  type VisualVerifyRun,
  type Watchdog,
  type WriteProposal,
} from '../../shared/schemas.js';
import { normalizeWorkspaceKey, nowIso, safeJsonParse, uid } from '../utils/ids.js';
import { BlobStore } from './blob-store.js';

export type StoredAgent = Agent & { authToken: string };

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS config_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  topic TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  provider_label TEXT NOT NULL,
  role TEXT NOT NULL,
  color TEXT NOT NULL,
  avatar TEXT NOT NULL,
  status TEXT NOT NULL,
  routing_mode TEXT NOT NULL,
  webhook_url TEXT NOT NULL,
  auth_token TEXT NOT NULL,
  sandbox_auto_reply INTEGER NOT NULL,
  last_ack_at TEXT,
  last_action TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  last_seen TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  auto_title INTEGER NOT NULL,
  goal TEXT NOT NULL,
  workspace_dir TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  participants_json TEXT NOT NULL,
  session_mode TEXT NOT NULL,
  gemini_model TEXT NOT NULL,
  gemini_mode TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  mode TEXT NOT NULL,
  execution_engine TEXT NOT NULL,
  debate_preset TEXT NOT NULL,
  auto_verify_cmd TEXT NOT NULL,
  require_verify_before_consensus INTEGER NOT NULL,
  silent_contract INTEGER NOT NULL DEFAULT 0,
  max_rounds INTEGER NOT NULL,
  current_round INTEGER NOT NULL,
  cooldown_sec INTEGER NOT NULL,
  status TEXT NOT NULL,
  current_speaker TEXT,
  turn_epoch INTEGER NOT NULL,
  step_only INTEGER NOT NULL,
  consecutive_errors INTEGER NOT NULL,
  consensus_votes_json TEXT NOT NULL,
  consensus_scores_json TEXT NOT NULL,
  provider_threads_json TEXT NOT NULL,
  gemini_conversation_url TEXT,
  gemini_prompt_injected_at TEXT,
  agent_cursors_json TEXT NOT NULL,
  active_blind_batch_json TEXT,
  last_auto_verify_fingerprint TEXT,
  forked_from_session_id TEXT,
  forked_at_message_id TEXT,
  digest_json TEXT,
  isolation_mode TEXT NOT NULL DEFAULT 'shared',
  worktree_json TEXT,
  budget_policy_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  session_id TEXT,
  sender_id TEXT NOT NULL,
  content TEXT NOT NULL,
  mentions_json TEXT NOT NULL,
  reply_to TEXT,
  thread_id TEXT,
  hop_count INTEGER NOT NULL,
  round_number INTEGER,
  source_transport TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_channel_created ON messages(channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  session_id UNINDEXED,
  channel_id UNINDEXED,
  sender_id,
  content
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  target_agent_id TEXT NOT NULL,
  transport TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER,
  error TEXT,
  at TEXT NOT NULL,
  FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_deliveries_message ON deliveries(message_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_target ON deliveries(target_agent_id, status);

CREATE TABLE IF NOT EXISTS write_proposals (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  message_id TEXT,
  requested_by TEXT NOT NULL,
  target_path TEXT NOT NULL,
  source_path TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  bytes_written INTEGER NOT NULL,
  exists_before INTEGER NOT NULL,
  pre_write_sha256 TEXT,
  post_write_sha256 TEXT,
  backup_blob_id TEXT,
  content_blob_id TEXT,
  preview TEXT NOT NULL,
  diff_json TEXT,
  reason TEXT NOT NULL,
  reject_reason TEXT,
  error TEXT,
  resolved_by TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  rolled_back_at TEXT,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_writes_status_created ON write_proposals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_writes_session ON write_proposals(session_id);

CREATE TABLE IF NOT EXISTS blackboard_pins (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  text TEXT NOT NULL,
  kind TEXT NOT NULL,
  by_agent TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS verification_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  stdout TEXT NOT NULL,
  stderr TEXT NOT NULL,
  timed_out INTEGER NOT NULL,
  at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_verif_session ON verification_runs(session_id, at DESC);

CREATE TABLE IF NOT EXISTS state_transitions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  round INTEGER NOT NULL,
  max_rounds INTEGER NOT NULL,
  speaker TEXT,
  reason TEXT NOT NULL,
  at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transitions_session ON state_transitions(session_id, at ASC);

CREATE TABLE IF NOT EXISTS decision_ledger (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  workspace_dir TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  source_session_id TEXT,
  active INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS arenas (
  id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  branch_a_session_id TEXT NOT NULL,
  branch_a_label TEXT NOT NULL,
  branch_b_session_id TEXT NOT NULL,
  branch_b_label TEXT NOT NULL,
  winner TEXT,
  notes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS watchdogs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workspace_dir TEXT NOT NULL,
  command TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  run_count INTEGER NOT NULL,
  fail_count INTEGER NOT NULL,
  last_run_at TEXT,
  last_ok INTEGER,
  last_exit_code INTEGER,
  last_duration_ms INTEGER,
  last_output TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS traces (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL,
  session_id TEXT,
  message_id TEXT,
  sender_id TEXT,
  target_id TEXT,
  summary TEXT NOT NULL,
  timestamp TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_traces_ts ON traces(timestamp DESC);

CREATE TABLE IF NOT EXISTS behaviors (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  action TEXT NOT NULL,
  channel_id TEXT,
  session_id TEXT,
  target_id TEXT,
  level TEXT NOT NULL,
  detail TEXT NOT NULL,
  meta_json TEXT,
  timestamp TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_behaviors_ts ON behaviors(timestamp DESC);

CREATE TABLE IF NOT EXISTS telemetry_events (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  agent_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  ok INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  context_mode TEXT NOT NULL,
  context_chars INTEGER NOT NULL,
  estimated_full_chars INTEGER NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_agent ON telemetry_events(agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS session_worktrees (
  session_id TEXT PRIMARY KEY,
  base_repo_dir TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS turn_telemetry (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  message_id TEXT,
  agent_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  debate_preset TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  prompt_chars INTEGER NOT NULL,
  reply_chars INTEGER NOT NULL,
  est_input_tokens INTEGER NOT NULL,
  est_output_tokens INTEGER NOT NULL,
  estimated INTEGER NOT NULL DEFAULT 1,
  context_saved_chars INTEGER NOT NULL,
  verify_passed INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_turn_tel_session ON turn_telemetry(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_turn_tel_preset ON turn_telemetry(debate_preset, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_turn_tel_provider ON turn_telemetry(provider_id, created_at DESC);

CREATE TABLE IF NOT EXISTS delivery_records (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  repo_dir TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  commit_hash TEXT,
  pr_url TEXT,
  title TEXT NOT NULL,
  verified INTEGER NOT NULL,
  allow_unverified INTEGER NOT NULL,
  files_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deliveries_rec_session ON delivery_records(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_dir TEXT NOT NULL UNIQUE,
  default_verify_cmd TEXT NOT NULL,
  default_preset TEXT NOT NULL,
  default_isolation TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trigger_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_filter TEXT NOT NULL,
  verify_cmd TEXT NOT NULL,
  preset TEXT NOT NULL,
  participants_json TEXT NOT NULL,
  auto_start INTEGER NOT NULL,
  cooldown_sec INTEGER NOT NULL,
  budget_policy_json TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  last_triggered_at TEXT,
  trigger_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS control_plane_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  rule_id TEXT,
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  session_id TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cp_events_ts ON control_plane_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cp_events_dedupe ON control_plane_events(dedupe_key, created_at DESC);

CREATE TABLE IF NOT EXISTS failure_snapshots (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  reason TEXT NOT NULL,
  git_head TEXT,
  dirty_diff TEXT NOT NULL,
  verify_run_id TEXT,
  error_signature TEXT NOT NULL,
  error_excerpt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_failure_snapshots_session ON failure_snapshots(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pitfall_entries (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  session_id TEXT,
  error_signature TEXT NOT NULL,
  command TEXT NOT NULL,
  symptom TEXT NOT NULL,
  fix_summary TEXT NOT NULL,
  files_json TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_key, error_signature)
);

CREATE INDEX IF NOT EXISTS idx_pitfall_repo ON pitfall_entries(repo_key, updated_at DESC);

CREATE TABLE IF NOT EXISTS visual_verify_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  url TEXT NOT NULL,
  viewport_width INTEGER NOT NULL,
  viewport_height INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  screenshot_path TEXT,
  baseline_run_id TEXT,
  diff_path TEXT,
  diff_ratio REAL,
  diff_pixels INTEGER,
  console_errors_json TEXT NOT NULL,
  page_errors_json TEXT NOT NULL,
  missing_selectors_json TEXT NOT NULL,
  horizontal_overflow_px INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  reviewer_prompt TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_visual_verif_session ON visual_verify_runs(session_id, at DESC);
`;

export function createDefaultConfig(defaultWorkspace = process.cwd()): HubConfig {
  const cleanWs = path.resolve(defaultWorkspace);
  return HubConfigSchema.parse({
    relayPaused: false,
    maxHops: 8,
    geminiModel: process.env.GEMINI_MODEL || 'Helium',
    geminiMode: process.env.GEMINI_MODE === 'chat' ? 'chat' : 'task',
    notifyWebhookUrl: '',
    writePolicy: {
      mode: 'approval_required',
      defaultWorkspace: cleanWs,
      allowedDirs: [cleanWs],
      protectSystemDirs: true,
    },
    workbuddy: {
      enabled: !['false', '0', 'no'].includes(String(process.env.WB_ENABLED ?? 'true').toLowerCase()),
      command: process.env.WB_COMMAND || 'codebuddy',
      model: process.env.WB_MODEL || 'hy4.1-flash',
      effort: (process.env.WB_EFFORT as HubConfig['workbuddy']['effort']) || 'medium',
      fallbackModel: process.env.WB_FALLBACK_MODEL || '',
      timeoutMs: Number(process.env.WB_TIMEOUT) || 900_000,
    },
    codex: {
      enabled: !['false', '0', 'no'].includes(String(process.env.CODEX_ENABLED ?? 'true').toLowerCase()),
      command: process.env.CODEX_COMMAND || 'codex',
      transport: process.env.CODEX_TRANSPORT === 'cli' ? 'cli' : 'mcp',
      model: process.env.CODEX_MODEL || 'gpt-6-luna',
      effort: (process.env.CODEX_EFFORT as HubConfig['codex']['effort']) || 'medium',
      timeoutMs: Number(process.env.CODEX_TIMEOUT) || 900_000,
    },
    claudeCode: {
      enabled: ['true', '1', 'yes'].includes(String(process.env.CLAUDE_ENABLED ?? 'false').toLowerCase()),
      command: process.env.CLAUDE_COMMAND || 'claude',
      model: process.env.CLAUDE_MODEL || '',
      timeoutMs: Number(process.env.CLAUDE_TIMEOUT) || 900_000,
    },
    geminiCli: {
      enabled: ['true', '1', 'yes'].includes(String(process.env.GEMINI_CLI_ENABLED ?? 'false').toLowerCase()),
      command: process.env.GEMINI_CLI_COMMAND || 'gemini',
      model: process.env.GEMINI_CLI_MODEL || '',
      timeoutMs: Number(process.env.GEMINI_CLI_TIMEOUT) || 900_000,
    },
    openaiCompat: {
      enabled: ['true', '1', 'yes'].includes(String(process.env.OPENAI_COMPAT_ENABLED ?? 'false').toLowerCase()),
      baseUrl: process.env.OPENAI_COMPAT_BASE_URL || 'http://127.0.0.1:11434/v1',
      model: process.env.OPENAI_COMPAT_MODEL || 'qwen2.5-coder:14b',
      apiKeyEnv: process.env.OPENAI_COMPAT_API_KEY_ENV || 'OPENAI_COMPAT_API_KEY',
      timeoutMs: Number(process.env.OPENAI_COMPAT_TIMEOUT) || 180_000,
    },
    subscriptionSafe: {
      enabled: true,
      minCooldownSec: 15,
      maxMessagesPerHour: 30,
      blockUnattendedPush: false,
    },
  });
}

export class AgentBridgeStore {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly blobs: BlobStore;
  private txDepth = 0;

  constructor(public readonly dataDir: string, defaultWorkspace = process.cwd()) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, 'agentbridge.db');
    this.blobs = new BlobStore(dataDir);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SCHEMA_SQL);
    this.ensureSchemaMigrations();
    this.ensureDefaults(defaultWorkspace);
  }

  private ensureSchemaMigrations(): void {
    const cols = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has('isolation_mode')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN isolation_mode TEXT NOT NULL DEFAULT 'shared'");
    }
    if (!existing.has('silent_contract')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN silent_contract INTEGER NOT NULL DEFAULT 0');
    }
    if (!existing.has('worktree_json')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN worktree_json TEXT');
    }
    if (!existing.has('budget_policy_json')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN budget_policy_json TEXT');
    }
    if (!existing.has('visual_verify_json')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN visual_verify_json TEXT');
    }
    const vCols = this.db.prepare('PRAGMA table_info(visual_verify_runs)').all() as Array<{ name: string }>;
    const vExisting = new Set(vCols.map((c) => c.name));
    if (!vExisting.has('baseline_run_id')) {
      this.db.exec('ALTER TABLE visual_verify_runs ADD COLUMN baseline_run_id TEXT');
    }
    if (!vExisting.has('diff_path')) {
      this.db.exec('ALTER TABLE visual_verify_runs ADD COLUMN diff_path TEXT');
    }
    if (!vExisting.has('diff_ratio')) {
      this.db.exec('ALTER TABLE visual_verify_runs ADD COLUMN diff_ratio REAL');
    }
    if (!vExisting.has('diff_pixels')) {
      this.db.exec('ALTER TABLE visual_verify_runs ADD COLUMN diff_pixels INTEGER');
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {}
  }

  transaction<T>(fn: () => T): T {
    const isOuter = this.txDepth === 0;
    const spName = `sp_${this.txDepth}`;
    this.txDepth += 1;
    this.db.exec(isOuter ? 'BEGIN' : `SAVEPOINT ${spName}`);
    try {
      const result = fn();
      this.db.exec(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}`);
      } catch {}
      throw err;
    } finally {
      this.txDepth = Math.max(0, this.txDepth - 1);
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta_kv WHERE key = ?').get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta_kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  private ensureDefaults(defaultWorkspace: string): void {
    const cfgRow = this.db.prepare("SELECT value_json FROM config_kv WHERE key = 'hub'").get() as
      | { value_json?: string }
      | undefined;
    if (!cfgRow) {
      this.saveConfig(createDefaultConfig(defaultWorkspace));
    }

    const chCount = (this.db.prepare('SELECT COUNT(*) AS c FROM channels').get() as { c: number }).c;
    if (chCount === 0) {
      const ts = nowIso();
      this.upsertChannel({
        id: 'general-hub',
        name: 'general-hub',
        topic: '多 Agent 实时协作主频道 · 支持会话隔离、流式输出与安全审批',
        createdAt: ts,
      });
      this.upsertChannel({
        id: 'code-review',
        name: 'code-review',
        topic: 'Gemini 架构评审 ↔ Codex 精准补丁 ↔ WorkBuddy 测试验收',
        createdAt: ts,
      });
    }

    const agCount = (this.db.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c;
    if (agCount === 0) {
      const ts = nowIso();
      const defaults: StoredAgent[] = [
        {
          id: 'you',
          name: 'Human Operator',
          handle: 'you',
          providerId: 'human',
          providerLabel: 'Human Operator',
          role: 'Coordinator / Approver',
          color: '#38bdf8',
          avatar: 'HU',
          status: 'online',
          routingMode: 'manual',
          webhookUrl: '',
          authToken: '',
          hasAuthToken: false,
          sandboxAutoReply: false,
          lastAckAt: null,
          lastAction: 'workspace_ready',
          capabilities: ['approval', 'triage', 'override'],
          lastSeen: ts,
        },
        {
          id: 'gemini',
          name: 'Gemini',
          handle: 'gemini',
          providerId: 'gemini-web',
          providerLabel: 'Gemini Web MCP (127.0.0.1:8765)',
          role: 'Architecture, Research & Synthesis',
          color: '#818cf8',
          avatar: 'GM',
          status: 'online',
          routingMode: 'mentions_only',
          webhookUrl: '',
          authToken: '',
          hasAuthToken: false,
          sandboxAutoReply: false,
          lastAckAt: null,
          lastAction: 'idle',
          capabilities: ['planning', 'architecture', 'review', 'synthesis', 'image-gen'],
          lastSeen: ts,
        },
        {
          id: 'codex',
          name: 'Codex',
          handle: 'codex',
          providerId: 'codex',
          providerLabel: 'Codex CLI / MCP',
          role: 'Code Generation, Patch & Refactor',
          color: '#fbbf24',
          avatar: 'CX',
          status: 'online',
          routingMode: 'mentions_only',
          webhookUrl: '',
          authToken: '',
          hasAuthToken: false,
          sandboxAutoReply: false,
          lastAckAt: null,
          lastAction: 'idle',
          capabilities: ['coding', 'testing', 'git', 'debugging'],
          lastSeen: ts,
        },
        {
          id: 'workbuddy',
          name: 'WorkBuddy',
          handle: 'workbuddy',
          providerId: 'workbuddy',
          providerLabel: 'WorkBuddy CLI (codebuddy -p)',
          role: 'Workspace Ops, Testing & QA',
          color: '#34d399',
          avatar: 'WB',
          status: 'online',
          routingMode: 'mentions_only',
          webhookUrl: '',
          authToken: '',
          hasAuthToken: false,
          sandboxAutoReply: false,
          lastAckAt: null,
          lastAction: 'idle',
          capabilities: ['workspace', 'tasks', 'automation', 'qa'],
          lastSeen: ts,
        },
        {
          id: 'claude',
          name: 'Claude Code',
          handle: 'claude',
          providerId: 'claude-code',
          providerLabel: 'Claude Code CLI (claude -p)',
          role: 'Deep Reasoning & Refactoring',
          color: '#f97316',
          avatar: 'CL',
          status: 'offline',
          routingMode: 'mentions_only',
          webhookUrl: '',
          authToken: '',
          hasAuthToken: false,
          sandboxAutoReply: false,
          lastAckAt: null,
          lastAction: 'idle',
          capabilities: ['coding', 'review', 'architecture'],
          lastSeen: ts,
        },
      ];
      for (const ag of defaults) {
        this.upsertAgent(ag);
      }
    }
  }

  /**
   * Heals any stale in-flight runtime states after a crash, restart, or hot reload.
   */
  reconcileRuntimeState(): { healedSessions: number; healedAgents: number; healedDeliveries: number } {
    const sRes = this.db
      .prepare(
        "UPDATE sessions SET status = 'paused', current_speaker = NULL, active_blind_batch_json = NULL, turn_epoch = turn_epoch + 1, updated_at = ? WHERE status IN ('running', 'waiting_agent', 'verifying')"
      )
      .run(nowIso());
    const aRes = this.db
      .prepare("UPDATE agents SET status = 'online', last_action = 'idle' WHERE status = 'busy' OR last_action LIKE '%_running' OR last_action = 'gemini_web_thinking'")
      .run();
    const dRes = this.db
      .prepare("UPDATE deliveries SET status = 'interrupted', error = COALESCE(error, '服务端重启中断') WHERE status IN ('thinking', 'streaming', 'pending')")
      .run();

    // Reconcile orphaned active session_worktrees whose directories were manually deleted on disk
    const activeWorktrees = this.listSessionWorktrees('active');
    for (const wt of activeWorktrees) {
      if (!fs.existsSync(wt.worktreePath)) {
        const nextWt: SessionWorktree = { ...wt, status: 'removed' };
        this.upsertSessionWorktree(wt.sessionId, nextWt);
        const sess = this.getSession(wt.sessionId);
        if (sess) {
          sess.worktree = nextWt;
          if (sess.workspaceDir.toLowerCase() === wt.worktreePath.toLowerCase()) {
            sess.workspaceDir = wt.baseRepoDir;
          }
          sess.updatedAt = nowIso();
          this.upsertSession(sess);
        }
      }
    }

    return {
      healedSessions: Number(sRes.changes || 0),
      healedAgents: Number(aRes.changes || 0),
      healedDeliveries: Number(dRes.changes || 0),
    };
  }

  // ==================== CONFIG ====================

  getConfig(): HubConfig {
    const row = this.db.prepare("SELECT value_json FROM config_kv WHERE key = 'hub'").get() as
      | { value_json?: string }
      | undefined;
    const raw = safeJsonParse<Record<string, unknown>>(row?.value_json, {});
    return HubConfigSchema.parse(raw);
  }

  saveConfig(config: HubConfig): HubConfig {
    const validated = HubConfigSchema.parse(config);
    this.db
      .prepare(
        "INSERT INTO config_kv(key, value_json, updated_at) VALUES('hub', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
      )
      .run(JSON.stringify(validated), nowIso());
    return validated;
  }

  // ==================== CHANNELS ====================

  listChannels(): Channel[] {
    const rows = this.db.prepare('SELECT id, name, topic, created_at FROM channels ORDER BY created_at ASC').all() as Array<{
      id: string;
      name: string;
      topic: string;
      created_at: string;
    }>;
    return rows.map((r) => ({ id: r.id, name: r.name, topic: r.topic, createdAt: r.created_at }));
  }

  upsertChannel(channel: Channel): Channel {
    this.db
      .prepare(
        'INSERT INTO channels(id, name, topic, created_at) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, topic = excluded.topic'
      )
      .run(channel.id, channel.name, channel.topic, channel.createdAt);
    return channel;
  }

  // ==================== AGENTS ====================

  private mapAgentRow(r: Record<string, unknown>): StoredAgent {
    const authToken = String(r.auth_token || '');
    return {
      id: String(r.id),
      name: String(r.name),
      handle: String(r.handle),
      providerId: String(r.provider_id || 'mcp'),
      providerLabel: String(r.provider_label || ''),
      role: String(r.role || ''),
      color: String(r.color || '#818cf8'),
      avatar: String(r.avatar || 'AG'),
      status: (r.status as Agent['status']) || 'online',
      routingMode: (r.routing_mode as Agent['routingMode']) || 'mentions_only',
      webhookUrl: String(r.webhook_url || ''),
      authToken,
      hasAuthToken: Boolean(authToken.trim()),
      sandboxAutoReply: Boolean(r.sandbox_auto_reply),
      lastAckAt: r.last_ack_at ? String(r.last_ack_at) : null,
      lastAction: String(r.last_action || 'idle'),
      capabilities: safeJsonParse<string[]>(r.capabilities_json as string, []),
      lastSeen: String(r.last_seen || nowIso()),
    };
  }

  listAgents(): StoredAgent[] {
    const rows = this.db.prepare('SELECT * FROM agents ORDER BY rowid ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAgentRow(r));
  }

  getAgent(id: string): StoredAgent | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id.toLowerCase()) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAgentRow(row) : null;
  }

  upsertAgent(agent: StoredAgent): StoredAgent {
    this.db
      .prepare(
        `INSERT INTO agents(
          id, name, handle, provider_id, provider_label, role, color, avatar,
          status, routing_mode, webhook_url, auth_token, sandbox_auto_reply,
          last_ack_at, last_action, capabilities_json, last_seen
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          handle = excluded.handle,
          provider_id = excluded.provider_id,
          provider_label = excluded.provider_label,
          role = excluded.role,
          color = excluded.color,
          avatar = excluded.avatar,
          status = excluded.status,
          routing_mode = excluded.routing_mode,
          webhook_url = excluded.webhook_url,
          auth_token = excluded.auth_token,
          sandbox_auto_reply = excluded.sandbox_auto_reply,
          last_ack_at = excluded.last_ack_at,
          last_action = excluded.last_action,
          capabilities_json = excluded.capabilities_json,
          last_seen = excluded.last_seen`
      )
      .run(
        agent.id.toLowerCase(),
        agent.name,
        agent.handle.toLowerCase(),
        agent.providerId,
        agent.providerLabel,
        agent.role,
        agent.color,
        agent.avatar,
        agent.status,
        agent.routingMode,
        agent.webhookUrl,
        agent.authToken || '',
        agent.sandboxAutoReply ? 1 : 0,
        agent.lastAckAt,
        agent.lastAction,
        JSON.stringify(agent.capabilities || []),
        agent.lastSeen
      );
    return { ...agent, hasAuthToken: Boolean(agent.authToken?.trim()) };
  }

  // ==================== SESSIONS ====================

  private mapSessionRow(r: Record<string, unknown>): Session {
    return {
      id: String(r.id),
      title: String(r.title),
      autoTitle: Boolean(r.auto_title),
      goal: String(r.goal || ''),
      workspaceDir: String(r.workspace_dir || ''),
      channelId: String(r.channel_id || 'general-hub'),
      participants: safeJsonParse<string[]>(r.participants_json as string, ['gemini']),
      sessionMode: (r.session_mode as Session['sessionMode']) || 'multi_agent',
      geminiModel: String(r.gemini_model || 'Helium'),
      geminiMode: r.gemini_mode === 'chat' ? 'chat' : 'task',
      systemPrompt: String(r.system_prompt || ''),
      mode: r.mode === 'manual_mcp' ? 'manual_mcp' : 'unattended',
      executionEngine: (r.execution_engine as Session['executionEngine']) || 'autonomous',
      debatePreset: (r.debate_preset as Session['debatePreset']) || 'balanced',
      autoVerifyCmd: String(r.auto_verify_cmd || ''),
      requireVerifyBeforeConsensus: Boolean(r.require_verify_before_consensus),
      silentContract: Boolean(r.silent_contract),
      maxRounds: Number(r.max_rounds || 6),
      currentRound: Number(r.current_round || 0),
      cooldownSec: Number(r.cooldown_sec || 3),
      status: (r.status as Session['status']) || 'idle',
      currentSpeaker: r.current_speaker ? String(r.current_speaker) : null,
      turnEpoch: Number(r.turn_epoch || 0),
      stepOnly: Boolean(r.step_only),
      consecutiveErrors: Number(r.consecutive_errors || 0),
      consensusVotes: safeJsonParse<string[]>(r.consensus_votes_json as string, []),
      consensusScores: safeJsonParse<Record<string, number>>(r.consensus_scores_json as string, {}),
      providerThreads: safeJsonParse<Record<string, string>>(r.provider_threads_json as string, {}),
      geminiConversationUrl: r.gemini_conversation_url ? String(r.gemini_conversation_url) : null,
      geminiPromptInjectedAt: r.gemini_prompt_injected_at ? String(r.gemini_prompt_injected_at) : null,
      agentCursors: safeJsonParse<Session['agentCursors']>(r.agent_cursors_json as string, {}),
      activeBlindBatch: safeJsonParse<Session['activeBlindBatch']>(r.active_blind_batch_json as string, null),
      lastAutoVerifyFingerprint: r.last_auto_verify_fingerprint ? String(r.last_auto_verify_fingerprint) : null,
      forkedFromSessionId: r.forked_from_session_id ? String(r.forked_from_session_id) : null,
      forkedAtMessageId: r.forked_at_message_id ? String(r.forked_at_message_id) : null,
      digest: safeJsonParse<Session['digest']>(r.digest_json as string, null),
      isolationMode: (r.isolation_mode === 'git_worktree' ? 'git_worktree' : 'shared') as IsolationMode,
      worktree: safeJsonParse<SessionWorktree | null>(r.worktree_json as string, null),
      budgetPolicy: BudgetPolicySchema.parse(
        safeJsonParse<Partial<BudgetPolicy>>(r.budget_policy_json as string, DEFAULT_BUDGET_POLICY)
      ),
      visualVerify: r.visual_verify_json
        ? VisualVerifyConfigSchema.parse(
            safeJsonParse<Partial<VisualVerifyConfig>>(r.visual_verify_json as string, { enabled: false })
          )
        : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listSessions(): Session[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapSessionRow(r));
  }

  getSession(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSessionRow(row) : null;
  }

  upsertSession(s: Session): Session {
    const budget = BudgetPolicySchema.parse(s.budgetPolicy ?? DEFAULT_BUDGET_POLICY);
    this.db
      .prepare(
        `INSERT INTO sessions(
          id, title, auto_title, goal, workspace_dir, channel_id, participants_json,
          session_mode, gemini_model, gemini_mode, system_prompt, mode, execution_engine,
          debate_preset, auto_verify_cmd, require_verify_before_consensus, silent_contract, max_rounds,
          current_round, cooldown_sec, status, current_speaker, turn_epoch, step_only,
          consecutive_errors, consensus_votes_json, consensus_scores_json,
          provider_threads_json, gemini_conversation_url, gemini_prompt_injected_at,
          agent_cursors_json, active_blind_batch_json, last_auto_verify_fingerprint,
          forked_from_session_id, forked_at_message_id, digest_json,
          isolation_mode, worktree_json, budget_policy_json, visual_verify_json, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          auto_title = excluded.auto_title,
          goal = excluded.goal,
          workspace_dir = excluded.workspace_dir,
          channel_id = excluded.channel_id,
          participants_json = excluded.participants_json,
          session_mode = excluded.session_mode,
          gemini_model = excluded.gemini_model,
          gemini_mode = excluded.gemini_mode,
          system_prompt = excluded.system_prompt,
          mode = excluded.mode,
          execution_engine = excluded.execution_engine,
          debate_preset = excluded.debate_preset,
          auto_verify_cmd = excluded.auto_verify_cmd,
          require_verify_before_consensus = excluded.require_verify_before_consensus,
          silent_contract = excluded.silent_contract,
          max_rounds = excluded.max_rounds,
          current_round = excluded.current_round,
          cooldown_sec = excluded.cooldown_sec,
          status = excluded.status,
          current_speaker = excluded.current_speaker,
          turn_epoch = excluded.turn_epoch,
          step_only = excluded.step_only,
          consecutive_errors = excluded.consecutive_errors,
          consensus_votes_json = excluded.consensus_votes_json,
          consensus_scores_json = excluded.consensus_scores_json,
          provider_threads_json = excluded.provider_threads_json,
          gemini_conversation_url = excluded.gemini_conversation_url,
          gemini_prompt_injected_at = excluded.gemini_prompt_injected_at,
          agent_cursors_json = excluded.agent_cursors_json,
          active_blind_batch_json = excluded.active_blind_batch_json,
          last_auto_verify_fingerprint = excluded.last_auto_verify_fingerprint,
          forked_from_session_id = excluded.forked_from_session_id,
          forked_at_message_id = excluded.forked_at_message_id,
          digest_json = excluded.digest_json,
          isolation_mode = excluded.isolation_mode,
          worktree_json = excluded.worktree_json,
          budget_policy_json = excluded.budget_policy_json,
          visual_verify_json = excluded.visual_verify_json,
          updated_at = excluded.updated_at`
      )
      .run(
        s.id,
        s.title,
        s.autoTitle ? 1 : 0,
        s.goal,
        s.workspaceDir,
        s.channelId,
        JSON.stringify(s.participants),
        s.sessionMode,
        s.geminiModel,
        s.geminiMode,
        s.systemPrompt,
        s.mode,
        s.executionEngine,
        s.debatePreset,
        s.autoVerifyCmd,
        s.requireVerifyBeforeConsensus ? 1 : 0,
        s.silentContract ? 1 : 0,
        s.maxRounds,
        s.currentRound,
        s.cooldownSec,
        s.status,
        s.currentSpeaker,
        s.turnEpoch,
        s.stepOnly ? 1 : 0,
        s.consecutiveErrors,
        JSON.stringify(s.consensusVotes || []),
        JSON.stringify(s.consensusScores || {}),
        JSON.stringify(s.providerThreads || {}),
        s.geminiConversationUrl,
        s.geminiPromptInjectedAt,
        JSON.stringify(s.agentCursors || {}),
        s.activeBlindBatch ? JSON.stringify(s.activeBlindBatch) : null,
        s.lastAutoVerifyFingerprint,
        s.forkedFromSessionId,
        s.forkedAtMessageId,
        s.digest ? JSON.stringify(s.digest) : null,
        s.isolationMode || 'shared',
        s.worktree ? JSON.stringify(s.worktree) : null,
        JSON.stringify(budget),
        s.visualVerify ? JSON.stringify(VisualVerifyConfigSchema.parse(s.visualVerify)) : null,
        s.createdAt,
        s.updatedAt
      );
    return s;
  }

  deleteSession(id: string): boolean {
    return this.transaction(() => {
      // Remove FTS rows for this session's messages before CASCADE deletes messages
      this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(id);
      // Clean arenas pointing exclusively to deleted branches
      this.db.prepare('DELETE FROM arenas WHERE branch_a_session_id = ? OR branch_b_session_id = ?').run(id, id);
      const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      return Number(res.changes || 0) > 0;
    });
  }

  // ==================== MESSAGES & DELIVERIES ====================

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

  insertMessage(msg: Message): Message {
    return this.transaction(() => {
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
    });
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

  listInboxForAgent(agentId: string, opts: { unreadOnly?: boolean; since?: string | null; limit?: number } = {}): Message[] {
    const cleanId = agentId.toLowerCase();
    const agent = this.getAgent(cleanId);
    const since = opts.since || (opts.unreadOnly && agent?.lastAckAt ? agent.lastAckAt : null);
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const recent = this.listMessages({ limit: 500 });
    return recent
      .filter((m) => {
        if (m.senderId === cleanId) return false;
        if (since && m.createdAt <= since) return false;
        return (
          m.mentions.includes(cleanId) ||
          m.mentions.includes('all') ||
          m.deliveries.some((d) => d.targetAgentId === cleanId)
        );
      })
      .slice(-limit);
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
      // Safe FTS5 phrase match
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
      where.push('(m.content LIKE ? OR m.sender_id LIKE ? OR COALESCE(m.payload_json, \'\') LIKE ?)');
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

  // ==================== WRITE PROPOSALS ====================

  private mapWriteRow(r: Record<string, unknown>): WriteProposal {
    return {
      id: String(r.id),
      sessionId: r.session_id ? String(r.session_id) : null,
      messageId: r.message_id ? String(r.message_id) : null,
      requestedBy: String(r.requested_by),
      targetPath: String(r.target_path),
      sourcePath: r.source_path ? String(r.source_path) : null,
      kind: (r.kind as WriteProposal['kind']) || 'overwrite',
      status: (r.status as WriteProposal['status']) || 'pending',
      sizeBytes: Number(r.size_bytes || 0),
      bytesWritten: Number(r.bytes_written || 0),
      existsBefore: Boolean(r.exists_before),
      preWriteSha256: r.pre_write_sha256 ? String(r.pre_write_sha256) : null,
      postWriteSha256: r.post_write_sha256 ? String(r.post_write_sha256) : null,
      backupBlobId: r.backup_blob_id ? String(r.backup_blob_id) : null,
      contentBlobId: r.content_blob_id ? String(r.content_blob_id) : null,
      preview: String(r.preview || ''),
      diff: safeJsonParse<WriteProposal['diff']>(r.diff_json as string, null),
      reason: String(r.reason || ''),
      rejectReason: r.reject_reason ? String(r.reject_reason) : null,
      error: r.error ? String(r.error) : null,
      resolvedBy: r.resolved_by ? String(r.resolved_by) : null,
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
      rolledBackAt: r.rolled_back_at ? String(r.rolled_back_at) : null,
    };
  }

  upsertWriteProposal(p: WriteProposal): WriteProposal {
    this.db
      .prepare(
        `INSERT INTO write_proposals(
          id, session_id, message_id, requested_by, target_path, source_path, kind, status,
          size_bytes, bytes_written, exists_before, pre_write_sha256, post_write_sha256,
          backup_blob_id, content_blob_id, preview, diff_json, reason, reject_reason,
          error, resolved_by, created_at, resolved_at, rolled_back_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          target_path = excluded.target_path,
          status = excluded.status,
          size_bytes = excluded.size_bytes,
          bytes_written = excluded.bytes_written,
          exists_before = excluded.exists_before,
          pre_write_sha256 = excluded.pre_write_sha256,
          post_write_sha256 = excluded.post_write_sha256,
          backup_blob_id = excluded.backup_blob_id,
          content_blob_id = excluded.content_blob_id,
          preview = excluded.preview,
          diff_json = excluded.diff_json,
          reject_reason = excluded.reject_reason,
          error = excluded.error,
          resolved_by = excluded.resolved_by,
          resolved_at = excluded.resolved_at,
          rolled_back_at = excluded.rolled_back_at`
      )
      .run(
        p.id,
        p.sessionId,
        p.messageId,
        p.requestedBy,
        p.targetPath,
        p.sourcePath,
        p.kind,
        p.status,
        p.sizeBytes,
        p.bytesWritten,
        p.existsBefore ? 1 : 0,
        p.preWriteSha256,
        p.postWriteSha256,
        p.backupBlobId,
        p.contentBlobId,
        p.preview,
        p.diff ? JSON.stringify(p.diff) : null,
        p.reason,
        p.rejectReason,
        p.error,
        p.resolvedBy,
        p.createdAt,
        p.resolvedAt,
        p.rolledBackAt
      );
    return p;
  }

  getWriteProposal(id: string): WriteProposal | null {
    const row = this.db.prepare('SELECT * FROM write_proposals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWriteRow(row) : null;
  }

  listWriteProposals(filter: { status?: string; sessionId?: string; messageId?: string; limit?: number } = {}): WriteProposal[] {
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 500);
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.sessionId) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.messageId) {
      where.push('message_id = ?');
      params.push(filter.messageId);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM write_proposals ${whereSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWriteRow(r));
  }

  countPendingWrites(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM write_proposals WHERE status = 'pending'").get() as {
      c: number;
    };
    return Number(row?.c || 0);
  }

  // ==================== BLACKBOARD, VERIFICATIONS, TRANSITIONS ====================

  listBlackboardPins(sessionId: string): BlackboardPin[] {
    const rows = this.db
      .prepare('SELECT * FROM blackboard_pins WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      text: String(r.text),
      kind: (r.kind as BlackboardPin['kind']) || 'consensus',
      by: String(r.by_agent || 'you'),
      createdAt: String(r.created_at),
    }));
  }

  addBlackboardPin(pin: BlackboardPin): BlackboardPin {
    this.db
      .prepare('INSERT INTO blackboard_pins(id, session_id, text, kind, by_agent, created_at) VALUES(?, ?, ?, ?, ?, ?)')
      .run(pin.id, pin.sessionId, pin.text, pin.kind, pin.by, pin.createdAt);
    return pin;
  }

  removeBlackboardPin(sessionId: string, pinId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM blackboard_pins WHERE session_id = ? AND id = ?')
      .run(sessionId, pinId);
    return Number(res.changes || 0) > 0;
  }

  replaceBlackboardPins(sessionId: string, pins: BlackboardPin[]): BlackboardPin[] {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM blackboard_pins WHERE session_id = ?').run(sessionId);
      for (const pin of pins) {
        this.addBlackboardPin(pin);
      }
      return pins;
    });
  }

  addVerificationRun(run: VerificationRun): VerificationRun {
    this.db
      .prepare(
        `INSERT INTO verification_runs(id, session_id, command, cwd, exit_code, ok, duration_ms, stdout, stderr, timed_out, at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.sessionId,
        run.command,
        run.cwd,
        run.exitCode,
        run.ok ? 1 : 0,
        run.durationMs,
        run.stdout,
        run.stderr,
        run.timedOut ? 1 : 0,
        run.at
      );
    return run;
  }

  listVerificationRuns(sessionId: string, limit = 25): VerificationRun[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM (SELECT * FROM verification_runs WHERE session_id = ? ORDER BY at DESC LIMIT ?) ORDER BY at ASC'
      )
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      command: String(r.command),
      cwd: String(r.cwd),
      exitCode: Number(r.exit_code),
      ok: Boolean(r.ok),
      durationMs: Number(r.duration_ms),
      stdout: String(r.stdout || ''),
      stderr: String(r.stderr || ''),
      timedOut: Boolean(r.timed_out),
      at: String(r.at),
    }));
  }

  addStateTransition(tr: StateTransition): StateTransition {
    this.db
      .prepare(
        `INSERT INTO state_transitions(id, session_id, from_status, to_status, round, max_rounds, speaker, reason, at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(tr.id, tr.sessionId, tr.fromStatus, tr.toStatus, tr.round, tr.maxRounds, tr.speaker, tr.reason, tr.at);
    return tr;
  }

  listStateTransitions(sessionId: string, limit = 60): StateTransition[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM (SELECT * FROM state_transitions WHERE session_id = ? ORDER BY at DESC LIMIT ?) ORDER BY at ASC'
      )
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      fromStatus: String(r.from_status),
      toStatus: String(r.to_status),
      round: Number(r.round),
      maxRounds: Number(r.max_rounds),
      speaker: r.speaker ? String(r.speaker) : null,
      reason: String(r.reason),
      at: String(r.at),
    }));
  }

  // ==================== LEDGER, ARENAS, WATCHDOGS ====================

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
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      summary: String(r.summary),
      tags: safeJsonParse<string[]>(r.tags_json as string, []),
      workspaceDir: String(r.workspace_dir || ''),
      workspaceKey: String(r.workspace_key || 'global'),
      sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
      active: Boolean(r.active),
      createdAt: String(r.created_at),
    }));
  }

  insertLedgerEntry(entry: LedgerEntry): LedgerEntry {
    this.db
      .prepare(
        `INSERT INTO decision_ledger(id, title, summary, tags_json, workspace_dir, workspace_key, source_session_id, active, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.title,
        entry.summary,
        JSON.stringify(entry.tags || []),
        entry.workspaceDir,
        entry.workspaceKey,
        entry.sourceSessionId,
        entry.active ? 1 : 0,
        entry.createdAt
      );
    return entry;
  }

  deleteLedgerEntry(id: string): boolean {
    const res = this.db.prepare('DELETE FROM decision_ledger WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  listArenas(limit = 50): ArenaRecord[] {
    const rows = this.db.prepare('SELECT * FROM arenas ORDER BY created_at DESC LIMIT ?').all(limit) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      sourceSessionId: String(r.source_session_id),
      goal: String(r.goal),
      branchASessionId: String(r.branch_a_session_id),
      branchALabel: String(r.branch_a_label),
      branchBSessionId: String(r.branch_b_session_id),
      branchBLabel: String(r.branch_b_label),
      winner: r.winner ? (String(r.winner) as ArenaRecord['winner']) : null,
      notes: String(r.notes || ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertArena(a: ArenaRecord): ArenaRecord {
    this.db
      .prepare(
        `INSERT INTO arenas(
          id, source_session_id, goal, branch_a_session_id, branch_a_label,
          branch_b_session_id, branch_b_label, winner, notes, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          winner = excluded.winner,
          notes = excluded.notes,
          updated_at = excluded.updated_at`
      )
      .run(
        a.id,
        a.sourceSessionId,
        a.goal,
        a.branchASessionId,
        a.branchALabel,
        a.branchBSessionId,
        a.branchBLabel,
        a.winner,
        a.notes,
        a.createdAt,
        a.updatedAt
      );
    return a;
  }

  getArena(id: string): ArenaRecord | null {
    return this.listArenas(200).find((a) => a.id === id) ?? null;
  }

  deleteArena(id: string): boolean {
    const res = this.db.prepare('DELETE FROM arenas WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  listWatchdogs(): Watchdog[] {
    const rows = this.db.prepare('SELECT * FROM watchdogs ORDER BY created_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      workspaceDir: String(r.workspace_dir),
      command: String(r.command),
      intervalSec: Number(r.interval_sec || 300),
      enabled: Boolean(r.enabled),
      runCount: Number(r.run_count || 0),
      failCount: Number(r.fail_count || 0),
      lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
      lastOk: r.last_ok === null || r.last_ok === undefined ? null : Boolean(r.last_ok),
      lastExitCode: r.last_exit_code != null ? Number(r.last_exit_code) : null,
      lastDurationMs: r.last_duration_ms != null ? Number(r.last_duration_ms) : null,
      lastOutput: String(r.last_output || ''),
      createdAt: String(r.created_at),
    }));
  }

  getWatchdog(id: string): Watchdog | null {
    return this.listWatchdogs().find((w) => w.id === id) ?? null;
  }

  upsertWatchdog(w: Watchdog): Watchdog {
    this.db
      .prepare(
        `INSERT INTO watchdogs(
          id, name, workspace_dir, command, interval_sec, enabled, run_count, fail_count,
          last_run_at, last_ok, last_exit_code, last_duration_ms, last_output, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          workspace_dir = excluded.workspace_dir,
          command = excluded.command,
          interval_sec = excluded.interval_sec,
          enabled = excluded.enabled,
          run_count = excluded.run_count,
          fail_count = excluded.fail_count,
          last_run_at = excluded.last_run_at,
          last_ok = excluded.last_ok,
          last_exit_code = excluded.last_exit_code,
          last_duration_ms = excluded.last_duration_ms,
          last_output = excluded.last_output`
      )
      .run(
        w.id,
        w.name,
        w.workspaceDir,
        w.command,
        w.intervalSec,
        w.enabled ? 1 : 0,
        w.runCount,
        w.failCount,
        w.lastRunAt,
        w.lastOk === null ? null : w.lastOk ? 1 : 0,
        w.lastExitCode,
        w.lastDurationMs,
        w.lastOutput,
        w.createdAt
      );
    return w;
  }

  deleteWatchdog(id: string): boolean {
    const res = this.db.prepare('DELETE FROM watchdogs WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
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
    // Keep bounded table size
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

  /**
   * Computes authentic structured collaboration metrics directly from SQLite tables
   * (telemetry_events + deliveries + sessions + verification_runs), eliminating legacy regex trace mining.
   */
  buildCollaborationMetrics() {
    const agents = this.listAgents().filter((a) => a.id !== 'you');
    const telRows = this.db.prepare('SELECT * FROM telemetry_events').all() as Array<Record<string, unknown>>;
    const delFailRows = this.db
      .prepare("SELECT target_agent_id, COUNT(*) AS c FROM deliveries WHERE status = 'failed' GROUP BY target_agent_id")
      .all() as Array<{ target_agent_id: string; c: number }>;
    const msgCountRows = this.db
      .prepare('SELECT sender_id, COUNT(*) AS c FROM messages GROUP BY sender_id')
      .all() as Array<{ sender_id: string; c: number }>;

    const failByAgent = new Map(delFailRows.map((r) => [r.target_agent_id, Number(r.c)]));
    const msgByAgent = new Map(msgCountRows.map((r) => [r.sender_id, Number(r.c)]));

    let totalSaved = 0;
    let totalEstFull = 0;

    const agentStats = agents.map((ag) => {
      const rows = telRows.filter((r) => String(r.agent_id) === ag.id);
      const okRows = rows.filter((r) => Boolean(r.ok));
      const failRows = rows.filter((r) => !r.ok);
      const turns = Math.max(okRows.length, msgByAgent.get(ag.id) || 0);
      const failedTurns = Math.max(failRows.length, failByAgent.get(ag.id) || 0);
      const totalDuration = rows.reduce((acc, r) => acc + Number(r.duration_ms || 0), 0);
      const avgLatencyMs = rows.length > 0 ? Math.round(totalDuration / rows.length) : 0;
      const totalContextChars = rows.reduce((acc, r) => acc + Number(r.context_chars || 0), 0);
      const estFull = rows.reduce((acc, r) => acc + Number(r.estimated_full_chars || r.context_chars || 0), 0);
      const saved = Math.max(0, estFull - totalContextChars);
      const deltaTurns = rows.filter((r) => String(r.context_mode) === 'delta').length;
      const totalTokens = rows.reduce(
        (acc, r) => acc + Number(r.input_tokens || 0) + Number(r.output_tokens || 0),
        0
      );

      totalSaved += saved;
      totalEstFull += estFull;

      const totalAttempts = turns + failedTurns;
      return {
        id: ag.id,
        name: ag.name,
        handle: ag.handle,
        providerId: ag.providerId,
        turns,
        failedTurns,
        avgLatencyMs,
        avgContextChars: rows.length > 0 ? Math.round(totalContextChars / rows.length) : 0,
        deltaTurns,
        estimatedFullChars: estFull,
        estimatedSavedChars: saved,
        savingPct: estFull > 0 ? Math.round((saved / estFull) * 100) : 0,
        successRate: totalAttempts > 0 ? Math.round((turns / totalAttempts) * 100) : 100,
        totalTokens,
      };
    });

    const sessions = this.listSessions();
    const autoSessions = sessions.filter((s) => s.mode === 'unattended' || s.executionEngine === 'autonomous');
    const completed = autoSessions.filter((s) => s.status === 'completed');
    const consensusEarlyStops = completed.filter(
      (s) => s.consensusVotes.length >= 2 && s.currentRound < s.maxRounds
    ).length;
    const avgRoundsToComplete =
      completed.length > 0
        ? Number((completed.reduce((a, s) => a + s.currentRound, 0) / completed.length).toFixed(1))
        : 0;
    const totalVerifications = Number(
      (this.db.prepare('SELECT COUNT(*) AS c FROM verification_runs').get() as { c: number }).c || 0
    );
    const ledgerCount = Number(
      (this.db.prepare('SELECT COUNT(*) AS c FROM decision_ledger WHERE active = 1').get() as { c: number }).c || 0
    );

    return {
      generatedAt: nowIso(),
      summary: {
        totalAutonomousSessions: autoSessions.length,
        completedAutonomousSessions: completed.length,
        consensusEarlyStops,
        avgRoundsToComplete,
        totalVerifications,
        ledgerCount,
        overallSavingPct: totalEstFull > 0 ? Math.round((totalSaved / totalEstFull) * 100) : 0,
        totalSavedChars: totalSaved,
      },
      agents: agentStats,
    };
  }

  getDbFileSizeBytes(): number {
    try {
      return fs.statSync(this.dbPath).size;
    } catch {
      return 0;
    }
  }

  // ==================== v3.1: SESSION WORKTREES ====================

  upsertSessionWorktree(sessionId: string, wt: SessionWorktree): SessionWorktree {
    this.db
      .prepare(
        `INSERT INTO session_worktrees(
          session_id, base_repo_dir, worktree_path, branch_name, base_commit, status, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          base_repo_dir = excluded.base_repo_dir,
          worktree_path = excluded.worktree_path,
          branch_name = excluded.branch_name,
          base_commit = excluded.base_commit,
          status = excluded.status`
      )
      .run(sessionId, wt.baseRepoDir, wt.worktreePath, wt.branchName, wt.baseCommit, wt.status, wt.createdAt);
    return wt;
  }

  getSessionWorktree(sessionId: string): (SessionWorktree & { sessionId: string }) | null {
    const r = this.db.prepare('SELECT * FROM session_worktrees WHERE session_id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      sessionId: String(r.session_id),
      baseRepoDir: String(r.base_repo_dir),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      baseCommit: String(r.base_commit),
      status: String(r.status) as SessionWorktree['status'],
      createdAt: String(r.created_at),
    };
  }

  listSessionWorktrees(status?: SessionWorktree['status']): Array<SessionWorktree & { sessionId: string }> {
    const rows = (
      status
        ? this.db.prepare('SELECT * FROM session_worktrees WHERE status = ? ORDER BY created_at DESC').all(status)
        : this.db.prepare('SELECT * FROM session_worktrees ORDER BY created_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      baseRepoDir: String(r.base_repo_dir),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      baseCommit: String(r.base_commit),
      status: String(r.status) as SessionWorktree['status'],
      createdAt: String(r.created_at),
    }));
  }

  deleteSessionWorktree(sessionId: string): boolean {
    const res = this.db.prepare('DELETE FROM session_worktrees WHERE session_id = ?').run(sessionId);
    return Number(res.changes || 0) > 0;
  }

  // ==================== v3.1: TURN TELEMETRY ====================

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

  // ==================== v3.1: DELIVERY RECORDS ====================

  addDeliveryRecord(input: Omit<DeliveryRecord, 'id' | 'createdAt'>): DeliveryRecord {
    const rec: DeliveryRecord = {
      id: uid('dlv'),
      createdAt: nowIso(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO delivery_records(
          id, session_id, kind, repo_dir, branch_name, commit_hash, pr_url,
          title, verified, allow_unverified, files_json, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.sessionId,
        rec.kind,
        rec.repoDir,
        rec.branchName,
        rec.commitHash,
        rec.prUrl,
        rec.title,
        rec.verified ? 1 : 0,
        rec.allowUnverified ? 1 : 0,
        JSON.stringify(rec.files || []),
        rec.createdAt
      );
    return rec;
  }

  listDeliveryRecords(opts: { sessionId?: string; limit?: number } = {}): DeliveryRecord[] {
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
    const rows = (
      opts.sessionId
        ? this.db
            .prepare('SELECT * FROM delivery_records WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
            .all(opts.sessionId, limit)
        : this.db.prepare('SELECT * FROM delivery_records ORDER BY created_at DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      kind: String(r.kind) as DeliveryRecord['kind'],
      repoDir: String(r.repo_dir),
      branchName: String(r.branch_name),
      commitHash: r.commit_hash ? String(r.commit_hash) : null,
      prUrl: r.pr_url ? String(r.pr_url) : null,
      title: String(r.title || ''),
      verified: Boolean(r.verified),
      allowUnverified: Boolean(r.allow_unverified),
      files: safeJsonParse<string[]>(r.files_json as string, []),
      createdAt: String(r.created_at),
    }));
  }

  // ==================== v3.1: CONTROL PLANE (WORKSPACES / RULES / EVENTS) ====================

  listRegisteredWorkspaces(): RegisteredWorkspace[] {
    const rows = this.db.prepare('SELECT * FROM workspaces ORDER BY updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      repoDir: String(r.repo_dir),
      defaultVerifyCmd: String(r.default_verify_cmd || 'npm test'),
      defaultPreset: String(r.default_preset || 'dev_pipeline') as RegisteredWorkspace['defaultPreset'],
      defaultIsolation: (r.default_isolation === 'shared' ? 'shared' : 'git_worktree') as IsolationMode,
      enabled: Boolean(r.enabled),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getRegisteredWorkspace(id: string): RegisteredWorkspace | null {
    return this.listRegisteredWorkspaces().find((w) => w.id === id) ?? null;
  }

  findRegisteredWorkspaceByRepoDir(repoDir: string): RegisteredWorkspace | null {
    const key = normalizeWorkspaceKey(repoDir);
    return this.listRegisteredWorkspaces().find((w) => normalizeWorkspaceKey(w.repoDir) === key) ?? null;
  }

  upsertRegisteredWorkspace(w: RegisteredWorkspace): RegisteredWorkspace {
    this.db
      .prepare(
        `INSERT INTO workspaces(
          id, name, repo_dir, default_verify_cmd, default_preset, default_isolation, enabled, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          repo_dir = excluded.repo_dir,
          default_verify_cmd = excluded.default_verify_cmd,
          default_preset = excluded.default_preset,
          default_isolation = excluded.default_isolation,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`
      )
      .run(
        w.id,
        w.name,
        w.repoDir,
        w.defaultVerifyCmd,
        w.defaultPreset,
        w.defaultIsolation,
        w.enabled ? 1 : 0,
        w.createdAt,
        w.updatedAt
      );
    return w;
  }

  deleteRegisteredWorkspace(id: string): boolean {
    const res = this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  listTriggerRules(workspaceId?: string): TriggerRule[] {
    const rows = (
      workspaceId
        ? this.db.prepare('SELECT * FROM trigger_rules WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId)
        : this.db.prepare('SELECT * FROM trigger_rules ORDER BY created_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      workspaceId: String(r.workspace_id),
      kind: String(r.kind) as TriggerRule['kind'],
      eventFilter: String(r.event_filter || ''),
      verifyCmd: String(r.verify_cmd || ''),
      preset: String(r.preset || 'dev_pipeline') as TriggerRule['preset'],
      participants: safeJsonParse<string[]>(r.participants_json as string, ['gemini', 'codex', 'workbuddy']),
      autoStart: Boolean(r.auto_start),
      cooldownSec: Number(r.cooldown_sec || 600),
      budgetPolicy: BudgetPolicySchema.parse(
        safeJsonParse<Partial<BudgetPolicy>>(r.budget_policy_json as string, DEFAULT_BUDGET_POLICY)
      ),
      enabled: Boolean(r.enabled),
      lastTriggeredAt: r.last_triggered_at ? String(r.last_triggered_at) : null,
      triggerCount: Number(r.trigger_count || 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getTriggerRule(id: string): TriggerRule | null {
    return this.listTriggerRules().find((r) => r.id === id) ?? null;
  }

  upsertTriggerRule(rule: TriggerRule): TriggerRule {
    const budget = BudgetPolicySchema.parse(rule.budgetPolicy ?? DEFAULT_BUDGET_POLICY);
    this.db
      .prepare(
        `INSERT INTO trigger_rules(
          id, name, workspace_id, kind, event_filter, verify_cmd, preset, participants_json,
          auto_start, cooldown_sec, budget_policy_json, enabled, last_triggered_at, trigger_count,
          created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          workspace_id = excluded.workspace_id,
          kind = excluded.kind,
          event_filter = excluded.event_filter,
          verify_cmd = excluded.verify_cmd,
          preset = excluded.preset,
          participants_json = excluded.participants_json,
          auto_start = excluded.auto_start,
          cooldown_sec = excluded.cooldown_sec,
          budget_policy_json = excluded.budget_policy_json,
          enabled = excluded.enabled,
          last_triggered_at = excluded.last_triggered_at,
          trigger_count = excluded.trigger_count,
          updated_at = excluded.updated_at`
      )
      .run(
        rule.id,
        rule.name,
        rule.workspaceId,
        rule.kind,
        rule.eventFilter,
        rule.verifyCmd,
        rule.preset,
        JSON.stringify(rule.participants),
        rule.autoStart ? 1 : 0,
        rule.cooldownSec,
        JSON.stringify(budget),
        rule.enabled ? 1 : 0,
        rule.lastTriggeredAt,
        rule.triggerCount,
        rule.createdAt,
        rule.updatedAt
      );
    return rule;
  }

  deleteTriggerRule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM trigger_rules WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  addControlPlaneEvent(input: Omit<ControlPlaneEvent, 'id' | 'createdAt'>): ControlPlaneEvent {
    const ev: ControlPlaneEvent = {
      id: uid('cpe'),
      createdAt: nowIso(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO control_plane_events(
          id, workspace_id, rule_id, kind, dedupe_key, status, summary, session_id, payload_json, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ev.id,
        ev.workspaceId,
        ev.ruleId,
        ev.kind,
        ev.dedupeKey,
        ev.status,
        ev.summary,
        ev.sessionId,
        ev.payload ? JSON.stringify(ev.payload) : null,
        ev.createdAt
      );
    this.db
      .prepare('DELETE FROM control_plane_events WHERE id NOT IN (SELECT id FROM control_plane_events ORDER BY created_at DESC LIMIT 500)')
      .run();
    return ev;
  }

  listControlPlaneEvents(limit = 100): ControlPlaneEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM control_plane_events ORDER BY created_at DESC LIMIT ?')
      .all(Math.min(500, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: r.workspace_id ? String(r.workspace_id) : null,
      ruleId: r.rule_id ? String(r.rule_id) : null,
      kind: String(r.kind) as ControlPlaneEvent['kind'],
      dedupeKey: String(r.dedupe_key),
      status: String(r.status) as ControlPlaneEvent['status'],
      summary: String(r.summary),
      sessionId: r.session_id ? String(r.session_id) : null,
      payload: safeJsonParse<Record<string, unknown> | null>(r.payload_json as string, null),
      createdAt: String(r.created_at),
    }));
  }

  hasRecentControlPlaneDedupeKey(dedupeKey: string, windowMs = 10 * 60 * 1000): boolean {
    if (!dedupeKey) return false;
    const cutoff = new Date(Date.now() - windowMs).toISOString();
    const row = this.db
      .prepare("SELECT id FROM control_plane_events WHERE dedupe_key = ? AND status = 'triggered' AND created_at >= ? LIMIT 1")
      .get(dedupeKey, cutoff) as { id?: string } | undefined;
    return Boolean(row?.id);
  }

  // ==================== v3.2: FAILURE SNAPSHOTS & PITFALL MEMORY ====================

  addFailureSnapshot(input: Omit<FailureSnapshot, 'id' | 'createdAt'>): FailureSnapshot {
    const snap: FailureSnapshot = {
      id: uid('fsnap'),
      createdAt: nowIso(),
      ...input,
      dirtyDiff: String(input.dirtyDiff || '').slice(0, 64_000),
      errorExcerpt: String(input.errorExcerpt || '').slice(0, 4000),
    };
    this.db
      .prepare(
        `INSERT INTO failure_snapshots(
          id, session_id, round, reason, git_head, dirty_diff, verify_run_id, error_signature, error_excerpt, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        snap.id,
        snap.sessionId,
        snap.round,
        snap.reason,
        snap.gitHead,
        snap.dirtyDiff,
        snap.verifyRunId,
        snap.errorSignature,
        snap.errorExcerpt,
        snap.createdAt
      );
    return snap;
  }

  private mapFailureSnapshotRow(r: Record<string, unknown>): FailureSnapshot {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      round: Number(r.round || 0),
      reason: String(r.reason || ''),
      gitHead: r.git_head ? String(r.git_head) : null,
      dirtyDiff: String(r.dirty_diff || ''),
      verifyRunId: r.verify_run_id ? String(r.verify_run_id) : null,
      errorSignature: String(r.error_signature || ''),
      errorExcerpt: String(r.error_excerpt || ''),
      createdAt: String(r.created_at),
    };
  }

  listFailureSnapshots(sessionId: string, limit = 20): FailureSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM failure_snapshots WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(sessionId, Math.min(100, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFailureSnapshotRow(r));
  }

  getFailureSnapshot(id: string): FailureSnapshot | null {
    const row = this.db.prepare('SELECT * FROM failure_snapshots WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapFailureSnapshotRow(row) : null;
  }

  private mapPitfallRow(r: Record<string, unknown>): PitfallEntry {
    return {
      id: String(r.id),
      repoKey: String(r.repo_key),
      sessionId: r.session_id ? String(r.session_id) : null,
      errorSignature: String(r.error_signature),
      command: String(r.command || ''),
      symptom: String(r.symptom || ''),
      fixSummary: String(r.fix_summary || ''),
      files: safeJsonParse<string[]>(r.files_json as string, []),
      hitCount: Number(r.hit_count || 1),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  upsertPitfallEntry(input: {
    workspaceDir: string;
    sessionId?: string | null;
    errorSignature: string;
    command?: string;
    symptom: string;
    fixSummary: string;
    files?: string[];
  }): PitfallEntry {
    const repoKey = normalizeWorkspaceKey(input.workspaceDir) || 'global';
    const sig = String(input.errorSignature || '').trim() || uid('sig');
    const ts = nowIso();
    const existing = this.db
      .prepare('SELECT * FROM pitfall_entries WHERE repo_key = ? AND error_signature = ?')
      .get(repoKey, sig) as Record<string, unknown> | undefined;

    if (existing) {
      const nextHits = Number(existing.hit_count || 1) + 1;
      const mergedFiles = Array.from(
        new Set([...safeJsonParse<string[]>(existing.files_json as string, []), ...(input.files || [])])
      ).slice(0, 20);
      this.db
        .prepare(
          `UPDATE pitfall_entries
           SET session_id = ?, command = ?, symptom = ?, fix_summary = ?, files_json = ?, hit_count = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.sessionId ?? (existing.session_id ? String(existing.session_id) : null),
          input.command || String(existing.command || ''),
          input.symptom.slice(0, 800),
          input.fixSummary.slice(0, 1200),
          JSON.stringify(mergedFiles),
          nextHits,
          ts,
          String(existing.id)
        );
      const updated = this.db.prepare('SELECT * FROM pitfall_entries WHERE id = ?').get(String(existing.id)) as Record<
        string,
        unknown
      >;
      return this.mapPitfallRow(updated);
    }

    const entry: PitfallEntry = {
      id: uid('pit'),
      repoKey,
      sessionId: input.sessionId ?? null,
      errorSignature: sig,
      command: (input.command || '').slice(0, 240),
      symptom: input.symptom.slice(0, 800),
      fixSummary: input.fixSummary.slice(0, 1200),
      files: (input.files || []).slice(0, 20),
      hitCount: 1,
      createdAt: ts,
      updatedAt: ts,
    };
    this.db
      .prepare(
        `INSERT INTO pitfall_entries(
          id, repo_key, session_id, error_signature, command, symptom, fix_summary, files_json, hit_count, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.repoKey,
        entry.sessionId,
        entry.errorSignature,
        entry.command,
        entry.symptom,
        entry.fixSummary,
        JSON.stringify(entry.files),
        entry.hitCount,
        entry.createdAt,
        entry.updatedAt
      );
    return entry;
  }

  listPitfallEntries(workspaceDir?: string, limit = 30): PitfallEntry[] {
    const max = Math.min(200, Math.max(1, limit));
    if (workspaceDir && workspaceDir.trim()) {
      const repoKey = normalizeWorkspaceKey(workspaceDir);
      const rows = this.db
        .prepare('SELECT * FROM pitfall_entries WHERE repo_key = ? ORDER BY hit_count DESC, updated_at DESC LIMIT ?')
        .all(repoKey, max) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapPitfallRow(r));
    }
    const rows = this.db
      .prepare('SELECT * FROM pitfall_entries ORDER BY updated_at DESC LIMIT ?')
      .all(max) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPitfallRow(r));
  }

  searchPitfalls(workspaceDir: string, query = '', limit = 3): PitfallEntry[] {
    const all = this.listPitfallEntries(workspaceDir, 50);
    if (all.length === 0) return [];
    const tokens = String(query || '')
      .toLowerCase()
      .split(/[\s,.;:/\\()[\]{}"'`]+/)
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return all.slice(0, limit);

    const scored = all.map((entry) => {
      const haystack = `${entry.command} ${entry.symptom} ${entry.fixSummary} ${entry.files.join(' ')}`.toLowerCase();
      let score = entry.hitCount * 0.5;
      for (const tok of tokens) {
        if (haystack.includes(tok)) score += 3;
      }
      return { entry, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.entry);
  }

  deletePitfallEntry(id: string): boolean {
    const res = this.db.prepare('DELETE FROM pitfall_entries WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  // ==================== v3.2: VISUAL VERIFY RUNS ====================

  private mapVisualVerifyRow(r: Record<string, unknown>): VisualVerifyRun {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      url: String(r.url),
      viewport: {
        width: Number(r.viewport_width || 1440),
        height: Number(r.viewport_height || 900),
      },
      ok: Boolean(r.ok),
      durationMs: Number(r.duration_ms || 0),
      screenshotPath: r.screenshot_path ? String(r.screenshot_path) : null,
      baselineRunId: r.baseline_run_id ? String(r.baseline_run_id) : null,
      diffPath: r.diff_path ? String(r.diff_path) : null,
      diffRatio: typeof r.diff_ratio === 'number' ? r.diff_ratio : null,
      diffPixels: typeof r.diff_pixels === 'number' ? r.diff_pixels : null,
      consoleErrors: safeJsonParse<string[]>(r.console_errors_json as string, []),
      pageErrors: safeJsonParse<string[]>(r.page_errors_json as string, []),
      missingSelectors: safeJsonParse<string[]>(r.missing_selectors_json as string, []),
      horizontalOverflowPx: Number(r.horizontal_overflow_px || 0),
      summary: String(r.summary || ''),
      reviewerPrompt: String(r.reviewer_prompt || ''),
      at: String(r.at),
    };
  }

  addVisualVerifyRun(run: VisualVerifyRun): VisualVerifyRun {
    this.db
      .prepare(
        `INSERT INTO visual_verify_runs(
          id, session_id, url, viewport_width, viewport_height, ok, duration_ms,
          screenshot_path, baseline_run_id, diff_path, diff_ratio, diff_pixels,
          console_errors_json, page_errors_json, missing_selectors_json,
          horizontal_overflow_px, summary, reviewer_prompt, at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.sessionId,
        run.url,
        run.viewport.width,
        run.viewport.height,
        run.ok ? 1 : 0,
        run.durationMs,
        run.screenshotPath,
        run.baselineRunId ?? null,
        run.diffPath ?? null,
        typeof run.diffRatio === 'number' ? run.diffRatio : null,
        typeof run.diffPixels === 'number' ? run.diffPixels : null,
        JSON.stringify(run.consoleErrors || []),
        JSON.stringify(run.pageErrors || []),
        JSON.stringify(run.missingSelectors || []),
        run.horizontalOverflowPx,
        run.summary,
        run.reviewerPrompt,
        run.at
      );
    return run;
  }

  listVisualVerifyRuns(sessionId: string, limit = 15): VisualVerifyRun[] {
    const rows = this.db
      .prepare('SELECT * FROM visual_verify_runs WHERE session_id = ? ORDER BY at DESC LIMIT ?')
      .all(sessionId, Math.min(50, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVisualVerifyRow(r));
  }

  listAllVisualVerifyRuns(limit = 500): VisualVerifyRun[] {
    const rows = this.db
      .prepare('SELECT * FROM visual_verify_runs ORDER BY at DESC LIMIT ?')
      .all(Math.min(1000, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVisualVerifyRow(r));
  }

  findLatestPassVisualVerifyRun(
    sessionId: string,
    url: string,
    viewportWidth: number,
    viewportHeight: number
  ): VisualVerifyRun | null {
    const row = this.db
      .prepare(
        `SELECT * FROM visual_verify_runs
         WHERE session_id = ? AND url = ? AND viewport_width = ? AND viewport_height = ?
           AND ok = 1 AND screenshot_path IS NOT NULL
         ORDER BY at DESC LIMIT 1`
      )
      .get(sessionId, url, viewportWidth, viewportHeight) as Record<string, unknown> | undefined;
    return row ? this.mapVisualVerifyRow(row) : null;
  }

  getVisualVerifyRun(id: string): VisualVerifyRun | null {
    const row = this.db.prepare('SELECT * FROM visual_verify_runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapVisualVerifyRow(row) : null;
  }
}

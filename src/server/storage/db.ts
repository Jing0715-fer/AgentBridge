import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  HubConfigSchema,
  type Agent,
  type ArenaRecord,
  type BehaviorEvent,
  type BlackboardPin,
  type Channel,
  type ControlPlaneEvent,
  type Delivery,
  type DeliveryRecord,
  type ExternalMcpServer,
  type FailureSnapshot,
  type HubConfig,
  type LedgerCategory,
  type LedgerEntry,
  type Message,
  type PitfallEntry,
  type RegisteredWorkspace,
  type Session,
  type SessionTask,
  type SessionWorktree,
  type StateTransition,
  type TelemetryEvent,
  type TraceEvent,
  type TriggerRule,
  type TurnTelemetry,
  type VerificationRun,
  type VisualVerifyRun,
  type Watchdog,
  type WriteProposal,
} from '../../shared/schemas.js';
import { nowIso, safeJsonParse } from '../utils/ids.js';
import { BlobStore } from './blob-store.js';
import { AttachmentsRepo } from './db-attachments.js';
import { BanditRepo } from './db-bandit.js';
import { CanaryRepo } from './db-canary.js';
import { ControlPlaneRepo } from './db-control-plane.js';
import { EvalsRepo } from './db-evals.js';
import { GovernanceRepo } from './db-governance.js';
import { LedgerMcpRepo } from './db-ledger-mcp.js';
import { MessagesTelemetryRepo } from './db-messages.js';
import { ModelPoolRepo } from './db-model-pool.js';
import { ReplayRepo } from './db-replay.js';
import { ensureSchemaMigrations, SCHEMA_SQL } from './db-schema.js';
import { SchedulesRepo } from './db-schedules.js';
import { SecurityAuditRepo } from './db-security-audit.js';
import { SessionsRepo } from './db-sessions.js';
import { TelemetryMemoryRepo } from './db-telemetry.js';
import { WorkersRepo } from './db-workers.js';
import { WorkflowsRepo } from './db-workflows.js';

export type StoredAgent = Agent & { authToken: string };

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

/**
 * Lightweight SQLite storage facade delegating domain tables to modular repositories
 * while keeping 100% API compatibility across server routes, orchestrator, and tests.
 */
export class AgentBridgeStore {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly blobs: BlobStore;
  public readonly schedules: SchedulesRepo;
  public readonly modelPool: ModelPoolRepo;
  public readonly attachments: AttachmentsRepo;
  public readonly workflows: WorkflowsRepo;
  public readonly evals: EvalsRepo;
  public readonly canary: CanaryRepo;
  public readonly replay: ReplayRepo;
  public readonly workers: WorkersRepo;
  public readonly bandit: BanditRepo;
  public readonly security: SecurityAuditRepo;
  private readonly sessionsRepo: SessionsRepo;
  private readonly messagesRepo: MessagesTelemetryRepo;
  private readonly governanceRepo: GovernanceRepo;
  private readonly ledgerMcpRepo: LedgerMcpRepo;
  private readonly controlPlaneRepo: ControlPlaneRepo;
  private readonly telemetryMemoryRepo: TelemetryMemoryRepo;
  private txDepth = 0;

  constructor(public readonly dataDir: string, defaultWorkspace = process.cwd()) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, 'agentbridge.db');
    this.blobs = new BlobStore(dataDir);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SCHEMA_SQL);
    ensureSchemaMigrations(this.db);
    this.sessionsRepo = new SessionsRepo(this.db);
    this.messagesRepo = new MessagesTelemetryRepo(this.db);
    this.governanceRepo = new GovernanceRepo(this.db);
    this.ledgerMcpRepo = new LedgerMcpRepo(this.db);
    this.controlPlaneRepo = new ControlPlaneRepo(this.db);
    this.telemetryMemoryRepo = new TelemetryMemoryRepo(this.db);
    this.schedules = new SchedulesRepo(this.db);
    this.modelPool = new ModelPoolRepo(this.db);
    this.attachments = new AttachmentsRepo(this.db);
    this.workflows = new WorkflowsRepo(this.db);
    this.evals = new EvalsRepo(this.db);
    this.canary = new CanaryRepo(this.db);
    this.replay = new ReplayRepo(this.db);
    this.workers = new WorkersRepo(this.db);
    this.bandit = new BanditRepo(this.db);
    this.security = new SecurityAuditRepo(this.db);
    this.ensureDefaults(defaultWorkspace);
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
    if (!cfgRow) this.saveConfig(createDefaultConfig(defaultWorkspace));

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
          id: 'you', name: 'Human Operator', handle: 'you', providerId: 'human',
          providerLabel: 'Human Operator', role: 'Coordinator / Approver', color: '#38bdf8',
          avatar: 'HU', status: 'online', routingMode: 'manual', webhookUrl: '', authToken: '',
          hasAuthToken: false, sandboxAutoReply: false, lastAckAt: null, lastAction: 'workspace_ready',
          capabilities: ['approval', 'triage', 'override'], lastSeen: ts,
        },
        {
          id: 'gemini', name: 'Gemini', handle: 'gemini', providerId: 'gemini-web',
          providerLabel: 'Gemini Web MCP (127.0.0.1:8765)', role: 'Architecture, Research & Synthesis',
          color: '#818cf8', avatar: 'GM', status: 'online', routingMode: 'mentions_only', webhookUrl: '',
          authToken: '', hasAuthToken: false, sandboxAutoReply: false, lastAckAt: null, lastAction: 'idle',
          capabilities: ['planning', 'architecture', 'review', 'synthesis', 'image-gen'], lastSeen: ts,
        },
        {
          id: 'codex', name: 'Codex', handle: 'codex', providerId: 'codex',
          providerLabel: 'Codex CLI / MCP', role: 'Code Generation, Patch & Refactor', color: '#fbbf24',
          avatar: 'CX', status: 'online', routingMode: 'mentions_only', webhookUrl: '', authToken: '',
          hasAuthToken: false, sandboxAutoReply: false, lastAckAt: null, lastAction: 'idle',
          capabilities: ['coding', 'testing', 'git', 'debugging'], lastSeen: ts,
        },
        {
          id: 'workbuddy', name: 'WorkBuddy', handle: 'workbuddy', providerId: 'workbuddy',
          providerLabel: 'WorkBuddy CLI (codebuddy -p)', role: 'Workspace Ops, Testing & QA',
          color: '#34d399', avatar: 'WB', status: 'online', routingMode: 'mentions_only', webhookUrl: '',
          authToken: '', hasAuthToken: false, sandboxAutoReply: false, lastAckAt: null, lastAction: 'idle',
          capabilities: ['workspace', 'tasks', 'automation', 'qa'], lastSeen: ts,
        },
        {
          id: 'claude', name: 'Claude Code', handle: 'claude', providerId: 'claude-code',
          providerLabel: 'Claude Code CLI (claude -p)', role: 'Deep Reasoning & Refactoring',
          color: '#f97316', avatar: 'CL', status: 'offline', routingMode: 'mentions_only', webhookUrl: '',
          authToken: '', hasAuthToken: false, sandboxAutoReply: false, lastAckAt: null, lastAction: 'idle',
          capabilities: ['coding', 'review', 'architecture'], lastSeen: ts,
        },
      ];
      for (const ag of defaults) this.upsertAgent(ag);
    }
  }

  reconcileRuntimeState(): { healedSessions: number; healedAgents: number; healedDeliveries: number } {
    const sRes = this.db
      .prepare(
        "UPDATE sessions SET status = 'paused', current_speaker = NULL, active_blind_batch_json = NULL, turn_epoch = turn_epoch + 1, updated_at = ? WHERE status IN ('running', 'waiting_agent', 'verifying')"
      )
      .run(nowIso());
    this.db.prepare("UPDATE session_tasks SET status = 'pending', updated_at = ? WHERE status = 'running'").run(nowIso());
    const aRes = this.db
      .prepare("UPDATE agents SET status = 'online', last_action = 'idle' WHERE status = 'busy' OR last_action LIKE '%_running' OR last_action = 'gemini_web_thinking'")
      .run();
    const dRes = this.db
      .prepare("UPDATE deliveries SET status = 'interrupted', error = COALESCE(error, '服务端重启中断') WHERE status IN ('thinking', 'streaming', 'pending')")
      .run();
    this.schedules.healStaleRunningRuns();

    for (const wt of this.listSessionWorktrees('active')) {
      if (!fs.existsSync(wt.worktreePath)) {
        const nextWt: SessionWorktree = { ...wt, status: 'removed' };
        this.upsertSessionWorktree(wt.sessionId, nextWt);
        const sess = this.getSession(wt.sessionId);
        if (sess) {
          sess.worktree = nextWt;
          if (sess.workspaceDir.toLowerCase() === wt.worktreePath.toLowerCase()) sess.workspaceDir = wt.baseRepoDir;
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

  // ==================== CONFIG, CHANNELS, AGENTS ====================

  getConfig(): HubConfig {
    const row = this.db.prepare("SELECT value_json FROM config_kv WHERE key = 'hub'").get() as
      | { value_json?: string }
      | undefined;
    return HubConfigSchema.parse(safeJsonParse<Record<string, unknown>>(row?.value_json, {}));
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

  listChannels(): Channel[] {
    const rows = this.db.prepare('SELECT id, name, topic, created_at FROM channels ORDER BY created_at ASC').all() as Array<{
      id: string; name: string; topic: string; created_at: string;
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
          name = excluded.name, handle = excluded.handle, provider_id = excluded.provider_id,
          provider_label = excluded.provider_label, role = excluded.role, color = excluded.color,
          avatar = excluded.avatar, status = excluded.status, routing_mode = excluded.routing_mode,
          webhook_url = excluded.webhook_url, auth_token = excluded.auth_token,
          sandbox_auto_reply = excluded.sandbox_auto_reply, last_ack_at = excluded.last_ack_at,
          last_action = excluded.last_action, capabilities_json = excluded.capabilities_json, last_seen = excluded.last_seen`
      )
      .run(
        agent.id.toLowerCase(), agent.name, agent.handle.toLowerCase(), agent.providerId, agent.providerLabel,
        agent.role, agent.color, agent.avatar, agent.status, agent.routingMode, agent.webhookUrl,
        agent.authToken || '', agent.sandboxAutoReply ? 1 : 0, agent.lastAckAt, agent.lastAction,
        JSON.stringify(agent.capabilities || []), agent.lastSeen
      );
    return { ...agent, hasAuthToken: Boolean(agent.authToken?.trim()) };
  }

  deleteAgent(id: string): boolean {
    const clean = id.toLowerCase();
    if (['you', 'gemini', 'codex', 'workbuddy', 'claude'].includes(clean)) return false;
    const res = this.db.prepare('DELETE FROM agents WHERE id = ?').run(clean);
    return Number(res.changes || 0) > 0;
  }

  // ==================== SESSIONS, TASKS & WORKTREES (SessionsRepo) ====================

  listSessions(): Session[] { return this.sessionsRepo.listSessions(); }
  listChildSessions(parentSessionId: string): Session[] { return this.sessionsRepo.listChildSessions(parentSessionId); }
  getSession(id: string): Session | null { return this.sessionsRepo.getSession(id); }
  upsertSession(s: Session): Session { return this.sessionsRepo.upsertSession(s); }
  deleteSession(id: string): boolean { return this.transaction(() => this.sessionsRepo.deleteSessionRows(id)); }

  listSessionTasks(sessionId: string): SessionTask[] { return this.sessionsRepo.listSessionTasks(sessionId); }
  getSessionTask(sessionId: string, taskId: string): SessionTask | null { return this.sessionsRepo.getSessionTask(sessionId, taskId); }
  upsertSessionTask(task: SessionTask): SessionTask { return this.sessionsRepo.upsertSessionTask(task); }
  deleteSessionTask(sessionId: string, taskId: string): boolean { return this.sessionsRepo.deleteSessionTask(sessionId, taskId); }
  clearSessionTasks(sessionId: string): void { this.sessionsRepo.clearSessionTasks(sessionId); }

  upsertSessionWorktree(sessionId: string, wt: SessionWorktree): SessionWorktree { return this.sessionsRepo.upsertSessionWorktree(sessionId, wt); }
  getSessionWorktree(sessionId: string): (SessionWorktree & { sessionId: string }) | null { return this.sessionsRepo.getSessionWorktree(sessionId); }
  listSessionWorktrees(status?: SessionWorktree['status']): Array<SessionWorktree & { sessionId: string }> { return this.sessionsRepo.listSessionWorktrees(status); }
  deleteSessionWorktree(sessionId: string): boolean { return this.sessionsRepo.deleteSessionWorktree(sessionId); }

  // ==================== MESSAGES, TRACES & TELEMETRY (MessagesTelemetryRepo) ====================

  insertMessage(msg: Message): Message { return this.transaction(() => this.messagesRepo.insertMessageRow(msg)); }
  updateMessagePayload(messageId: string, payload: Record<string, unknown> | null): Message | null { return this.messagesRepo.updateMessagePayload(messageId, payload); }
  getMessage(id: string): Message | null { return this.messagesRepo.getMessage(id); }
  listMessages(filter: { sessionId?: string | null; channelId?: string | null; limit?: number } = {}): Message[] { return this.messagesRepo.listMessages(filter); }
  upsertDelivery(del: Delivery): Delivery { return this.messagesRepo.upsertDelivery(del); }
  searchMessages(filter: { q?: string; sessionId?: string; channelId?: string; senderId?: string; limit?: number }) { return this.messagesRepo.searchMessages(filter); }

  listInboxForAgent(agentId: string, opts: { unreadOnly?: boolean; since?: string | null; limit?: number } = {}): Message[] {
    const cleanId = agentId.toLowerCase();
    const agent = this.getAgent(cleanId);
    const since = opts.since || (opts.unreadOnly && agent?.lastAckAt ? agent.lastAckAt : null);
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    return this.listMessages({ limit: 500 })
      .filter((m) => {
        if (m.senderId === cleanId) return false;
        if (since && m.createdAt <= since) return false;
        return m.mentions.includes(cleanId) || m.mentions.includes('all') || m.deliveries.some((d) => d.targetAgentId === cleanId);
      })
      .slice(-limit);
  }

  addTrace(input: Omit<TraceEvent, 'id' | 'timestamp'>): TraceEvent { return this.messagesRepo.addTrace(input); }
  listTraces(limit = 200): TraceEvent[] { return this.messagesRepo.listTraces(limit); }
  addBehavior(input: Omit<BehaviorEvent, 'id' | 'timestamp'>): BehaviorEvent { return this.messagesRepo.addBehavior(input); }
  listBehaviors(limit = 150): BehaviorEvent[] { return this.messagesRepo.listBehaviors(limit); }
  addTelemetry(ev: Omit<TelemetryEvent, 'id' | 'createdAt'>): TelemetryEvent { return this.messagesRepo.addTelemetry(ev); }
  addTurnTelemetry(input: Omit<TurnTelemetry, 'id' | 'createdAt'>): TurnTelemetry { return this.messagesRepo.addTurnTelemetry(input); }
  listTurnTelemetry(opts: { sessionId?: string; limit?: number } = {}): TurnTelemetry[] { return this.messagesRepo.listTurnTelemetry(opts); }
  markLatestTurnTelemetryVerify(sessionId: string, passed: boolean): void { this.messagesRepo.markLatestTurnTelemetryVerify(sessionId, passed); }

  // ==================== WRITES, BLACKBOARD, ARENAS, WATCHDOGS (GovernanceRepo) ====================

  upsertWriteProposal(p: WriteProposal): WriteProposal { return this.governanceRepo.upsertWriteProposal(p); }
  getWriteProposal(id: string): WriteProposal | null { return this.governanceRepo.getWriteProposal(id); }
  listWriteProposals(filter: { status?: string; sessionId?: string; messageId?: string; limit?: number } = {}): WriteProposal[] { return this.governanceRepo.listWriteProposals(filter); }
  countPendingWrites(): number { return this.governanceRepo.countPendingWrites(); }
  listBlackboardPins(sessionId: string): BlackboardPin[] { return this.governanceRepo.listBlackboardPins(sessionId); }
  addBlackboardPin(pin: BlackboardPin): BlackboardPin { return this.governanceRepo.addBlackboardPin(pin); }
  removeBlackboardPin(sessionId: string, pinId: string): boolean { return this.governanceRepo.removeBlackboardPin(sessionId, pinId); }
  replaceBlackboardPins(sessionId: string, pins: BlackboardPin[]): BlackboardPin[] {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM blackboard_pins WHERE session_id = ?').run(sessionId);
      for (const pin of pins) this.governanceRepo.addBlackboardPin(pin);
      return pins;
    });
  }
  addVerificationRun(run: VerificationRun): VerificationRun { return this.governanceRepo.addVerificationRun(run); }
  listVerificationRuns(sessionId: string, limit = 25): VerificationRun[] { return this.governanceRepo.listVerificationRuns(sessionId, limit); }
  addStateTransition(tr: StateTransition): StateTransition { return this.governanceRepo.addStateTransition(tr); }
  listStateTransitions(sessionId: string, limit = 60): StateTransition[] { return this.governanceRepo.listStateTransitions(sessionId, limit); }
  listArenas(limit = 50): ArenaRecord[] { return this.governanceRepo.listArenas(limit); }
  upsertArena(a: ArenaRecord): ArenaRecord { return this.governanceRepo.upsertArena(a); }
  getArena(id: string): ArenaRecord | null { return this.governanceRepo.getArena(id); }
  deleteArena(id: string): boolean { return this.governanceRepo.deleteArena(id); }
  listWatchdogs(): Watchdog[] { return this.governanceRepo.listWatchdogs(); }
  getWatchdog(id: string): Watchdog | null { return this.governanceRepo.getWatchdog(id); }
  upsertWatchdog(w: Watchdog): Watchdog { return this.governanceRepo.upsertWatchdog(w); }
  deleteWatchdog(id: string): boolean { return this.governanceRepo.deleteWatchdog(id); }

  // ==================== LEDGER FTS5 & EXTERNAL MCP SERVERS (LedgerMcpRepo) ====================

  listLedger(workspaceDir?: string, limit = 100): LedgerEntry[] { return this.ledgerMcpRepo.listLedger(workspaceDir, limit); }
  insertLedgerEntry(entry: LedgerEntry): LedgerEntry { return this.ledgerMcpRepo.insertLedgerEntry(entry); }
  deleteLedgerEntry(id: string): boolean { return this.ledgerMcpRepo.deleteLedgerEntry(id); }
  searchLedger(opts: { query?: string; workspaceDir?: string; category?: LedgerCategory; limit?: number }): LedgerEntry[] { return this.ledgerMcpRepo.searchLedger(opts); }
  listExternalMcpServers(): ExternalMcpServer[] { return this.ledgerMcpRepo.listExternalMcpServers(); }
  getExternalMcpServer(id: string): ExternalMcpServer | null { return this.ledgerMcpRepo.getExternalMcpServer(id); }
  upsertExternalMcpServer(srv: ExternalMcpServer): ExternalMcpServer { return this.ledgerMcpRepo.upsertExternalMcpServer(srv); }
  deleteExternalMcpServer(id: string): boolean { return this.ledgerMcpRepo.deleteExternalMcpServer(id); }

  // ==================== CONTROL PLANE & MEMORY REPOS ====================

  addDeliveryRecord(input: Omit<DeliveryRecord, 'id' | 'createdAt'>): DeliveryRecord { return this.controlPlaneRepo.addDeliveryRecord(input); }
  listDeliveryRecords(opts: { sessionId?: string; limit?: number } = {}): DeliveryRecord[] { return this.controlPlaneRepo.listDeliveryRecords(opts); }
  listRegisteredWorkspaces(): RegisteredWorkspace[] { return this.controlPlaneRepo.listRegisteredWorkspaces(); }
  getRegisteredWorkspace(id: string): RegisteredWorkspace | null { return this.controlPlaneRepo.getRegisteredWorkspace(id); }
  findRegisteredWorkspaceByRepoDir(repoDir: string): RegisteredWorkspace | null { return this.controlPlaneRepo.findRegisteredWorkspaceByRepoDir(repoDir); }
  upsertRegisteredWorkspace(w: RegisteredWorkspace): RegisteredWorkspace { return this.controlPlaneRepo.upsertRegisteredWorkspace(w); }
  deleteRegisteredWorkspace(id: string): boolean { return this.controlPlaneRepo.deleteRegisteredWorkspace(id); }
  listTriggerRules(workspaceId?: string): TriggerRule[] { return this.controlPlaneRepo.listTriggerRules(workspaceId); }
  getTriggerRule(id: string): TriggerRule | null { return this.controlPlaneRepo.getTriggerRule(id); }
  upsertTriggerRule(rule: TriggerRule): TriggerRule { return this.controlPlaneRepo.upsertTriggerRule(rule); }
  deleteTriggerRule(id: string): boolean { return this.controlPlaneRepo.deleteTriggerRule(id); }
  addControlPlaneEvent(input: Omit<ControlPlaneEvent, 'id' | 'createdAt'>): ControlPlaneEvent { return this.controlPlaneRepo.addControlPlaneEvent(input); }
  listControlPlaneEvents(limit = 100): ControlPlaneEvent[] { return this.controlPlaneRepo.listControlPlaneEvents(limit); }
  hasRecentControlPlaneDedupeKey(dedupeKey: string, windowMs = 10 * 60 * 1000): boolean { return this.controlPlaneRepo.hasRecentControlPlaneDedupeKey(dedupeKey, windowMs); }

  addFailureSnapshot(input: Omit<FailureSnapshot, 'id' | 'createdAt'>): FailureSnapshot { return this.telemetryMemoryRepo.addFailureSnapshot(input); }
  listFailureSnapshots(sessionId: string, limit = 20): FailureSnapshot[] { return this.telemetryMemoryRepo.listFailureSnapshots(sessionId, limit); }
  getFailureSnapshot(id: string): FailureSnapshot | null { return this.telemetryMemoryRepo.getFailureSnapshot(id); }
  upsertPitfallEntry(input: { workspaceDir: string; sessionId?: string | null; errorSignature: string; command?: string; symptom: string; fixSummary: string; files?: string[] }): PitfallEntry { return this.telemetryMemoryRepo.upsertPitfallEntry(input); }
  listPitfallEntries(workspaceDir?: string, limit = 30): PitfallEntry[] { return this.telemetryMemoryRepo.listPitfallEntries(workspaceDir, limit); }
  searchPitfalls(workspaceDir: string, query = '', limit = 3): PitfallEntry[] { return this.telemetryMemoryRepo.searchPitfalls(workspaceDir, query, limit); }
  deletePitfallEntry(id: string): boolean { return this.telemetryMemoryRepo.deletePitfallEntry(id); }
  addVisualVerifyRun(run: VisualVerifyRun): VisualVerifyRun { return this.telemetryMemoryRepo.addVisualVerifyRun(run); }
  listVisualVerifyRuns(sessionId: string, limit = 15): VisualVerifyRun[] { return this.telemetryMemoryRepo.listVisualVerifyRuns(sessionId, limit); }
  listAllVisualVerifyRuns(limit = 500): VisualVerifyRun[] { return this.telemetryMemoryRepo.listAllVisualVerifyRuns(limit); }
  findLatestPassVisualVerifyRun(sessionId: string, url: string, viewportWidth: number, viewportHeight: number): VisualVerifyRun | null { return this.telemetryMemoryRepo.findLatestPassVisualVerifyRun(sessionId, url, viewportWidth, viewportHeight); }
  getVisualVerifyRun(id: string): VisualVerifyRun | null { return this.telemetryMemoryRepo.getVisualVerifyRun(id); }

  // ==================== METRICS & FILE SIZE ====================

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
      const totalContextChars = rows.reduce((acc, r) => acc + Number(r.context_chars || 0), 0);
      const estFull = rows.reduce((acc, r) => acc + Number(r.estimated_full_chars || r.context_chars || 0), 0);
      const saved = Math.max(0, estFull - totalContextChars);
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
        avgLatencyMs: rows.length > 0 ? Math.round(totalDuration / rows.length) : 0,
        avgContextChars: rows.length > 0 ? Math.round(totalContextChars / rows.length) : 0,
        deltaTurns: rows.filter((r) => String(r.context_mode) === 'delta').length,
        estimatedFullChars: estFull,
        estimatedSavedChars: saved,
        savingPct: estFull > 0 ? Math.round((saved / estFull) * 100) : 0,
        successRate: totalAttempts > 0 ? Math.round((turns / totalAttempts) * 100) : 100,
        totalTokens: rows.reduce((acc, r) => acc + Number(r.input_tokens || 0) + Number(r.output_tokens || 0), 0),
      };
    });

    const sessions = this.listSessions();
    const autoSessions = sessions.filter((s) => s.mode === 'unattended' || s.executionEngine === 'autonomous');
    const completed = autoSessions.filter((s) => s.status === 'completed');
    return {
      generatedAt: nowIso(),
      summary: {
        totalAutonomousSessions: autoSessions.length,
        completedAutonomousSessions: completed.length,
        consensusEarlyStops: completed.filter((s) => s.consensusVotes.length >= 2 && s.currentRound < s.maxRounds).length,
        avgRoundsToComplete: completed.length > 0 ? Number((completed.reduce((a, s) => a + s.currentRound, 0) / completed.length).toFixed(1)) : 0,
        totalVerifications: Number((this.db.prepare('SELECT COUNT(*) AS c FROM verification_runs').get() as { c: number }).c || 0),
        ledgerCount: Number((this.db.prepare('SELECT COUNT(*) AS c FROM decision_ledger WHERE active = 1').get() as { c: number }).c || 0),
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
}

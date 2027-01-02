import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Channel, HubConfig, Session, SessionWorktree } from '../../shared/schemas.js';
import type { StoredAgent } from './db.js';
import { nowIso } from '../utils/ids.js';

export interface DbBootstrapHost {
  db: DatabaseSync;
  saveConfig(config: HubConfig): HubConfig;
  upsertChannel(channel: Channel): Channel;
  upsertAgent(agent: StoredAgent): StoredAgent;
  listAgents(): StoredAgent[];
  listSessions(): Session[];
  getSession(id: string): Session | null;
  upsertSession(s: Session): Session;
  listSessionWorktrees(status?: SessionWorktree['status']): Array<SessionWorktree & { sessionId: string }>;
  upsertSessionWorktree(sessionId: string, wt: SessionWorktree): SessionWorktree;
  healStaleScheduleRuns(): void;
}

export function ensureDefaultRecords(host: DbBootstrapHost, defaultConfig: HubConfig): void {
  const cfgRow = host.db.prepare("SELECT value_json FROM config_kv WHERE key = 'hub'").get() as
    | { value_json?: string }
    | undefined;
  if (!cfgRow) host.saveConfig(defaultConfig);

  const chCount = (host.db.prepare('SELECT COUNT(*) AS c FROM channels').get() as { c: number }).c;
  if (chCount === 0) {
    const ts = nowIso();
    host.upsertChannel({
      id: 'general-hub',
      name: 'general-hub',
      topic: '多 Agent 实时协作主频道 · 支持会话隔离、流式输出与安全审批',
      createdAt: ts,
    });
    host.upsertChannel({
      id: 'code-review',
      name: 'code-review',
      topic: 'Gemini 架构评审 ↔ Codex 精准补丁 ↔ WorkBuddy 测试验收',
      createdAt: ts,
    });
  }

  const agCount = (host.db.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c;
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
    for (const ag of defaults) host.upsertAgent(ag);
  }
}

export function reconcileRuntimeStateImpl(
  host: DbBootstrapHost
): { healedSessions: number; healedAgents: number; healedDeliveries: number } {
  const sRes = host.db
    .prepare(
      "UPDATE sessions SET status = 'paused', current_speaker = NULL, active_blind_batch_json = NULL, turn_epoch = turn_epoch + 1, updated_at = ? WHERE status IN ('running', 'waiting_agent', 'verifying')"
    )
    .run(nowIso());
  host.db.prepare("UPDATE session_tasks SET status = 'pending', updated_at = ? WHERE status = 'running'").run(nowIso());
  const aRes = host.db
    .prepare(
      "UPDATE agents SET status = 'online', last_action = 'idle' WHERE status = 'busy' OR last_action LIKE '%_running' OR last_action = 'gemini_web_thinking'"
    )
    .run();
  const dRes = host.db
    .prepare(
      "UPDATE deliveries SET status = 'interrupted', error = COALESCE(error, '服务端重启中断') WHERE status IN ('thinking', 'streaming', 'pending')"
    )
    .run();
  host.healStaleScheduleRuns();

  for (const wt of host.listSessionWorktrees('active')) {
    if (!fs.existsSync(wt.worktreePath)) {
      const nextWt: SessionWorktree = { ...wt, status: 'removed' };
      host.upsertSessionWorktree(wt.sessionId, nextWt);
      const sess = host.getSession(wt.sessionId);
      if (sess) {
        sess.worktree = nextWt;
        if (sess.workspaceDir.toLowerCase() === wt.worktreePath.toLowerCase()) sess.workspaceDir = wt.baseRepoDir;
        sess.updatedAt = nowIso();
        host.upsertSession(sess);
      }
    }
  }

  return {
    healedSessions: Number(sRes.changes || 0),
    healedAgents: Number(aRes.changes || 0),
    healedDeliveries: Number(dRes.changes || 0),
  };
}

export function buildCollaborationMetricsImpl(host: DbBootstrapHost) {
  const agents = host.listAgents().filter((a) => a.id !== 'you');
  const telRows = host.db.prepare('SELECT * FROM telemetry_events').all() as Array<Record<string, unknown>>;
  const delFailRows = host.db
    .prepare("SELECT target_agent_id, COUNT(*) AS c FROM deliveries WHERE status = 'failed' GROUP BY target_agent_id")
    .all() as Array<{ target_agent_id: string; c: number }>;
  const msgCountRows = host.db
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

  const sessions = host.listSessions();
  const autoSessions = sessions.filter((s) => s.mode === 'unattended' || s.executionEngine === 'autonomous');
  const completed = autoSessions.filter((s) => s.status === 'completed');
  return {
    generatedAt: nowIso(),
    summary: {
      totalAutonomousSessions: autoSessions.length,
      completedAutonomousSessions: completed.length,
      consensusEarlyStops: completed.filter((s) => s.consensusVotes.length >= 2 && s.currentRound < s.maxRounds).length,
      avgRoundsToComplete:
        completed.length > 0 ? Number((completed.reduce((a, s) => a + s.currentRound, 0) / completed.length).toFixed(1)) : 0,
      totalVerifications: Number((host.db.prepare('SELECT COUNT(*) AS c FROM verification_runs').get() as { c: number }).c || 0),
      ledgerCount: Number((host.db.prepare('SELECT COUNT(*) AS c FROM decision_ledger WHERE active = 1').get() as { c: number }).c || 0),
      overallSavingPct: totalEstFull > 0 ? Math.round((totalSaved / totalEstFull) * 100) : 0,
      totalSavedChars: totalSaved,
    },
    agents: agentStats,
  };
}

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpProfile } from '../shared/schemas.js';
import type { HubRequester } from './mcp-tools-v42.js';

export interface CoreToolAgentMeta {
  agent: string;
  host: string;
  port: number;
  profile: McpProfile;
}

const S = { type: 'string' };
const N = { type: 'number' };
const B = { type: 'boolean' };
const SA = { type: 'array', items: S };
const E = (values: string[]) => ({ type: 'string', enum: values });
const t = (name: string, description: string, properties: Record<string, object> = {}, required?: string[]): Tool => ({
  name,
  description,
  inputSchema: { type: 'object', properties, ...(required?.length ? { required } : {}) },
});

export function getCoreToolsForProfile(agent: string, profile: McpProfile): Tool[] {
  const readOnly: Tool[] = [
    t('bridge_get_status', 'Get AgentBridge hub status, active sessions, agents, and guardrail config.'),
    t('bridge_list_sessions', 'List all collaboration sessions with participants, rounds, and status.'),
    t('bridge_read_messages', 'Read recent messages from a specific sessionId or channelId.', { sessionId: S, channelId: S, limit: N }),
    t('bridge_poll_inbox', 'Pull unread messages addressed to this agent (@mention or @all).', { agentId: { type: 'string', description: `Default: ${agent}` }, unreadOnly: B }),
    t('bridge_list_write_proposals', 'List pending and resolved local file write/patch proposals.', { status: E(['pending', 'approved', 'auto_approved', 'rejected', 'failed', 'rolled_back']) }),
    t('bridge_get_session_budget', 'Get live duration, token, cost, and consecutive-failure budget utilization.', { sessionId: S }, ['sessionId']),
    t('bridge_get_worktree_diff', 'Read git diff, changed files, and merge conflict pre-check for a session worktree.', { sessionId: S }, ['sessionId']),
    t('bridge_get_repo_map', 'Get compact zero-dependency workspace Repo Map ranked by query relevance.', { workspaceDir: S, query: S, maxChars: N }),
    t('bridge_search_memory', 'Search cross-session Decision Ledger memory using SQLite FTS5 + category filters.', { query: S, workspaceDir: S, category: E(['architecture', 'pitfall', 'convention', 'decision']), limit: N }),
    t('bridge_list_session_tasks', 'List Task DAG subtasks (ownerAgent, dependsOn, files, status) for a session.', { sessionId: S }, ['sessionId']),
    t('bridge_list_control_plane_workspaces', 'List registered Control Plane repositories and trigger rules.'),
  ];

  const collab: Tool[] = [
    t('bridge_ack_messages', 'Acknowledge inbox messages as read/handled.', { agentId: S, upTo: S }),
    t('bridge_send_message', 'Send a message to a session or channel as this agent.', { content: S, sessionId: S, channelId: S, senderId: S, replyTo: S, files: SA, payload: { type: 'object' } }, ['content']),
    t('bridge_handoff_task', 'Send a structured task handoff to another agent (@targetAgent).', { targetAgent: S, goal: S, sessionId: S, context: S, acceptanceCriteria: SA, channelId: S }, ['targetAgent', 'goal']),
    t('bridge_pin_blackboard', 'Pin a consensus, constraint, or verification note to a session blackboard.', { sessionId: S, text: S, kind: E(['consensus', 'constraint', 'verification']) }, ['sessionId', 'text']),
    t('bridge_update_task_status', 'Update status or result summary of a Task DAG subtask.', { sessionId: S, taskId: S, status: E(['pending', 'running', 'completed', 'failed', 'skipped']), resultSummary: S }, ['sessionId', 'taskId', 'status']),
    t('bridge_distill_memory', 'Distill a session digest into tagged Decision Ledger memory entries.', { sessionId: S, category: E(['architecture', 'pitfall', 'convention', 'decision']), maxEntries: N }, ['sessionId']),
  ];

  const full: Tool[] = [
    t('bridge_propose_file_write', 'Propose writing or copying a local file via AgentBridge policy & approval queue.', { targetPath: S, content: S, sourcePath: S, mode: E(['overwrite', 'append']), reason: S, sessionId: S }, ['targetPath']),
    t('bridge_propose_patch', 'Propose a surgical search_replace or unified_diff patch to a local file.', { targetPath: S, patch: S, mode: E(['search_replace', 'unified_diff']), reason: S, sessionId: S }, ['targetPath', 'patch']),
    t('bridge_create_session', 'Create a new multi-agent collaboration session.', { title: S, goal: S, participants: SA, debatePreset: E(['balanced', 'red_blue', 'code_review', 'feasibility_audit', 'dev_pipeline']), executionEngine: E(['autonomous', 'parallel_blind', 'dynamic_router', 'mcp_inbox', 'sandbox']), workspaceDir: S, maxRounds: N, autoVerifyCmd: S, autoStart: B }),
    t('bridge_start_session', 'Start or resume an existing collaboration session.', { sessionId: S }, ['sessionId']),
    t('bridge_abort_turn', 'Abort an active in-flight agent turn or verification run by turnId.', { turnId: S }, ['turnId']),
    t('bridge_run_verify', 'Run a policy-checked verification command inside a session.', { sessionId: S, command: S, cwd: S }, ['sessionId', 'command']),
    t('run_workbuddy_task', 'Run a task via local WorkBuddy CLI (capped by server permission ceiling).', { prompt: S, cwd: S, model: S, effort: E(['auto', 'low', 'medium', 'high', 'max']), fallbackModel: S, timeoutMs: N, json: B, sessionId: S }, ['prompt']),
    t('run_codex_task', 'Run a task via local Codex CLI/MCP (capped by server sandbox ceiling).', { prompt: S, cwd: S, model: S, effort: E(['auto', 'low', 'medium', 'high', 'xhigh']), sandbox: E(['read-only', 'workspace-write', 'danger-full-access']), transport: E(['mcp', 'cli']), timeoutMs: N, sessionId: S }, ['prompt']),
    t('bridge_session_replay', 'Fetch structured chronological replay timeline and KPIs for a session.', { sessionId: S }, ['sessionId']),
    t('bridge_provider_pareto', 'Retrieve Provider Pareto Frontier benchmarks (Pass@1, tokens/turn, USD).'),
    t('bridge_blast_radius_check', 'Run Pre-Commit Blast-Radius & Anti-Tampering Guard against a session worktree.', { sessionId: S, changedFiles: SA, diffText: S }, ['sessionId']),
    t('bridge_pitfalls_sync_all', 'Broadcast sanitized Pitfall memory entries across registered workspaces.', { sourceWorkspaceDir: S, targetWorkspaceDirs: SA, minHitCount: N }),
    t('bridge_delivery_attestation', 'Generate tamper-evident SHA-256 Delivery Attestation manifest.', { sessionId: S }, ['sessionId']),
    t('bridge_provision_worktree', 'Provision an isolated Git Worktree sandbox for a session.', { sessionId: S, baseRepoDir: S }, ['sessionId']),
    t('bridge_preview_delivery', 'Preview Conventional Commit message, changed files, and Draft PR body.', { sessionId: S }, ['sessionId']),
    t('bridge_ingest_control_plane_event', 'Ingest a structured Control Plane trigger event subject to Loop Guard.', { workspaceId: S, repoDir: S, kind: E(['cron_verify', 'git_hook', 'webhook']), eventName: S, summary: S, dedupeKey: S }, ['kind', 'summary']),
  ];

  if (profile === 'read_only') return readOnly;
  if (profile === 'collab_only') return [...readOnly, ...collab];
  return [...readOnly, ...collab, ...full];
}

export async function executeCoreToolCall(
  meta: CoreToolAgentMeta,
  name: string,
  args: Record<string, unknown>,
  req: HubRequester
): Promise<{ handled: boolean; result?: unknown }> {
  const enc = (v: unknown) => encodeURIComponent(String(v || ''));
  const ok = (result: unknown) => ({ handled: true, result });
  switch (name) {
    case 'bridge_get_status': {
      const data = (await req('/api/state')) as {
        config?: unknown;
        activeTurns?: unknown;
        sessions?: Array<{ id: string; title: string; status: string; currentRound: number; maxRounds: number; participants: string[] }>;
      };
      return ok({
        hub: `${meta.host}:${meta.port}`,
        thisAgent: meta.agent,
        profile: meta.profile,
        config: data.config,
        activeTurns: data.activeTurns,
        sessions: (data.sessions || []).map((s) => ({ id: s.id, title: s.title, status: s.status, round: `${s.currentRound}/${s.maxRounds}`, participants: s.participants })),
      });
    }
    case 'bridge_list_sessions': return ok(await req('/api/sessions'));
    case 'bridge_read_messages': {
      const lim = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const qs = args.sessionId ? `sessionId=${enc(args.sessionId)}&limit=${lim}` : `channelId=${enc(args.channelId || 'general-hub')}&limit=${lim}`;
      return ok(await req(`/api/messages?${qs}`));
    }
    case 'bridge_poll_inbox':
      return ok(await req(`/api/agents/${enc(String(args.agentId || meta.agent).toLowerCase())}/inbox?unreadOnly=${args.unreadOnly !== false}`));
    case 'bridge_ack_messages':
      return ok(await req(`/api/agents/${enc(String(args.agentId || meta.agent).toLowerCase())}/ack`, { method: 'POST', body: { upTo: args.upTo || null } }));
    case 'bridge_send_message': {
      const payload = Array.isArray(args.files) && args.files.length > 0 ? { ...(args.payload || {}), files: args.files } : args.payload || null;
      const s = String(args.senderId || meta.agent).toLowerCase();
      return ok(await req('/api/messages', { method: 'POST', body: { channelId: args.channelId || 'general-hub', sessionId: args.sessionId || null, senderId: s === 'you' ? meta.agent : s, content: args.content, replyTo: args.replyTo || null, payload, sourceTransport: 'mcp' } }));
    }
    case 'bridge_handoff_task': {
      const target = String(args.targetAgent || '').replace(/^@/, '').trim().toLowerCase();
      if (!target) throw new Error('targetAgent is required');
      const criteria = Array.isArray(args.acceptanceCriteria) ? args.acceptanceCriteria : [];
      const content = [`@${target} [结构化任务交接] ${args.goal}`, args.context ? `上下文：${args.context}` : '', criteria.length ? `验收标准：\n${criteria.map((c: string, i: number) => `${i + 1}. ${c}`).join('\n')}` : ''].filter(Boolean).join('\n');
      return ok(await req('/api/messages', { method: 'POST', body: { channelId: args.channelId || 'general-hub', sessionId: args.sessionId || null, senderId: meta.agent, content, sourceTransport: 'mcp', payload: { protocol: 'agent-bridge/handoff-v1', from: meta.agent, to: target, goal: args.goal, acceptanceCriteria: criteria } } }));
    }
    case 'bridge_pin_blackboard':
      return ok(await req(`/api/sessions/${enc(args.sessionId)}/blackboard`, { method: 'PATCH', body: { action: 'add', text: args.text, kind: args.kind || 'consensus', by: meta.agent } }));
    case 'bridge_propose_file_write':
      return ok(await req('/api/writes/propose', { method: 'POST', body: { targetPath: args.targetPath, content: args.content, sourcePath: args.sourcePath, mode: args.mode || 'overwrite', reason: args.reason || `由 @${meta.agent} 发起的本地写入请求`, requestedBy: meta.agent, sessionId: args.sessionId || null } }));
    case 'bridge_propose_patch':
      return ok(await req('/api/writes/propose', { method: 'POST', body: { targetPath: args.targetPath, content: args.patch, mode: args.mode === 'unified_diff' ? 'unified_diff' : 'search_replace', reason: args.reason || `由 @${meta.agent} 发起的局部补丁提案`, requestedBy: meta.agent, sessionId: args.sessionId || null } }));
    case 'bridge_list_write_proposals':
      return ok(await req(`/api/writes${args.status ? `?status=${enc(args.status)}` : ''}`));
    case 'bridge_create_session':
      return ok(await req('/api/sessions', { method: 'POST', body: args }));
    case 'bridge_start_session':
      return ok(await req(`/api/sessions/${enc(args.sessionId)}/start`, { method: 'POST', body: {} }));
    case 'bridge_abort_turn':
      return ok(await req(`/api/turns/${enc(args.turnId)}/abort`, { method: 'POST', body: {} }));
    case 'bridge_run_verify':
      return ok(await req(`/api/sessions/${enc(args.sessionId)}/verify`, { method: 'POST', body: { command: args.command, cwd: args.cwd }, timeoutMs: 120_000 }));
    case 'run_workbuddy_task':
      return ok(await req('/api/workbuddy/run', { method: 'POST', body: { ...args, requestedBy: meta.agent }, timeoutMs: Math.min(Number(args.timeoutMs) || 900_000, 1_800_000) + 30_000 }));
    case 'run_codex_task':
      return ok(await req('/api/codex/run', { method: 'POST', body: { ...args, requestedBy: meta.agent }, timeoutMs: Math.min(Number(args.timeoutMs) || 900_000, 1_800_000) + 30_000 }));
    case 'bridge_session_replay': return ok(await req(`/api/sessions/${enc(args.sessionId)}/replay`));
    case 'bridge_provider_pareto': return ok(await req('/api/benchmarks/providers'));
    case 'bridge_blast_radius_check': return ok(await req(`/api/sessions/${enc(args.sessionId)}/blast-radius-check`, { method: 'POST', body: { changedFiles: args.changedFiles, diffText: args.diffText } }));
    case 'bridge_pitfalls_sync_all': return ok(await req('/api/pitfalls/sync-all', { method: 'POST', body: { sourceWorkspaceDir: args.sourceWorkspaceDir, targetWorkspaceDirs: args.targetWorkspaceDirs, minHitCount: args.minHitCount } }));
    case 'bridge_delivery_attestation': return ok(await req(`/api/sessions/${enc(args.sessionId)}/attestation`));
    case 'bridge_get_session_budget': return ok(await req(`/api/sessions/${enc(args.sessionId)}/budget`));
    case 'bridge_get_worktree_diff': return ok(await req(`/api/sessions/${enc(args.sessionId)}/worktree/diff`));
    case 'bridge_get_repo_map': {
      const p = new URLSearchParams();
      if (args.workspaceDir) p.set('workspaceDir', String(args.workspaceDir));
      if (args.query) p.set('query', String(args.query));
      if (args.maxChars) p.set('maxChars', String(args.maxChars));
      return ok(await req(`/api/workspace/repo-map${p.toString() ? `?${p}` : ''}`));
    }
    case 'bridge_search_memory': {
      const p = new URLSearchParams();
      if (args.query) p.set('q', String(args.query));
      if (args.workspaceDir) p.set('workspaceDir', String(args.workspaceDir));
      if (args.category) p.set('category', String(args.category));
      if (args.limit) p.set('limit', String(args.limit));
      return ok(await req(`/api/ledger/search${p.toString() ? `?${p}` : ''}`));
    }
    case 'bridge_list_session_tasks': return ok(await req(`/api/sessions/${enc(args.sessionId)}/tasks`));
    case 'bridge_list_control_plane_workspaces': return ok(await req('/api/control-plane/workspaces'));
    case 'bridge_update_task_status':
      return ok(await req(`/api/sessions/${enc(args.sessionId)}/tasks/${enc(args.taskId)}`, { method: 'PATCH', body: { status: args.status, ...(args.resultSummary !== undefined ? { resultSummary: String(args.resultSummary) } : {}) } }));
    case 'bridge_distill_memory':
      return ok(await req(`/api/sessions/${enc(args.sessionId)}/digest-to-ledger`, { method: 'POST', body: { category: args.category, maxEntries: args.maxEntries } }));
    case 'bridge_provision_worktree':
      return ok(await req(`/api/sessions/${enc(args.sessionId)}/worktree/provision`, { method: 'POST', body: { baseRepoDir: args.baseRepoDir } }));
    case 'bridge_preview_delivery':
      return ok(await req(`/api/sessions/${enc(args.sessionId)}/deliver/preview`, { method: 'POST', body: {} }));
    case 'bridge_ingest_control_plane_event':
      return ok(await req('/api/control-plane/events', { method: 'POST', body: { workspaceId: args.workspaceId, repoDir: args.repoDir, kind: args.kind, eventName: args.eventName, summary: args.summary, dedupeKey: args.dedupeKey } }));
    default:
      return { handled: false };
  }
}

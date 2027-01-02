import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { DEBATE_PRESETS } from '../shared/constants.js';
import type { McpProfile } from '../shared/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface McpCliConfig {
  agent: string;
  host: string;
  port: number;
  profile: McpProfile;
  token: string;
}

export function parseMcpArgs(argv: string[]): McpCliConfig {
  let agent = process.env.AGENT_BRIDGE_ID || 'gemini';
  let host = process.env.AGENT_BRIDGE_HOST || '127.0.0.1';
  let port = Number(process.env.AGENT_BRIDGE_PORT || 3880);
  let profile = (process.env.AGENT_BRIDGE_MCP_PROFILE || 'full') as McpProfile;
  let token = process.env.AGENT_BRIDGE_TOKEN || '';
  let dataDir = process.env.AGENT_BRIDGE_DATA_DIR || path.resolve(__dirname, '..', '..', 'data');

  for (let i = 2; i < argv.length; i += 1) {
    const k = argv[i];
    const next = i + 1 < argv.length ? argv[i + 1] : undefined;
    if (k === '--agent' && next) {
      agent = next;
      i += 1;
    } else if (k === '--host' && next) {
      host = next;
      i += 1;
    } else if (k === '--port' && next) {
      const p = Number(next);
      if (Number.isFinite(p) && p > 0) port = p;
      i += 1;
    } else if (k === '--profile' && next && ['read_only', 'collab_only', 'full'].includes(next)) {
      profile = next as McpProfile;
      i += 1;
    } else if (k === '--token' && next) {
      token = next;
      i += 1;
    } else if (k === '--data-dir' && next) {
      dataDir = next;
      i += 1;
    }
  }

  if (!token) {
    const tokenPath = path.join(dataDir, '.bridge-token');
    try {
      if (fs.existsSync(tokenPath)) {
        token = fs.readFileSync(tokenPath, 'utf8').trim();
      }
    } catch {}
  }

  if (!['read_only', 'collab_only', 'full'].includes(profile)) {
    profile = 'full';
  }

  return { agent: agent.toLowerCase(), host, port, profile, token };
}

/**
 * Native http.request helper with explicit long-task timeout support
 * (avoids undici fetch's silent 300s headersTimeout abort on 15-minute agent tasks!).
 */
function hubRequest(
  cfg: McpCliConfig,
  pathname: string,
  opts: { method?: string; body?: unknown; timeoutMs?: number } = {}
): Promise<any> {
  return new Promise((resolve, reject) => {
    const method = opts.method || 'GET';
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'));
    }
    if (cfg.token) {
      headers.Authorization = `Bearer ${cfg.token}`;
    }

    const req = http.request(
      {
        hostname: cfg.host,
        port: cfg.port,
        path: pathname,
        method,
        headers,
        timeout: opts.timeoutMs ?? 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxBytes = 10 * 1024 * 1024;
        res.on('data', (c: Buffer) => {
          total += c.byteLength;
          if (total <= maxBytes) chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: any;
          try {
            data = text ? JSON.parse(text) : {};
          } catch {
            data = { raw: text };
          }
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(data?.error || `HTTP ${res.statusCode}`));
          } else {
            resolve(data);
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Hub request timed out after ${opts.timeoutMs ?? 30_000}ms`));
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function buildToolsForProfile(cfg: McpCliConfig): Tool[] {
  const readOnlyTools: Tool[] = [
    {
      name: 'bridge_get_status',
      description: 'Get AgentBridge hub status, active sessions, agents, and guardrail config.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'bridge_list_sessions',
      description: 'List all collaboration sessions with participants, rounds, and status.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'bridge_read_messages',
      description: 'Read recent messages from a specific sessionId or channelId.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          channelId: { type: 'string' },
          limit: { type: 'number' },
        },
      },
    },
    {
      name: 'bridge_poll_inbox',
      description: 'Pull unread messages addressed to this agent (@mention or @all).',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: `Default: ${cfg.agent}` },
          unreadOnly: { type: 'boolean' },
        },
      },
    },
    {
      name: 'bridge_list_write_proposals',
      description: 'List pending and resolved local file write/patch proposals.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'approved', 'auto_approved', 'rejected', 'failed', 'rolled_back'] },
        },
      },
    },
    {
      name: 'bridge_get_session_budget',
      description: 'Get live duration, token, cost, and consecutive-failure budget utilization for a session.',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_get_worktree_diff',
      description: 'Read git diff, changed files, and merge conflict pre-check for a session worktree (read-only).',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_get_repo_map',
      description: 'Get compact zero-dependency workspace Repo Map with top exported symbols ranked by query relevance.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceDir: { type: 'string' },
          query: { type: 'string' },
          maxChars: { type: 'number' },
        },
      },
    },
    {
      name: 'bridge_search_memory',
      description: 'Search cross-session Decision Ledger memory using SQLite FTS5 + category filters.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          workspaceDir: { type: 'string' },
          category: { type: 'string', enum: ['architecture', 'pitfall', 'convention', 'decision'] },
          limit: { type: 'number' },
        },
      },
    },
    {
      name: 'bridge_list_session_tasks',
      description: 'List Task DAG subtasks (ownerAgent, dependsOn, files, status) for a session.',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_list_control_plane_workspaces',
      description: 'List registered Control Plane repositories and trigger rules (read-only).',
      inputSchema: { type: 'object', properties: {} },
    },
  ];

  const collabTools: Tool[] = [
    {
      name: 'bridge_ack_messages',
      description: 'Acknowledge inbox messages as read/handled.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          upTo: { type: 'string' },
        },
      },
    },
    {
      name: 'bridge_send_message',
      description: 'Send a message to a session or channel as this agent.',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          sessionId: { type: 'string' },
          channelId: { type: 'string' },
          senderId: { type: 'string' },
          replyTo: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          payload: { type: 'object' },
        },
        required: ['content'],
      },
    },
    {
      name: 'bridge_handoff_task',
      description: 'Send a structured task handoff to another agent (@targetAgent) inside a session.',
      inputSchema: {
        type: 'object',
        properties: {
          targetAgent: { type: 'string' },
          goal: { type: 'string' },
          sessionId: { type: 'string' },
          context: { type: 'string' },
          acceptanceCriteria: { type: 'array', items: { type: 'string' } },
          channelId: { type: 'string' },
        },
        required: ['targetAgent', 'goal'],
      },
    },
    {
      name: 'bridge_pin_blackboard',
      description: 'Pin a consensus, constraint, or verification note to a session blackboard.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          text: { type: 'string' },
          kind: { type: 'string', enum: ['consensus', 'constraint', 'verification'] },
        },
        required: ['sessionId', 'text'],
      },
    },
    {
      name: 'bridge_update_task_status',
      description: 'Update status or result summary of a Task DAG subtask in a session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          taskId: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'running', 'completed', 'failed', 'skipped'] },
          resultSummary: { type: 'string' },
        },
        required: ['sessionId', 'taskId', 'status'],
      },
    },
    {
      name: 'bridge_distill_memory',
      description: 'Distill a session digest into tagged cross-session Decision Ledger memory entries.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          category: { type: 'string', enum: ['architecture', 'pitfall', 'convention', 'decision'] },
          maxEntries: { type: 'number' },
        },
        required: ['sessionId'],
      },
    },
  ];

  const fullTools: Tool[] = [
    {
      name: 'bridge_propose_file_write',
      description: 'Propose writing text content or copying a local file via AgentBridge policy & approval queue.',
      inputSchema: {
        type: 'object',
        properties: {
          targetPath: { type: 'string' },
          content: { type: 'string' },
          sourcePath: { type: 'string' },
          mode: { type: 'string', enum: ['overwrite', 'append'] },
          reason: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['targetPath'],
      },
    },
    {
      name: 'bridge_propose_patch',
      description: 'Propose a surgical search_replace or unified_diff patch to an existing local file.',
      inputSchema: {
        type: 'object',
        properties: {
          targetPath: { type: 'string' },
          patch: { type: 'string', description: 'SEARCH/REPLACE block or unified diff' },
          mode: { type: 'string', enum: ['search_replace', 'unified_diff'] },
          reason: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['targetPath', 'patch'],
      },
    },
    {
      name: 'bridge_create_session',
      description: 'Create a new multi-agent collaboration session.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          goal: { type: 'string' },
          participants: { type: 'array', items: { type: 'string' } },
          debatePreset: { type: 'string', enum: ['balanced', 'red_blue', 'code_review', 'feasibility_audit', 'dev_pipeline'] },
          executionEngine: { type: 'string', enum: ['autonomous', 'parallel_blind', 'dynamic_router', 'mcp_inbox', 'sandbox'] },
          workspaceDir: { type: 'string' },
          maxRounds: { type: 'number' },
          autoVerifyCmd: { type: 'string' },
          autoStart: { type: 'boolean' },
        },
      },
    },
    {
      name: 'bridge_start_session',
      description: 'Start or resume an existing collaboration session.',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_abort_turn',
      description: 'Abort an active in-flight agent turn or verification run by turnId.',
      inputSchema: {
        type: 'object',
        properties: { turnId: { type: 'string' } },
        required: ['turnId'],
      },
    },
    {
      name: 'bridge_run_verify',
      description: 'Run a policy-checked verification command inside a session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          command: { type: 'string' },
          cwd: { type: 'string' },
        },
        required: ['sessionId', 'command'],
      },
    },
    {
      name: 'run_workbuddy_task',
      description: 'Run a task via local WorkBuddy CLI through AgentBridge (capped by server permission ceiling).',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          cwd: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string', enum: ['auto', 'low', 'medium', 'high', 'max'] },
          fallbackModel: { type: 'string' },
          timeoutMs: { type: 'number' },
          json: { type: 'boolean' },
          sessionId: { type: 'string' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'run_codex_task',
      description: 'Run a task via local Codex CLI/MCP through AgentBridge (capped by server sandbox ceiling).',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          cwd: { type: 'string' },
          model: { type: 'string', description: 'Default: gpt-6-luna (or hub config)' },
          effort: { type: 'string', enum: ['auto', 'low', 'medium', 'high', 'xhigh'] },
          sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
          transport: { type: 'string', enum: ['mcp', 'cli'] },
          timeoutMs: { type: 'number' },
          sessionId: { type: 'string' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'bridge_session_replay',
      description: 'Fetch structured chronological replay timeline and KPIs for a session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_provider_pareto',
      description: 'Retrieve Provider Pareto Frontier benchmarks (Pass@1, avg tokens/turn, estimated USD).',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'bridge_blast_radius_check',
      description: 'Run Pre-Commit Blast-Radius & Anti-Tampering Guard against a session worktree or explicit diff.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          changedFiles: { type: 'array', items: { type: 'string' } },
          diffText: { type: 'string' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_pitfalls_sync_all',
      description: 'Broadcast sanitized high-value Pitfall memory entries across registered workspaces.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceWorkspaceDir: { type: 'string' },
          targetWorkspaceDirs: { type: 'array', items: { type: 'string' } },
          minHitCount: { type: 'number' },
        },
      },
    },
    {
      name: 'bridge_delivery_attestation',
      description: 'Generate tamper-evident SHA-256 Delivery Attestation manifest for a session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_provision_worktree',
      description: 'Provision an isolated Git Worktree sandbox for a session (never merges or pushes).',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          baseRepoDir: { type: 'string' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_preview_delivery',
      description: 'Preview Conventional Commit message, changed files, and Draft PR body (read-only preview; never commits or pushes).',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'bridge_ingest_control_plane_event',
      description: 'Ingest a structured Control Plane trigger event subject to Loop Guard and cooldown policies.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          repoDir: { type: 'string' },
          kind: { type: 'string', enum: ['cron_verify', 'git_hook', 'webhook'] },
          eventName: { type: 'string' },
          summary: { type: 'string' },
          dedupeKey: { type: 'string' },
        },
        required: ['kind', 'summary'],
      },
    },
  ];

  if (cfg.profile === 'read_only') return readOnlyTools;
  if (cfg.profile === 'collab_only') return [...readOnlyTools, ...collabTools];
  return [...readOnlyTools, ...collabTools, ...fullTools];
}

export function createAgentBridgeMcpServer(cfg: McpCliConfig): Server {
  const allowedTools = buildToolsForProfile(cfg);
  const allowedToolNames = new Set(allowedTools.map((t) => t.name));

  const server = new Server(
    { name: `agent-bridge-mcp-${cfg.agent}`, version: '4.1.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: allowedTools }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments || {}) as Record<string, any>;

    if (!allowedToolNames.has(name)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: Tool "${name}" is not permitted under profile "${cfg.profile}".` }],
      };
    }

    try {
      const result = await executeToolCall(cfg, name, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      };
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const resources = [
      {
        uri: 'agentbridge://workspace/ledger',
        name: 'Workspace Decision Ledger',
        mimeType: 'application/json',
        description: 'Cross-session architectural decisions persisted in AgentBridge.',
      },
      {
        uri: 'agentbridge://metrics/collaboration',
        name: 'Collaboration Telemetry Metrics',
        mimeType: 'application/json',
        description: 'Structured latency, success rate, and context savings metrics.',
      },
      {
        uri: 'agentbridge://control-plane/workspaces',
        name: 'Control Plane Registered Workspaces',
        mimeType: 'application/json',
        description: 'Registered repositories and trigger rules in the AgentBridge Control Plane.',
      },
      {
        uri: 'agentbridge://deliveries/recent',
        name: 'Recent Delivery Records',
        mimeType: 'application/json',
        description: 'Recent verified commits, PR drafts, and worktree merges recorded by AgentBridge.',
      },
    ];
    try {
      const { sessions } = await hubRequest(cfg, '/api/sessions', { timeoutMs: 8000 });
      for (const s of (sessions || []).slice(0, 15)) {
        resources.push({
          uri: `agentbridge://session/${s.id}/blackboard`,
          name: `Blackboard: ${s.title}`,
          mimeType: 'application/json',
          description: `Pinned constraints, verification runs, and digest for session ${s.id}`,
        });
      }
    } catch {}
    return { resources };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const uri = req.params.uri;
    if (uri === 'agentbridge://workspace/ledger') {
      const data = await hubRequest(cfg, '/api/ledger');
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    if (uri === 'agentbridge://metrics/collaboration') {
      const data = await hubRequest(cfg, '/api/metrics/collaboration');
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    if (uri === 'agentbridge://control-plane/workspaces') {
      const data = await hubRequest(cfg, '/api/control-plane/workspaces');
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    if (uri === 'agentbridge://deliveries/recent') {
      const data = await hubRequest(cfg, '/api/deliveries?limit=30');
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    const bbMatch = uri.match(/^agentbridge:\/\/session\/([a-zA-Z0-9_-]+)\/blackboard$/);
    if (bbMatch?.[1]) {
      const data = await hubRequest(cfg, `/api/sessions/${encodeURIComponent(bbMatch[1])}/blackboard`);
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    throw new Error(`Unknown resource URI: ${uri}`);
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: Object.values(DEBATE_PRESETS).map((p) => ({
      name: `preset_${p.id}`,
      description: `${p.label}: ${p.desc}`,
      arguments: [{ name: 'topic', description: 'Collaboration topic or goal', required: true }],
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const presetKey = req.params.name.replace(/^preset_/, '') as keyof typeof DEBATE_PRESETS;
    const preset = DEBATE_PRESETS[presetKey];
    if (!preset) throw new Error(`Unknown prompt: ${req.params.name}`);
    const topic = String(req.params.arguments?.topic || '当前议题');
    const roleDesc = preset.roles[cfg.agent] || preset.desc;
    return {
      description: preset.label,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `【阵型：${preset.label}】\n议题：${topic}\n你的职责（@${cfg.agent}）：${roleDesc}`,
          },
        },
      ],
    };
  });

  return server;
}

async function executeToolCall(cfg: McpCliConfig, name: string, args: Record<string, any>): Promise<any> {
  switch (name) {
    case 'bridge_get_status': {
      const data = await hubRequest(cfg, '/api/state');
      return {
        hub: `${cfg.host}:${cfg.port}`,
        thisAgent: cfg.agent,
        profile: cfg.profile,
        config: data.config,
        activeTurns: data.activeTurns,
        sessions: (data.sessions || []).map((s: any) => ({
          id: s.id,
          title: s.title,
          status: s.status,
          round: `${s.currentRound}/${s.maxRounds}`,
          participants: s.participants,
        })),
      };
    }
    case 'bridge_list_sessions':
      return hubRequest(cfg, '/api/sessions');
    case 'bridge_read_messages': {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const qs = args.sessionId
        ? `sessionId=${encodeURIComponent(args.sessionId)}&limit=${limit}`
        : `channelId=${encodeURIComponent(args.channelId || 'general-hub')}&limit=${limit}`;
      return hubRequest(cfg, `/api/messages?${qs}`);
    }
    case 'bridge_poll_inbox': {
      const agentId = String(args.agentId || cfg.agent).toLowerCase();
      const unreadOnly = args.unreadOnly !== false;
      return hubRequest(cfg, `/api/agents/${encodeURIComponent(agentId)}/inbox?unreadOnly=${unreadOnly}`);
    }
    case 'bridge_ack_messages': {
      const agentId = String(args.agentId || cfg.agent).toLowerCase();
      return hubRequest(cfg, `/api/agents/${encodeURIComponent(agentId)}/ack`, {
        method: 'POST',
        body: { upTo: args.upTo || null },
      });
    }
    case 'bridge_send_message': {
      const payload = Array.isArray(args.files) && args.files.length > 0 ? { ...(args.payload || {}), files: args.files } : args.payload || null;
      const requestedSender = String(args.senderId || cfg.agent).toLowerCase();
      const safeSender = requestedSender === 'you' ? cfg.agent : requestedSender;
      return hubRequest(cfg, '/api/messages', {
        method: 'POST',
        body: {
          channelId: args.channelId || 'general-hub',
          sessionId: args.sessionId || null,
          senderId: safeSender,
          content: args.content,
          replyTo: args.replyTo || null,
          payload,
          sourceTransport: 'mcp',
        },
      });
    }
    case 'bridge_handoff_task': {
      const target = String(args.targetAgent || '').replace(/^@/, '').trim().toLowerCase();
      if (!target) throw new Error('targetAgent is required');
      const criteria = Array.isArray(args.acceptanceCriteria) ? args.acceptanceCriteria : [];
      const content = [
        `@${target} [结构化任务交接] ${args.goal}`,
        args.context ? `上下文：${args.context}` : '',
        criteria.length ? `验收标准：\n${criteria.map((c: string, i: number) => `${i + 1}. ${c}`).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      return hubRequest(cfg, '/api/messages', {
        method: 'POST',
        body: {
          channelId: args.channelId || 'general-hub',
          sessionId: args.sessionId || null,
          senderId: cfg.agent,
          content,
          sourceTransport: 'mcp',
          payload: {
            protocol: 'agent-bridge/handoff-v1',
            from: cfg.agent,
            to: target,
            goal: args.goal,
            acceptanceCriteria: criteria,
          },
        },
      });
    }
    case 'bridge_pin_blackboard':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/blackboard`, {
        method: 'PATCH',
        body: { action: 'add', text: args.text, kind: args.kind || 'consensus', by: cfg.agent },
      });
    case 'bridge_propose_file_write':
      return hubRequest(cfg, '/api/writes/propose', {
        method: 'POST',
        body: {
          targetPath: args.targetPath,
          content: args.content,
          sourcePath: args.sourcePath,
          mode: args.mode || 'overwrite',
          reason: args.reason || `由 @${cfg.agent} 发起的本地写入请求`,
          requestedBy: cfg.agent,
          sessionId: args.sessionId || null,
        },
      });
    case 'bridge_propose_patch':
      return hubRequest(cfg, '/api/writes/propose', {
        method: 'POST',
        body: {
          targetPath: args.targetPath,
          content: args.patch,
          mode: args.mode === 'unified_diff' ? 'unified_diff' : 'search_replace',
          reason: args.reason || `由 @${cfg.agent} 发起的局部补丁提案`,
          requestedBy: cfg.agent,
          sessionId: args.sessionId || null,
        },
      });
    case 'bridge_list_write_proposals': {
      const qs = args.status ? `?status=${encodeURIComponent(args.status)}` : '';
      return hubRequest(cfg, `/api/writes${qs}`);
    }
    case 'bridge_create_session':
      return hubRequest(cfg, '/api/sessions', { method: 'POST', body: args });
    case 'bridge_start_session':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/start`, { method: 'POST', body: {} });
    case 'bridge_abort_turn':
      return hubRequest(cfg, `/api/turns/${encodeURIComponent(args.turnId)}/abort`, { method: 'POST', body: {} });
    case 'bridge_run_verify':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/verify`, {
        method: 'POST',
        body: { command: args.command, cwd: args.cwd },
        timeoutMs: 120_000,
      });
    case 'run_workbuddy_task':
      return hubRequest(cfg, '/api/workbuddy/run', {
        method: 'POST',
        body: {
          prompt: args.prompt,
          cwd: args.cwd,
          model: args.model,
          effort: args.effort,
          fallbackModel: args.fallbackModel,
          timeoutMs: args.timeoutMs,
          json: args.json,
          sessionId: args.sessionId,
          requestedBy: cfg.agent,
        },
        timeoutMs: Math.min(Number(args.timeoutMs) || 900_000, 1_800_000) + 30_000,
      });
    case 'run_codex_task':
      return hubRequest(cfg, '/api/codex/run', {
        method: 'POST',
        body: {
          prompt: args.prompt,
          cwd: args.cwd,
          model: args.model,
          effort: args.effort,
          sandbox: args.sandbox,
          transport: args.transport,
          timeoutMs: args.timeoutMs,
          sessionId: args.sessionId,
          requestedBy: cfg.agent,
        },
        timeoutMs: Math.min(Number(args.timeoutMs) || 900_000, 1_800_000) + 30_000,
      });
    case 'bridge_session_replay':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/replay`);
    case 'bridge_provider_pareto':
      return hubRequest(cfg, '/api/benchmarks/providers');
    case 'bridge_blast_radius_check':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/blast-radius-check`, {
        method: 'POST',
        body: {
          changedFiles: args.changedFiles,
          diffText: args.diffText,
        },
      });
    case 'bridge_pitfalls_sync_all':
      return hubRequest(cfg, '/api/pitfalls/sync-all', {
        method: 'POST',
        body: {
          sourceWorkspaceDir: args.sourceWorkspaceDir,
          targetWorkspaceDirs: args.targetWorkspaceDirs,
          minHitCount: args.minHitCount,
        },
      });
    case 'bridge_delivery_attestation':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/attestation`);
    case 'bridge_get_session_budget':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/budget`);
    case 'bridge_get_worktree_diff':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/worktree/diff`);
    case 'bridge_get_repo_map': {
      const params = new URLSearchParams();
      if (args.workspaceDir) params.set('workspaceDir', String(args.workspaceDir));
      if (args.query) params.set('query', String(args.query));
      if (args.maxChars) params.set('maxChars', String(args.maxChars));
      const qs = params.toString();
      return hubRequest(cfg, `/api/workspace/repo-map${qs ? `?${qs}` : ''}`);
    }
    case 'bridge_search_memory': {
      const params = new URLSearchParams();
      if (args.query) params.set('q', String(args.query));
      if (args.workspaceDir) params.set('workspaceDir', String(args.workspaceDir));
      if (args.category) params.set('category', String(args.category));
      if (args.limit) params.set('limit', String(args.limit));
      const qs = params.toString();
      return hubRequest(cfg, `/api/ledger/search${qs ? `?${qs}` : ''}`);
    }
    case 'bridge_list_session_tasks':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/tasks`);
    case 'bridge_list_control_plane_workspaces':
      return hubRequest(cfg, '/api/control-plane/workspaces');
    case 'bridge_update_task_status':
      return hubRequest(
        cfg,
        `/api/sessions/${encodeURIComponent(args.sessionId)}/tasks/${encodeURIComponent(args.taskId)}`,
        {
          method: 'PATCH',
          body: {
            status: args.status,
            ...(args.resultSummary !== undefined ? { resultSummary: String(args.resultSummary) } : {}),
          },
        }
      );
    case 'bridge_distill_memory':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/digest-to-ledger`, {
        method: 'POST',
        body: {
          category: args.category,
          maxEntries: args.maxEntries,
        },
      });
    case 'bridge_provision_worktree':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/worktree/provision`, {
        method: 'POST',
        body: { baseRepoDir: args.baseRepoDir },
      });
    case 'bridge_preview_delivery':
      return hubRequest(cfg, `/api/sessions/${encodeURIComponent(args.sessionId)}/deliver/preview`, {
        method: 'POST',
        body: {},
      });
    case 'bridge_ingest_control_plane_event':
      return hubRequest(cfg, '/api/control-plane/events', {
        method: 'POST',
        body: {
          workspaceId: args.workspaceId,
          repoDir: args.repoDir,
          kind: args.kind,
          eventName: args.eventName,
          summary: args.summary,
          dedupeKey: args.dedupeKey,
        },
      });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function runMcpStdioServer(argv = process.argv): Promise<void> {
  const cfg = parseMcpArgs(argv);
  const server = createAgentBridgeMcpServer(cfg);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Direct CLI entrypoint check
const entryUrl = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entryUrl === fileURLToPath(import.meta.url)) {
  void runMcpStdioServer();
}

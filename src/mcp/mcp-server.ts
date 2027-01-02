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
} from '@modelcontextprotocol/sdk/types.js';
import { DEBATE_PRESETS } from '../shared/constants.js';
import type { McpProfile } from '../shared/schemas.js';
import { executeCoreToolCall, getCoreToolsForProfile } from './mcp-tools-core.js';
import {
  V42_MCP_RESOURCES,
  executeV42ToolCall,
  getV42ToolsForProfile,
  readV42Resource,
} from './mcp-tools-v42.js';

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
    if (k === '--agent' && next) { agent = next; i += 1; }
    else if (k === '--host' && next) { host = next; i += 1; }
    else if (k === '--port' && next) {
      const p = Number(next);
      if (Number.isFinite(p) && p > 0) port = p;
      i += 1;
    } else if (k === '--profile' && next && ['read_only', 'collab_only', 'full'].includes(next)) {
      profile = next as McpProfile;
      i += 1;
    } else if (k === '--token' && next) { token = next; i += 1; }
    else if (k === '--data-dir' && next) { dataDir = next; i += 1; }
  }

  if (!token) {
    const tokenPath = path.join(dataDir, '.bridge-token');
    try {
      if (fs.existsSync(tokenPath)) token = fs.readFileSync(tokenPath, 'utf8').trim();
    } catch {}
  }

  if (!['read_only', 'collab_only', 'full'].includes(profile)) profile = 'full';
  return { agent: agent.toLowerCase(), host, port, profile, token };
}

/**
 * Native http.request helper with explicit long-task timeout support
 * (avoids undici fetch's silent 300s headersTimeout abort on 15-minute agent tasks).
 */
function hubRequest(
  cfg: McpCliConfig,
  pathname: string,
  opts: { method?: string; body?: unknown; timeoutMs?: number } = {}
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const method = opts.method || 'GET';
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'));
    }
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;

    const req = http.request(
      { hostname: cfg.host, port: cfg.port, path: pathname, method, headers, timeout: opts.timeoutMs ?? 30_000 },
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
          let data: unknown;
          try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
          const errMsg = data && typeof data === 'object' && 'error' in data ? String((data as { error?: unknown }).error || '') : '';
          if ((res.statusCode ?? 500) >= 400) reject(new Error(errMsg || `HTTP ${res.statusCode}`));
          else resolve(data);
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error(`Hub request timed out after ${opts.timeoutMs ?? 30_000}ms`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export function createAgentBridgeMcpServer(cfg: McpCliConfig): Server {
  const allowedTools = [
    ...getCoreToolsForProfile(cfg.agent, cfg.profile),
    ...getV42ToolsForProfile(cfg.profile),
  ];
  const allowedToolNames = new Set(allowedTools.map((tool) => tool.name));
  const requester = (pathname: string, opts?: { method?: string; body?: unknown; timeoutMs?: number }) =>
    hubRequest(cfg, pathname, opts);

  const server = new Server(
    { name: `agent-bridge-mcp-${cfg.agent}`, version: '4.5.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: allowedTools }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments || {}) as Record<string, unknown>;

    if (!allowedToolNames.has(name)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: Tool "${name}" is not permitted under profile "${cfg.profile}".` }],
      };
    }

    try {
      const coreRes = await executeCoreToolCall(cfg, name, args, requester);
      const result = coreRes.handled
        ? coreRes.result
        : await (async () => {
            const v42Res = await executeV42ToolCall(name, args, requester);
            if (v42Res.handled) return v42Res.result;
            throw new Error(`Unknown tool: ${name}`);
          })();
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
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
      ...V42_MCP_RESOURCES,
    ];
    try {
      const { sessions } = (await requester('/api/sessions', { timeoutMs: 8000 })) as {
        sessions?: Array<{ id: string; title: string }>;
      };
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
    const staticMap: Record<string, string> = {
      'agentbridge://workspace/ledger': '/api/ledger',
      'agentbridge://metrics/collaboration': '/api/metrics/collaboration',
      'agentbridge://control-plane/workspaces': '/api/control-plane/workspaces',
      'agentbridge://deliveries/recent': '/api/deliveries?limit=30',
    };
    if (staticMap[uri]) {
      const data = await requester(staticMap[uri]!);
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    const v42Text = await readV42Resource(uri, requester);
    if (v42Text !== null) {
      return { contents: [{ uri, mimeType: 'application/json', text: v42Text }] };
    }
    const bbMatch = uri.match(/^agentbridge:\/\/session\/([a-zA-Z0-9_-]+)\/blackboard$/);
    if (bbMatch?.[1]) {
      const data = await requester(`/api/sessions/${encodeURIComponent(bbMatch[1])}/blackboard`);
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
          content: { type: 'text', text: `【阵型：${preset.label}】\n议题：${topic}\n你的职责（@${cfg.agent}）：${roleDesc}` },
        },
      ],
    };
  });

  return server;
}

export async function runMcpStdioServer(argv = process.argv): Promise<void> {
  const cfg = parseMcpArgs(argv);
  const server = createAgentBridgeMcpServer(cfg);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const entryUrl = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entryUrl === fileURLToPath(import.meta.url)) {
  void runMcpStdioServer();
}

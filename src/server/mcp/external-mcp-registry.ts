import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  ExternalMcpServer,
  ExternalMcpToolSummary,
  ExternalMcpTransport,
} from '../../shared/schemas.js';
import { isSafeExecutableName } from '../security/policy.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';

const DESTRUCTIVE_TOOL_RE =
  /(?:^|[_-])(delete|remove|rm|drop|destroy|truncate|write|edit|patch|create|insert|update|put|post|exec|run|shell|cmd|bash|powershell|push|merge|commit|approve|reset|kill|shutdown|install|uninstall)(?:$|[_-])/i;

const PROBE_TIMEOUT_MS = 12_000;
const CALL_TIMEOUT_MS = 15_000;

export interface ExternalMcpCallResult {
  ok: boolean;
  serverId: string;
  serverName: string;
  toolName: string;
  durationMs: number;
  isError: boolean;
  text: string;
  content: unknown;
}

export function isReadOnlyMcpToolName(toolName: string): boolean {
  const clean = String(toolName || '').trim();
  if (!clean) return false;
  return !DESTRUCTIVE_TOOL_RE.test(clean);
}

function validateServerSpec(spec: {
  transport: ExternalMcpTransport;
  command?: string;
  args?: string[];
  url?: string;
}): { command: string; args: string[]; url: string } {
  if (spec.transport === 'stdio') {
    const command = String(spec.command || '').trim();
    if (!command) throw new Error('stdio 外部 MCP 服务器必须提供可执行命令 (command)');
    if (/[;&|`$><\r\n]/.test(command)) {
      throw new Error(`命令包含非法 Shell 元字符: ${command}`);
    }
    const isAbsoluteExe = /^[A-Za-z]:[\\/]|^\//.test(command);
    if (!isAbsoluteExe && !isSafeExecutableName(command)) {
      throw new Error(`非法可执行文件名称: ${command}`);
    }
    const args = (spec.args || []).map((a) => String(a ?? '')).filter((a) => a.length > 0 && a.length <= 500);
    if (args.length > 32) throw new Error('args 参数数量超出上限 (32)');
    return { command, args, url: '' };
  }

  const url = String(spec.url || '').trim();
  if (!url) throw new Error('streamable_http 外部 MCP 服务器必须提供 URL');
  const check = validateOutboundUrl(url, { allowLoopback: true });
  if (!check.ok) throw new Error(check.error);
  return { command: '', args: [], url };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时 (${ms}ms)`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Lightweight External MCP Server Registry, Health/Tool Prober, and Read-Only Tool Bridge
 * built directly on the already-installed @modelcontextprotocol/sdk client.
 */
export class ExternalMcpRegistry {
  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker
  ) {}

  list(): ExternalMcpServer[] {
    return this.store.listExternalMcpServers();
  }

  get(id: string): ExternalMcpServer | null {
    return this.store.getExternalMcpServer(id);
  }

  register(input: {
    name: string;
    transport: ExternalMcpTransport;
    command?: string;
    args?: string[];
    url?: string;
    enabled?: boolean;
    readOnly?: boolean;
  }): ExternalMcpServer {
    const name = String(input.name || '').trim().slice(0, 80);
    if (!name) throw new Error('外部 MCP 名称不能为空');
    const clean = validateServerSpec(input);
    const ts = nowIso();
    const srv: ExternalMcpServer = {
      id: uid('xmcp'),
      name,
      transport: input.transport,
      command: clean.command,
      args: clean.args,
      url: clean.url,
      enabled: input.enabled !== false,
      readOnly: input.readOnly !== false,
      lastStatus: 'unknown',
      lastError: null,
      cachedTools: [],
      lastProbedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.store.upsertExternalMcpServer(srv);
    this.sse.broadcast('mcp_registry_updated', { servers: this.list() });
    return srv;
  }

  update(
    id: string,
    patch: Partial<{
      name: string;
      transport: ExternalMcpTransport;
      command: string;
      args: string[];
      url: string;
      enabled: boolean;
      readOnly: boolean;
    }>
  ): ExternalMcpServer {
    const existing = this.store.getExternalMcpServer(id);
    if (!existing) throw new Error('外部 MCP 服务器不存在');
    const nextTransport = patch.transport ?? existing.transport;
    const clean = validateServerSpec({
      transport: nextTransport,
      command: patch.command ?? existing.command,
      args: patch.args ?? existing.args,
      url: patch.url ?? existing.url,
    });
    const updated: ExternalMcpServer = {
      ...existing,
      name: patch.name !== undefined ? String(patch.name).trim().slice(0, 80) || existing.name : existing.name,
      transport: nextTransport,
      command: clean.command,
      args: clean.args,
      url: clean.url,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
      readOnly: patch.readOnly !== undefined ? Boolean(patch.readOnly) : existing.readOnly,
      updatedAt: nowIso(),
    };
    this.store.upsertExternalMcpServer(updated);
    this.sse.broadcast('mcp_registry_updated', { servers: this.list() });
    return updated;
  }

  delete(id: string): boolean {
    const ok = this.store.deleteExternalMcpServer(id);
    if (ok) this.sse.broadcast('mcp_registry_updated', { servers: this.list() });
    return ok;
  }

  private async withClient<T>(srv: ExternalMcpServer, timeoutMs: number, fn: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ name: 'agentbridge-external-mcp-bridge', version: '4.1.0' }, { capabilities: {} });
    const transport =
      srv.transport === 'stdio'
        ? new StdioClientTransport({ command: srv.command, args: srv.args })
        : new StreamableHTTPClientTransport(new URL(srv.url));

    try {
      await withTimeout(client.connect(transport), timeoutMs, `连接外部 MCP (${srv.name})`);
      return await withTimeout(fn(client), timeoutMs, `执行外部 MCP (${srv.name})`);
    } finally {
      try {
        await client.close();
      } catch {}
    }
  }

  async probe(id: string): Promise<ExternalMcpServer> {
    const srv = this.store.getExternalMcpServer(id);
    if (!srv) throw new Error('外部 MCP 服务器不存在');

    const ts = nowIso();
    try {
      const tools = await this.withClient(srv, PROBE_TIMEOUT_MS, async (client) => {
        const res = await client.listTools();
        return (res.tools || []).map<ExternalMcpToolSummary>((t) => ({
          name: String(t.name),
          description: String(t.description || ''),
          inputSchema:
            t.inputSchema && typeof t.inputSchema === 'object'
              ? (t.inputSchema as Record<string, unknown>)
              : undefined,
        }));
      });

      const updated: ExternalMcpServer = {
        ...srv,
        lastStatus: 'online',
        lastError: null,
        cachedTools: tools,
        lastProbedAt: ts,
        updatedAt: ts,
      };
      this.store.upsertExternalMcpServer(updated);
      this.sse.broadcast('mcp_registry_updated', { servers: this.list() });
      const tr = this.store.addTrace({
        level: 'info',
        sessionId: null,
        messageId: null,
        senderId: 'external-mcp',
        targetId: updated.id,
        summary: `外部 MCP「${updated.name}」探活成功，发现 ${tools.length} 个工具`,
      });
      this.sse.broadcast('trace', tr);
      return updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const updated: ExternalMcpServer = {
        ...srv,
        lastStatus: 'error',
        lastError: msg.slice(0, 300),
        lastProbedAt: ts,
        updatedAt: ts,
      };
      this.store.upsertExternalMcpServer(updated);
      this.sse.broadcast('mcp_registry_updated', { servers: this.list() });
      return updated;
    }
  }

  async callTool(
    id: string,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<ExternalMcpCallResult> {
    const srv = this.store.getExternalMcpServer(id);
    if (!srv) throw new Error('外部 MCP 服务器不存在');
    if (!srv.enabled) throw new Error(`外部 MCP「${srv.name}」未启用`);

    const cleanTool = String(toolName || '').trim();
    if (!cleanTool) throw new Error('toolName 不能为空');
    if (srv.readOnly && !isReadOnlyMcpToolName(cleanTool)) {
      throw new Error(
        `安全护栏拦截：外部 MCP「${srv.name}」处于只读模式 (readOnly=true)，禁止调用高风险工具 "${cleanTool}"`
      );
    }

    const started = Date.now();
    const res = await this.withClient(srv, CALL_TIMEOUT_MS, (client) =>
      client.callTool({ name: cleanTool, arguments: args })
    );
    const durationMs = Date.now() - started;
    const isError = Boolean(res.isError);
    const contentArr = Array.isArray(res.content) ? res.content : [];
    const text = contentArr
      .map((item: unknown) => {
        const block = item as { type?: unknown; text?: unknown } | null;
        return block?.type === 'text' ? String(block.text || '') : JSON.stringify(item);
      })
      .join('\n')
      .slice(0, 12_000);

    const tr = this.store.addTrace({
      level: isError ? 'warn' : 'info',
      sessionId: null,
      messageId: null,
      senderId: 'external-mcp',
      targetId: `${srv.name}:${cleanTool}`,
      summary: `外部 MCP 调用 ${srv.name}/${cleanTool} ${isError ? '返回错误' : '完成'} (${durationMs}ms)`,
    });
    this.sse.broadcast('trace', tr);

    return {
      ok: !isError,
      serverId: srv.id,
      serverName: srv.name,
      toolName: cleanTool,
      durationMs,
      isError,
      text,
      content: res.content,
    };
  }

  /**
   * Lists safe read-only tools across all enabled external MCP servers for model tool-bridging.
   */
  listAvailableReadOnlyTools(): Array<{
    serverId: string;
    serverName: string;
    tool: ExternalMcpToolSummary;
  }> {
    const out: Array<{ serverId: string; serverName: string; tool: ExternalMcpToolSummary }> = [];
    for (const srv of this.list()) {
      if (!srv.enabled) continue;
      for (const tool of srv.cachedTools) {
        if (!isReadOnlyMcpToolName(tool.name)) continue;
        out.push({ serverId: srv.id, serverName: srv.name, tool });
        if (out.length >= 24) return out;
      }
    }
    return out;
  }
}

import type { HubConfig } from '../../shared/schemas.js';
import type { ExternalMcpRegistry } from '../mcp/external-mcp-registry.js';
import type { WriteService } from '../policy/write-service.js';
import { isLoopbackUrl, scanAndRedactText, type DlpPolicy } from '../security/dlp-redactor.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import type { AgentBridgeStore } from '../storage/db.js';
import type { ModelProtocol } from '../storage/db-model-pool.js';
import type { SecurityAuditRepo } from '../storage/db-security-audit.js';
import {
  BUILTIN_WORKSPACE_TOOLS,
  executeBuiltinWorkspaceTool,
  type UnifiedToolDef,
} from './builtin-workspace-tools.js';
import {
  probeProtocolEndpoint,
  runAnthropicProtocol,
  runGeminiNativeProtocol,
  runOpenAiCompatProtocol,
  type ResolvedHttpEndpoint,
} from './protocol-adapters.js';
import type {
  AgentProvider,
  ModelInfo,
  ProviderCapabilities,
  ProviderHealth,
  ProviderTurnContext,
  ProviderTurnResult,
} from './types.js';

export interface OpenAiCompatEndpointOverride {
  id: string;
  displayName: string;
  protocol?: ModelProtocol;
  baseUrl: string;
  apiKeyEnv: string;
  model: string;
  timeoutMs: number;
  supportsVision: boolean;
  supportsTools: boolean;
  enableBuiltinTools?: boolean;
}

export interface HttpProviderRuntimeDeps {
  store?: AgentBridgeStore;
  writes?: WriteService;
  spawnSubtask?: (
    parentId: string,
    input: { title: string; goal?: string; participants?: string[]; isolateWorktree?: boolean }
  ) => Promise<{ id: string; title: string; depth: number; status: string }>;
  onToolSpan?: (span: {
    sessionId: string | null;
    providerId: string;
    toolName: string;
    ok: boolean;
    durationMs: number;
    startMs: number;
    endMs: number;
    detail?: string;
  }) => void;
}

export class OpenAiCompatProvider implements AgentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;

  constructor(
    private readonly externalMcp?: ExternalMcpRegistry,
    private readonly override?: OpenAiCompatEndpointOverride,
    private readonly securityRepo?: SecurityAuditRepo,
    private readonly runtime?: HttpProviderRuntimeDeps
  ) {
    this.id = override?.id ?? 'openai-compat';
    this.displayName = override?.displayName ?? 'OpenAI-Compatible / Local LLM';
    this.capabilities = {
      statefulResume: false,
      streaming: true,
      sandboxModes: false,
      efforts: false,
      localFiles: Boolean(override?.enableBuiltinTools !== false && override?.supportsTools !== false),
      imageGen: false,
      vision: Boolean(override?.supportsVision),
    };
  }

  private resolveEndpoint(config: HubConfig): ResolvedHttpEndpoint {
    if (this.override) {
      return {
        id: this.id,
        protocol: this.override.protocol ?? 'openai_compat',
        baseUrl: this.override.baseUrl.replace(/\/+$/, ''),
        apiKeyEnv: this.override.apiKeyEnv,
        defaultModel: this.override.model,
        timeoutMs: this.override.timeoutMs,
        supportsVision: this.override.supportsVision,
        supportsTools: this.override.supportsTools,
        enableBuiltinTools: this.override.enableBuiltinTools !== false,
      };
    }
    return {
      id: this.id,
      protocol: 'openai_compat',
      baseUrl: config.openaiCompat.baseUrl.replace(/\/+$/, ''),
      apiKeyEnv: config.openaiCompat.apiKeyEnv || 'OPENAI_COMPAT_API_KEY',
      defaultModel: config.openaiCompat.model,
      timeoutMs: config.openaiCompat.timeoutMs,
      supportsVision: false,
      supportsTools: true,
      enableBuiltinTools: false,
    };
  }

  async checkHealth(config: HubConfig, signal?: AbortSignal): Promise<ProviderHealth> {
    const ep = this.resolveEndpoint(config);
    const check = validateOutboundUrl(ep.baseUrl, { allowLoopback: true });
    if (!check.ok) {
      return {
        providerId: this.id,
        installed: false,
        online: false,
        version: null,
        error: check.error,
      };
    }
    const { health } = await probeProtocolEndpoint(ep, config, signal);
    return health;
  }

  async listModels(config: HubConfig): Promise<ModelInfo[]> {
    const ep = this.resolveEndpoint(config);
    const fallback: ModelInfo[] = [{ id: ep.defaultModel, label: ep.defaultModel, source: 'config' }];
    const check = validateOutboundUrl(ep.baseUrl, { allowLoopback: true });
    if (!check.ok) return fallback;
    const { models } = await probeProtocolEndpoint(ep, config);
    return models.length > 0 ? models : fallback;
  }

  async runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult> {
    const started = Date.now();
    const ep = this.resolveEndpoint(ctx.config);
    const model = (ctx.model !== undefined ? ctx.model : ep.defaultModel).trim();
    const check = validateOutboundUrl(ep.baseUrl, { allowLoopback: true });
    if (!check.ok) {
      return {
        ok: false,
        providerId: this.id,
        transport: `${ep.protocol}-http`,
        text: '',
        stderr: check.error,
        exitCode: 1,
        durationMs: 0,
        cwd: ctx.cwd,
        model,
        error: check.error,
      };
    }

    // M18: Outbound LLM DLP scan & redaction/block guard (shared across all 3 protocols)
    let effectivePrompt = ctx.prompt;
    if (this.securityRepo) {
      const dlpPolicy: DlpPolicy = this.securityRepo.getDlpPolicy();
      const scan = scanAndRedactText(ctx.prompt, dlpPolicy, { isLoopbackTarget: isLoopbackUrl(ep.baseUrl) });
      if (scan.totalMatches > 0) {
        this.securityRepo.recordDlpEvent({
          source: 'llm_outbound',
          action: scan.blocked ? 'blocked' : scan.redacted ? 'redacted' : 'audited',
          target: this.id,
          categories: scan.hits.map((h) => h.category),
          matchCount: scan.totalMatches,
        });
        if (scan.blocked) {
          const cats = scan.hits.map((h) => h.category).join(', ');
          return {
            ok: false,
            providerId: this.id,
            transport: 'dlp-guard',
            text: '',
            stderr: `DLP 策略拦截出站敏感内容 (${cats})`,
            exitCode: 1,
            durationMs: Date.now() - started,
            cwd: ctx.cwd,
            model,
            error: `策略拦截: DLP 检测到敏感密钥/凭据 (${cats})，已阻断发往 ${this.id}`,
          };
        }
        effectivePrompt = scan.text;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), ctx.timeoutMs ?? ep.timeoutMs);
    const onExt = () => controller.abort(new Error('aborted'));
    ctx.signal?.addEventListener('abort', onExt, { once: true });

    // Assemble combined toolset: Built-in Workspace Tools (5 read-only + 1 WriteService-guarded propose_patch) + External MCP read-only tools
    const unifiedTools: UnifiedToolDef[] = [];
    const builtinNames = new Set<string>();
    const mcpMap = new Map<string, { serverId: string; toolName: string }>();

    if (ep.supportsTools && ep.enableBuiltinTools) {
      for (const bt of BUILTIN_WORKSPACE_TOOLS) {
        if (bt.name === 'ws_propose_patch' && !this.runtime?.writes) continue;
        unifiedTools.push(bt);
        builtinNames.add(bt.name);
      }
    }
    if (ep.supportsTools && this.externalMcp) {
      const mcpTools = this.externalMcp.listAvailableReadOnlyTools() || [];
      mcpTools.forEach((entry, idx) => {
        const fnName = `mcp_${idx}_${entry.tool.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
        mcpMap.set(fnName, { serverId: entry.serverId, toolName: entry.tool.name });
        unifiedTools.push({
          name: fnName,
          description: `[${entry.serverName}] ${entry.tool.description || entry.tool.name}`,
          parameters: (entry.tool.inputSchema || { type: 'object', properties: {} }) as Record<string, unknown>,
        });
      });
    }

    const executeTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const t0 = Date.now();
      let ok = true;
      let out = '';
      try {
        if (builtinNames.has(name)) {
          ctx.onStream?.({ type: 'status', text: `执行内置工作区工具 ${name}...`, stream: 'status' });
          out = await executeBuiltinWorkspaceTool(name, args, {
            cwd: ctx.cwd,
            config: ctx.config,
            sessionId: ctx.sessionMeta?.sessionId ?? null,
            store: this.runtime?.store,
            writes: this.runtime?.writes,
            security: this.securityRepo,
            requestedBy: this.id,
            spawnSubtask: this.runtime?.spawnSubtask,
          });
        } else if (mcpMap.has(name) && this.externalMcp) {
          const mapped = mcpMap.get(name)!;
          ctx.onStream?.({ type: 'status', text: `调用外部 MCP 工具 ${mapped.toolName}...`, stream: 'status' });
          const res = await this.externalMcp.callTool(mapped.serverId, mapped.toolName, args);
          out = res.text || JSON.stringify(res.content);
        } else {
          ok = false;
          out = `Tool not found: ${name}`;
        }
      } catch (err) {
        ok = false;
        out = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
      const t1 = Date.now();
      this.runtime?.onToolSpan?.({
        sessionId: ctx.sessionMeta?.sessionId ?? null,
        providerId: this.id,
        toolName: name,
        ok,
        durationMs: Math.max(1, t1 - t0),
        startMs: t0,
        endMs: t1,
        detail: out.slice(0, 160),
      });
      return out;
    };

    try {
      const execParams = {
        ep,
        model,
        prompt: effectivePrompt,
        ctx,
        signal: controller.signal,
        tools: unifiedTools,
        executeTool,
      };
      const out =
        ep.protocol === 'anthropic'
          ? await runAnthropicProtocol(execParams)
          : ep.protocol === 'gemini_native'
            ? await runGeminiNativeProtocol(execParams)
            : await runOpenAiCompatProtocol(execParams);

      return {
        ok: Boolean(out.text),
        providerId: this.id,
        transport: out.transport,
        text: out.text,
        stderr: '',
        exitCode: out.text ? 0 : 1,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        inputTokens: out.inputTokens,
        outputTokens: out.outputTokens,
        error: out.text ? null : `${ep.protocol} 模型返回空内容`,
      };
    } catch (err) {
      const aborted = Boolean(ctx.signal?.aborted);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        providerId: this.id,
        transport: `${ep.protocol}-sse`,
        text: '',
        stderr: msg,
        exitCode: aborted ? 130 : 1,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        aborted,
        timedOut: /timeout/i.test(msg),
        error: aborted ? `${ep.protocol} 任务已被用户中止` : msg,
      };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onExt);
    }
  }
}

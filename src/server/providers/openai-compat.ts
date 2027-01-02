import type { HubConfig } from '../../shared/schemas.js';
import type { ExternalMcpRegistry } from '../mcp/external-mcp-registry.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import type { AgentProvider, ModelInfo, ProviderHealth, ProviderTurnContext, ProviderTurnResult } from './types.js';

export class OpenAiCompatProvider implements AgentProvider {
  readonly id = 'openai-compat';
  readonly displayName = 'OpenAI-Compatible / Local LLM';
  readonly capabilities = {
    statefulResume: false,
    streaming: true,
    sandboxModes: false,
    efforts: false,
    localFiles: false,
    imageGen: false,
  };

  constructor(private readonly externalMcp?: ExternalMcpRegistry) {}

  private resolveHeaders(config: HubConfig): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    const envName = config.openaiCompat.apiKeyEnv || 'OPENAI_COMPAT_API_KEY';
    const key = process.env[envName];
    if (key) h.Authorization = `Bearer ${key}`;
    return h;
  }

  async checkHealth(config: HubConfig, signal?: AbortSignal): Promise<ProviderHealth> {
    const base = config.openaiCompat.baseUrl.replace(/\/+$/, '');
    const check = validateOutboundUrl(base, { allowLoopback: true });
    if (!check.ok) {
      return {
        providerId: this.id,
        installed: false,
        online: false,
        version: null,
        error: check.error,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const onExt = () => controller.abort();
    signal?.addEventListener('abort', onExt, { once: true });
    try {
      const resp = await fetch(`${base}/models`, {
        headers: this.resolveHeaders(config),
        signal: controller.signal,
      });
      if (!resp.ok) {
        return {
          providerId: this.id,
          installed: true,
          online: false,
          version: null,
          error: `HTTP ${resp.status}`,
        };
      }
      const data = (await resp.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
      return {
        providerId: this.id,
        installed: true,
        online: true,
        version: `${data.data?.length ?? 0} models`,
        transport: 'http-sse',
        error: null,
      };
    } catch (err) {
      return {
        providerId: this.id,
        installed: true,
        online: false,
        version: null,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExt);
    }
  }

  async listModels(config: HubConfig): Promise<ModelInfo[]> {
    const base = config.openaiCompat.baseUrl.replace(/\/+$/, '');
    const check = validateOutboundUrl(base, { allowLoopback: true });
    if (!check.ok) return [{ id: config.openaiCompat.model, label: config.openaiCompat.model, source: 'config' }];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const resp = await fetch(`${base}/models`, {
        headers: this.resolveHeaders(config),
        signal: controller.signal,
      });
      if (!resp.ok) return [{ id: config.openaiCompat.model, label: config.openaiCompat.model, source: 'config' }];
      const data = (await resp.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
      const list = (data.data || [])
        .map((m) => String(m?.id || '').trim())
        .filter(Boolean)
        .map((id) => ({ id, label: id, source: 'remote' as const }));
      return list.length > 0 ? list : [{ id: config.openaiCompat.model, label: config.openaiCompat.model, source: 'config' }];
    } catch {
      return [{ id: config.openaiCompat.model, label: config.openaiCompat.model, source: 'config' }];
    } finally {
      clearTimeout(timer);
    }
  }

  async runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult> {
    const started = Date.now();
    const base = ctx.config.openaiCompat.baseUrl.replace(/\/+$/, '');
    const model = (ctx.model !== undefined ? ctx.model : ctx.config.openaiCompat.model).trim();
    const check = validateOutboundUrl(base, { allowLoopback: true });
    if (!check.ok) {
      return {
        ok: false,
        providerId: this.id,
        transport: 'http-sse',
        text: '',
        stderr: check.error,
        exitCode: 1,
        durationMs: 0,
        cwd: ctx.cwd,
        model,
        error: check.error,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), ctx.timeoutMs ?? ctx.config.openaiCompat.timeoutMs);
    const onExt = () => controller.abort(new Error('aborted'));
    ctx.signal?.addEventListener('abort', onExt, { once: true });

    try {
      // M9: Optional read-only External MCP tool-calling bridge (max 2 hops; gracefully falls back to streaming)
      const mcpTools = this.externalMcp?.listAvailableReadOnlyTools() || [];
      if (mcpTools.length > 0 && this.externalMcp) {
        const fnMap = new Map<string, { serverId: string; toolName: string }>();
        const openAiTools = mcpTools.map((entry, idx) => {
          const fnName = `mcp_${idx}_${entry.tool.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
          fnMap.set(fnName, { serverId: entry.serverId, toolName: entry.tool.name });
          return {
            type: 'function',
            function: {
              name: fnName,
              description: `[${entry.serverName}] ${entry.tool.description || entry.tool.name}`,
              parameters: entry.tool.inputSchema || { type: 'object', properties: {} },
            },
          };
        });

        const messages: Array<Record<string, unknown>> = [{ role: 'user', content: ctx.prompt }];
        let totalIn = 0;
        let totalOut = 0;
        let handledByToolLoop = false;
        let finalContent = '';

        for (let hop = 0; hop < 3; hop += 1) {
          const tResp = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: this.resolveHeaders(ctx.config),
            signal: controller.signal,
            body: JSON.stringify({
              model,
              stream: false,
              messages,
              ...(hop < 2 ? { tools: openAiTools, tool_choice: 'auto' } : {}),
            }),
          });
          if (!tResp.ok) break; // fall back to standard streaming path if local model rejects tools
          const data = (await tResp.json().catch(() => null)) as any;
          const choiceMsg = data?.choices?.[0]?.message;
          if (!choiceMsg) break;
          if (data?.usage) {
            totalIn += Number(data.usage.prompt_tokens || 0);
            totalOut += Number(data.usage.completion_tokens || 0);
          }

          const toolCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];
          if (toolCalls.length === 0 || hop >= 2) {
            finalContent = String(choiceMsg.content || '').trim();
            handledByToolLoop = Boolean(finalContent);
            break;
          }

          messages.push(choiceMsg);
          for (const tc of toolCalls.slice(0, 4)) {
            const mapped = fnMap.get(String(tc?.function?.name || ''));
            let toolOutput = 'Tool not found';
            if (mapped) {
              try {
                const parsedArgs =
                  typeof tc.function.arguments === 'string' && tc.function.arguments.trim()
                    ? (JSON.parse(tc.function.arguments) as Record<string, unknown>)
                    : {};
                ctx.onStream?.({ type: 'status', text: `调用外部 MCP 工具 ${mapped.toolName}...`, stream: 'status' });
                const callRes = await this.externalMcp.callTool(mapped.serverId, mapped.toolName, parsedArgs);
                toolOutput = callRes.text || JSON.stringify(callRes.content);
              } catch (toolErr) {
                toolOutput = `Error: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`;
              }
            }
            messages.push({
              role: 'tool',
              tool_call_id: String(tc.id || `call_${hop}`),
              content: toolOutput.slice(0, 6000),
            });
          }
        }

        if (handledByToolLoop) {
          ctx.onStream?.({ type: 'delta', text: finalContent, stream: 'delta' });
          return {
            ok: true,
            providerId: this.id,
            transport: 'http-mcp-tools',
            text: finalContent,
            stderr: '',
            exitCode: 0,
            durationMs: Date.now() - started,
            cwd: ctx.cwd,
            model,
            inputTokens: totalIn || null,
            outputTokens: totalOut || null,
            error: null,
          };
        }
      }

      const resp = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: this.resolveHeaders(ctx.config),
        signal: controller.signal,
        body: JSON.stringify({
          model,
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: 'user', content: ctx.prompt }],
        }),
      });
      if (!resp.ok || !resp.body) {
        const errBody = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let fullText = '';
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const ev = JSON.parse(payload) as any;
            const delta = ev.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta) {
              fullText += delta;
              ctx.onStream?.({ type: 'delta', text: delta, stream: 'delta' });
            }
            if (ev.usage) {
              inputTokens = Number(ev.usage.prompt_tokens || 0) || null;
              outputTokens = Number(ev.usage.completion_tokens || 0) || null;
            }
          } catch {}
        }
      }

      const finalText = fullText.trim();
      return {
        ok: Boolean(finalText),
        providerId: this.id,
        transport: 'http-sse',
        text: finalText,
        stderr: '',
        exitCode: finalText ? 0 : 1,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        inputTokens,
        outputTokens,
        error: finalText ? null : 'OpenAI-Compatible 模型返回空内容',
      };
    } catch (err) {
      const aborted = Boolean(ctx.signal?.aborted);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        providerId: this.id,
        transport: 'http-sse',
        text: '',
        stderr: msg,
        exitCode: aborted ? 130 : 1,
        durationMs: Date.now() - started,
        cwd: ctx.cwd,
        model,
        aborted,
        timedOut: /timeout/i.test(msg),
        error: aborted ? 'OpenAI-Compatible 任务已被用户中止' : msg,
      };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onExt);
    }
  }
}

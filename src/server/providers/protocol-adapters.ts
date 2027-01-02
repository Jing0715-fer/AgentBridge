import type { HubConfig } from '../../shared/schemas.js';
import type { ModelProtocol } from '../storage/db-model-pool.js';
import type { UnifiedToolDef } from './builtin-workspace-tools.js';
import type { ModelInfo, ProviderHealth, ProviderTurnContext } from './types.js';

export interface ResolvedHttpEndpoint {
  id: string;
  protocol: ModelProtocol;
  baseUrl: string;
  apiKeyEnv: string;
  defaultModel: string;
  timeoutMs: number;
  supportsVision: boolean;
  supportsTools: boolean;
  enableBuiltinTools: boolean;
}

export interface ProtocolRunResult {
  text: string;
  transport: string;
  inputTokens: number | null;
  outputTokens: number | null;
  toolCallsCount: number;
}

export interface ProtocolExecParams {
  ep: ResolvedHttpEndpoint;
  model: string;
  prompt: string;
  ctx: ProviderTurnContext;
  signal: AbortSignal;
  tools: UnifiedToolDef[];
  executeTool: (name: string, args: Record<string, unknown>) => Promise<string>;
}

function getApiKey(ep: ResolvedHttpEndpoint): string {
  return ep.apiKeyEnv ? (process.env[ep.apiKeyEnv] || '').trim() : '';
}

function parseDataUrl(dataUrl: string): { mimeType: string; base64: string } | null {
  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
  if (!m?.[1] || !m?.[2]) return null;
  return { mimeType: m[1], base64: m[2] };
}

function extractVisionImages(ctx: ProviderTurnContext, supportsVision: boolean) {
  if (!supportsVision) return [];
  return (ctx.attachments || []).filter((a) => a.dataUrl && a.mimeType.startsWith('image/'));
}

async function readSseData(body: ReadableStream<Uint8Array>, onPayload: (payload: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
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
      if (payload && payload !== '[DONE]') onPayload(payload);
    }
  }
}

export async function probeProtocolEndpoint(
  ep: ResolvedHttpEndpoint,
  _config: HubConfig,
  signal?: AbortSignal
): Promise<{ health: ProviderHealth; models: ModelInfo[] }> {
  const fallbackModels: ModelInfo[] = [{ id: ep.defaultModel, label: ep.defaultModel, source: 'config' }];
  const apiKey = getApiKey(ep);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  const onExt = () => controller.abort();
  signal?.addEventListener('abort', onExt, { once: true });

  try {
    const url = `${ep.baseUrl}/models`;
    const headers: Record<string, string> = {};
    if (ep.protocol === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01';
      if (apiKey) headers['x-api-key'] = apiKey;
    } else if (ep.protocol === 'gemini_native') {
      if (apiKey) headers['x-goog-api-key'] = apiKey;
    } else if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const resp = await fetch(url, { headers, signal: controller.signal });
    if (!resp.ok) {
      return {
        health: { providerId: ep.id, installed: true, online: false, version: null, transport: `${ep.protocol}-http`, error: `HTTP ${resp.status}` },
        models: fallbackModels,
      };
    }

    const data = (await resp.json().catch(() => ({}))) as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown; id?: unknown }> };
    const rawList: string[] = Array.isArray(data?.data)
      ? data.data.map((m) => String(m?.id || '').trim()).filter(Boolean)
      : Array.isArray(data?.models)
        ? data.models.map((m) => String(m?.name || m?.id || '').replace(/^models\//, '').trim()).filter(Boolean)
        : [];
    const models: ModelInfo[] =
      rawList.length > 0 ? rawList.slice(0, 60).map((id) => ({ id, label: id, source: 'remote' as const })) : fallbackModels;

    return {
      health: { providerId: ep.id, installed: true, online: true, version: `${ep.protocol} (${models.length} models)`, transport: `${ep.protocol}-sse`, error: null },
      models,
    };
  } catch (err) {
    return {
      health: { providerId: ep.id, installed: true, online: false, version: null, error: err instanceof Error ? err.message : String(err) },
      models: fallbackModels,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExt);
  }
}

export async function runOpenAiCompatProtocol(p: ProtocolExecParams): Promise<ProtocolRunResult> {
  const apiKey = getApiKey(p.ep);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const imgs = extractVisionImages(p.ctx, p.ep.supportsVision);
  const userContent =
    imgs.length > 0
      ? [{ type: 'text', text: p.prompt }, ...imgs.map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl! } }))]
      : p.prompt;

  if (p.tools.length > 0) {
    const openAiTools = p.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    const messages: Array<Record<string, unknown>> = [{ role: 'user', content: userContent }];
    let totalIn = 0;
    let totalOut = 0;
    let toolCallsCount = 0;

    for (let hop = 0; hop < 5; hop += 1) {
      const resp = await fetch(`${p.ep.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: p.signal,
        body: JSON.stringify({
          model: p.model,
          stream: false,
          messages,
          ...(hop < 4 ? { tools: openAiTools, tool_choice: 'auto' } : {}),
        }),
      });
      if (!resp.ok) {
        if (hop === 0) break; // fallback to streaming if endpoint doesn't support tools
        const errText = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 260)}`);
      }
      const data = (await resp.json().catch(() => null)) as {
        choices?: Array<{ message?: { content?: unknown; tool_calls?: Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }> } & Record<string, unknown> }>;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      } | null;
      const choiceMsg = data?.choices?.[0]?.message;
      if (!choiceMsg) break;
      if (data?.usage) {
        totalIn += Number(data.usage.prompt_tokens || 0);
        totalOut += Number(data.usage.completion_tokens || 0);
      }
      const calls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];
      if (calls.length === 0 || hop >= 4) {
        const finalText = String(choiceMsg.content || '').trim();
        if (finalText) {
          p.ctx.onStream?.({ type: 'delta', text: finalText, stream: 'delta' });
          return {
            text: finalText,
            transport: toolCallsCount > 0 ? 'openai-tools' : 'http-json',
            inputTokens: totalIn || null,
            outputTokens: totalOut || null,
            toolCallsCount,
          };
        }
        break;
      }
      messages.push(choiceMsg);
      for (const tc of calls.slice(0, 4)) {
        toolCallsCount += 1;
        const name = String(tc?.function?.name || '');
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs =
            typeof tc.function?.arguments === 'string' && tc.function.arguments.trim()
              ? (JSON.parse(tc.function.arguments) as Record<string, unknown>)
              : {};
        } catch {}
        const output = await p.executeTool(name, parsedArgs);
        messages.push({ role: 'tool', tool_call_id: String(tc.id || `call_${hop}`), content: output.slice(0, 6000) });
      }
    }
  }

  const resp = await fetch(`${p.ep.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    signal: p.signal,
    body: JSON.stringify({
      model: p.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: userContent }],
    }),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`HTTP ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 300)}`);
  }

  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const data = (await resp.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    } | null;
    const text = String(data?.choices?.[0]?.message?.content || '').trim();
    if (text) p.ctx.onStream?.({ type: 'delta', text, stream: 'delta' });
    return {
      text,
      transport: 'http-json',
      inputTokens: data?.usage ? Number(data.usage.prompt_tokens || 0) || null : null,
      outputTokens: data?.usage ? Number(data.usage.completion_tokens || 0) || null : null,
      toolCallsCount: 0,
    };
  }

  let fullText = '';
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  await readSseData(resp.body, (payload) => {
    try {
      const ev = JSON.parse(payload) as {
        choices?: Array<{ delta?: { content?: unknown } }>;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      };
      const delta = ev.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta) {
        fullText += delta;
        p.ctx.onStream?.({ type: 'delta', text: delta, stream: 'delta' });
      }
      if (ev.usage) {
        inputTokens = Number(ev.usage.prompt_tokens || 0) || null;
        outputTokens = Number(ev.usage.completion_tokens || 0) || null;
      }
    } catch {}
  });
  return { text: fullText.trim(), transport: 'http-sse', inputTokens, outputTokens, toolCallsCount: 0 };
}

export async function runAnthropicProtocol(p: ProtocolExecParams): Promise<ProtocolRunResult> {
  const apiKey = getApiKey(p.ep);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (apiKey) headers['x-api-key'] = apiKey;

  const imgs = extractVisionImages(p.ctx, p.ep.supportsVision);
  const userBlocks: Array<Record<string, unknown>> = [];
  for (const a of imgs) {
    const parsed = parseDataUrl(a.dataUrl || '');
    if (parsed) {
      userBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: parsed.mimeType, data: parsed.base64 },
      });
    }
  }
  userBlocks.push({ type: 'text', text: p.prompt });

  const anthropicTools = p.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));

  const messages: Array<Record<string, unknown>> = [{ role: 'user', content: userBlocks }];
  let totalIn = 0;
  let totalOut = 0;
  let toolCallsCount = 0;

  for (let hop = 0; hop < 5; hop += 1) {
    const wantStream = anthropicTools.length === 0;
    const resp = await fetch(`${p.ep.baseUrl}/messages`, {
      method: 'POST',
      headers,
      signal: p.signal,
      body: JSON.stringify({
        model: p.model,
        max_tokens: 4096,
        stream: wantStream,
        messages,
        ...(anthropicTools.length > 0 && hop < 4 ? { tools: anthropicTools } : {}),
      }),
    });
    if (!resp.ok) {
      throw new Error(`Anthropic HTTP ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 260)}`);
    }

    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (wantStream && ct.includes('text/event-stream') && resp.body) {
      let fullText = '';
      await readSseData(resp.body, (payload) => {
        try {
          const ev = JSON.parse(payload) as {
            type?: string;
            delta?: { type?: string; text?: string };
            message?: { usage?: { input_tokens?: unknown } };
            usage?: { output_tokens?: unknown };
          };
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
            fullText += ev.delta.text;
            p.ctx.onStream?.({ type: 'delta', text: ev.delta.text, stream: 'delta' });
          }
          if (ev.message?.usage?.input_tokens) totalIn = Number(ev.message.usage.input_tokens);
          if (ev.usage?.output_tokens) totalOut = Number(ev.usage.output_tokens);
        } catch {}
      });
      return { text: fullText.trim(), transport: 'anthropic-sse', inputTokens: totalIn || null, outputTokens: totalOut || null, toolCallsCount };
    }

    const data = (await resp.json().catch(() => null)) as {
      usage?: { input_tokens?: unknown; output_tokens?: unknown };
      content?: Array<Record<string, unknown>>;
    } | null;
    if (data?.usage) {
      totalIn += Number(data.usage.input_tokens || 0);
      totalOut += Number(data.usage.output_tokens || 0);
    }
    const blocks: Array<Record<string, unknown>> = Array.isArray(data?.content) ? data.content : [];
    const toolUses = blocks.filter((b) => b.type === 'tool_use');
    const textOut = blocks.filter((b) => b.type === 'text').map((b) => String(b.text || '')).join('\n').trim();

    if (toolUses.length === 0 || hop >= 4) {
      if (textOut) p.ctx.onStream?.({ type: 'delta', text: textOut, stream: 'delta' });
      return {
        text: textOut,
        transport: toolCallsCount > 0 ? 'anthropic-tools' : 'anthropic-json',
        inputTokens: totalIn || null,
        outputTokens: totalOut || null,
        toolCallsCount,
      };
    }

    messages.push({ role: 'assistant', content: blocks });
    const toolResults: Array<Record<string, unknown>> = [];
    for (const tu of toolUses.slice(0, 4)) {
      toolCallsCount += 1;
      const out = await p.executeTool(String(tu.name || ''), (tu.input || {}) as Record<string, unknown>);
      toolResults.push({ type: 'tool_result', tool_use_id: String(tu.id || `tu_${hop}`), content: out.slice(0, 6000) });
    }
    messages.push({ role: 'user', content: toolResults });
  }

  return { text: '', transport: 'anthropic-json', inputTokens: totalIn || null, outputTokens: totalOut || null, toolCallsCount };
}

export async function runGeminiNativeProtocol(p: ProtocolExecParams): Promise<ProtocolRunResult> {
  const apiKey = getApiKey(p.ep);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers['x-goog-api-key'] = apiKey;

  const imgs = extractVisionImages(p.ctx, p.ep.supportsVision);
  const initialParts: Array<Record<string, unknown>> = [{ text: p.prompt }];
  for (const a of imgs) {
    const parsed = parseDataUrl(a.dataUrl || '');
    if (parsed) {
      initialParts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.base64 } });
    }
  }

  const toolsPayload =
    p.tools.length > 0
      ? [{ functionDeclarations: p.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }]
      : undefined;

  const contents: Array<Record<string, unknown>> = [{ role: 'user', parts: initialParts }];
  let totalIn = 0;
  let totalOut = 0;
  let toolCallsCount = 0;

  for (let hop = 0; hop < 5; hop += 1) {
    const url = `${p.ep.baseUrl}/models/${encodeURIComponent(p.model)}:generateContent`;
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      signal: p.signal,
      body: JSON.stringify({
        contents,
        ...(toolsPayload && hop < 4 ? { tools: toolsPayload } : {}),
      }),
    });
    if (!resp.ok) {
      throw new Error(`Gemini Native HTTP ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 260)}`);
    }
    const data = (await resp.json().catch(() => null)) as {
      usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown };
      candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }>;
    } | null;
    if (data?.usageMetadata) {
      totalIn += Number(data.usageMetadata.promptTokenCount || 0);
      totalOut += Number(data.usageMetadata.candidatesTokenCount || 0);
    }
    const candParts: Array<Record<string, unknown>> = data?.candidates?.[0]?.content?.parts || [];
    const fnCalls = candParts.filter((pt) => pt.functionCall);
    const textOut = candParts.filter((pt) => typeof pt.text === 'string').map((pt) => String(pt.text)).join('\n').trim();

    if (fnCalls.length === 0 || hop >= 4) {
      if (textOut) p.ctx.onStream?.({ type: 'delta', text: textOut, stream: 'delta' });
      return {
        text: textOut,
        transport: toolCallsCount > 0 ? 'gemini-native-tools' : 'gemini-native-json',
        inputTokens: totalIn || null,
        outputTokens: totalOut || null,
        toolCallsCount,
      };
    }

    contents.push({ role: 'model', parts: candParts });
    const responseParts: Array<Record<string, unknown>> = [];
    for (const fc of fnCalls.slice(0, 4)) {
      toolCallsCount += 1;
      const fnObj = (fc.functionCall && typeof fc.functionCall === 'object' ? fc.functionCall : {}) as {
        name?: unknown;
        args?: unknown;
      };
      const fnName = String(fnObj.name || '');
      const fnArgs = (fnObj.args && typeof fnObj.args === 'object' ? fnObj.args : {}) as Record<string, unknown>;
      const out = await p.executeTool(fnName, fnArgs);
      responseParts.push({
        functionResponse: { name: fnName, response: { output: out.slice(0, 6000) } },
      });
    }
    contents.push({ role: 'user', parts: responseParts });
  }

  return { text: '', transport: 'gemini-native-json', inputTokens: totalIn || null, outputTokens: totalOut || null, toolCallsCount };
}

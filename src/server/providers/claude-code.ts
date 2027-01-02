import type { HubConfig } from '../../shared/schemas.js';
import { runProcess } from '../runners/process-runner.js';
import type { AgentProvider, ModelInfo, ProviderHealth, ProviderTurnContext, ProviderTurnResult } from './types.js';

const BUILTIN_CLAUDE_MODELS: ModelInfo[] = [
  { id: 'sonnet', label: 'Claude Sonnet (默认)', source: 'builtin' },
  { id: 'opus', label: 'Claude Opus · 深度推理', source: 'builtin' },
  { id: 'haiku', label: 'Claude Haiku · 极速', source: 'builtin' },
];

export class ClaudeCodeProvider implements AgentProvider {
  readonly id = 'claude-code';
  readonly displayName = 'Claude Code CLI';
  readonly capabilities = {
    statefulResume: true,
    streaming: true,
    sandboxModes: true,
    efforts: false,
    localFiles: true,
    imageGen: false,
  };

  async checkHealth(config: HubConfig, signal?: AbortSignal): Promise<ProviderHealth> {
    const res = await runProcess({
      command: config.claudeCode.command,
      args: ['--version'],
      timeoutMs: 8000,
      signal,
    });
    const version = res.ok ? res.stdout.split(/\r?\n/)[0]?.trim() || null : null;
    return {
      providerId: this.id,
      installed: res.ok && Boolean(version),
      online: res.ok && Boolean(version),
      version,
      transport: 'cli',
      error: res.ok ? null : res.error,
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    return BUILTIN_CLAUDE_MODELS.map((m) => ({ ...m }));
  }

  async runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult> {
    const model = (ctx.model !== undefined ? ctx.model : ctx.config.claudeCode.model).trim();
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (model) args.push('--model', model);

    // Map writePolicy tier strictly without escalating
    const permMode =
      ctx.permissionTier === 'full_access'
        ? 'bypassPermissions'
        : ctx.permissionTier === 'auto_allow_workspace'
          ? 'acceptEdits'
          : 'plan';
    args.push('--permission-mode', permMode);
    if (ctx.conversationId) {
      args.push('--resume', ctx.conversationId);
    }

    let lineBuf = '';
    let finalResult = '';
    let sessionId: string | null = ctx.conversationId ?? null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    const chunks: string[] = [];

    const proc = await runProcess({
      command: ctx.config.claudeCode.command,
      args,
      cwd: ctx.cwd,
      stdin: ctx.prompt,
      timeoutMs: ctx.timeoutMs ?? ctx.config.claudeCode.timeoutMs,
      signal: ctx.signal,
      onChunk: ({ stream, text }) => {
        if (stream !== 'stdout') return;
        lineBuf += text;
        let nl: number;
        while ((nl = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (!line.startsWith('{')) continue;
          try {
            const ev = JSON.parse(line) as {
              session_id?: unknown;
              type?: unknown;
              message?: { content?: Array<{ type?: unknown; text?: unknown; name?: unknown }> };
              result?: unknown;
              usage?: { input_tokens?: number; output_tokens?: number };
            };
            if (ev.session_id) sessionId = String(ev.session_id);
            if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
              for (const block of ev.message.content) {
                if (block?.type === 'text' && typeof block.text === 'string') {
                  chunks.push(block.text);
                  ctx.onStream?.({ type: 'delta', text: block.text, stream: 'delta' });
                } else if (block?.type === 'tool_use' && block.name) {
                  ctx.onStream?.({ type: 'tool', text: `Claude tool: ${String(block.name)}`, stream: 'status' });
                }
              }
            } else if (ev.type === 'result') {
              if (typeof ev.result === 'string' && ev.result.trim()) finalResult = ev.result.trim();
              if (ev.usage) {
                inputTokens = Number(ev.usage.input_tokens || 0) || null;
                outputTokens = Number(ev.usage.output_tokens || 0) || null;
              }
            }
          } catch {}
        }
      },
    });

    const text = finalResult || chunks.join('\n').trim() || (!proc.stdout.trim().startsWith('{') ? proc.stdout : '');
    const ok = proc.ok && Boolean(text);
    return {
      ok,
      providerId: this.id,
      transport: 'claude-cli',
      text: ok ? text : '',
      stderr: proc.stderr,
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      cwd: ctx.cwd,
      model: model || 'default',
      conversationId: sessionId,
      inputTokens,
      outputTokens,
      aborted: proc.aborted,
      timedOut: proc.timedOut,
      error: ok ? null : proc.error || 'Claude Code 返回内容为空',
    };
  }
}

import type { HubConfig } from '../../shared/schemas.js';
import { runProcess } from '../runners/process-runner.js';
import type { AgentProvider, ModelInfo, ProviderHealth, ProviderTurnContext, ProviderTurnResult } from './types.js';

const BUILTIN_GEMINI_CLI_MODELS: ModelInfo[] = [
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', source: 'builtin' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', source: 'builtin' },
];

export class GeminiCliProvider implements AgentProvider {
  readonly id = 'gemini-cli';
  readonly displayName = 'Gemini CLI';
  readonly capabilities = {
    statefulResume: false,
    streaming: true,
    sandboxModes: false,
    efforts: false,
    localFiles: true,
    imageGen: false,
  };

  async checkHealth(config: HubConfig, signal?: AbortSignal): Promise<ProviderHealth> {
    const res = await runProcess({
      command: config.geminiCli.command,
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
    return BUILTIN_GEMINI_CLI_MODELS.map((m) => ({ ...m }));
  }

  async runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult> {
    const model = (ctx.model !== undefined ? ctx.model : ctx.config.geminiCli.model).trim();
    const args = ['-p', ''];
    if (model) args.push('-m', model);

    const proc = await runProcess({
      command: ctx.config.geminiCli.command,
      args,
      cwd: ctx.cwd,
      stdin: ctx.prompt,
      timeoutMs: ctx.timeoutMs ?? ctx.config.geminiCli.timeoutMs,
      signal: ctx.signal,
      onChunk: ({ stream, text }) => {
        if (stream === 'stdout' && ctx.onStream) {
          ctx.onStream({ type: 'delta', text, stream: 'stdout' });
        }
      },
    });

    const ok = proc.ok && Boolean(proc.stdout);
    return {
      ok,
      providerId: this.id,
      transport: 'gemini-cli',
      text: ok ? proc.stdout : '',
      stderr: proc.stderr,
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      cwd: ctx.cwd,
      model: model || 'default',
      aborted: proc.aborted,
      timedOut: proc.timedOut,
      error: ok ? null : proc.error || 'Gemini CLI 返回内容为空',
    };
  }
}

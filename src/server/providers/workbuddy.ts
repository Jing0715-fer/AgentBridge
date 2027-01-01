import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HubConfig } from '../../shared/schemas.js';
import { runProcess } from '../runners/process-runner.js';
import { resolveWorkBuddyPermissionCeiling } from '../security/policy.js';
import type { AgentProvider, ModelInfo, ProviderHealth, ProviderTurnContext, ProviderTurnResult } from './types.js';

const VALID_EFFORTS = new Set(['auto', 'low', 'medium', 'high', 'max']);

const BUILTIN_WORKBUDDY_MODELS: ModelInfo[] = [
  { id: 'hy4.1-flash', label: 'hy4.1-flash · 混元主力 (默认)', source: 'builtin' },
  { id: 'hy4', label: 'hy4 · 混元旗舰 (Agent/多模)', source: 'builtin' },
  { id: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash · 1M 多模', source: 'builtin' },
  { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro · 1M 旗舰', source: 'builtin' },
  { id: 'kimi-k3.2-flash', label: 'kimi-k3.2-flash · 高速均衡', source: 'builtin' },
  { id: 'kimi-k3.1-pro', label: 'kimi-k3.1-pro · 3T 旗舰', source: 'builtin' },
  { id: 'glm-5.4', label: 'glm-5.4 · 原生多模', source: 'builtin' },
  { id: 'glm-5.3', label: 'glm-5.3 · 软件工程旗舰', source: 'builtin' },
  { id: 'minimax-m4', label: 'minimax-m4 · 长程编码', source: 'builtin' },
  { id: 'qwen4-max', label: 'qwen4-max · 2.4T / 1M', source: 'builtin' },
  { id: 'auto', label: 'auto · 自动路由', source: 'builtin' },
];

function readModelsJsonFile(filePath: string): ModelInfo[] {
  const found: ModelInfo[] = [];
  try {
    if (!filePath || !fs.existsSync(filePath)) return found;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const pushModel = (id: unknown, name?: unknown) => {
      const cleanId = String(id || '').trim();
      if (!cleanId) return;
      const cleanName = String(name || '').trim();
      found.push({
        id: cleanId,
        label: cleanName && cleanName.toLowerCase() !== cleanId.toLowerCase() ? `${cleanId} · ${cleanName}` : `${cleanId} (本地配置)`,
        source: 'local',
      });
    };
    if (Array.isArray(raw.models)) {
      for (const m of raw.models) {
        if (typeof m === 'string') pushModel(m);
        else if (m && typeof m === 'object') pushModel(m.id || m.model || m.name, m.displayName || m.name || m.description);
      }
    }
    if (Array.isArray(raw.availableModels)) {
      for (const m of raw.availableModels) {
        if (typeof m === 'string') pushModel(m);
      }
    }
  } catch {}
  return found;
}

function isUnsupportedEffortError(stderr: string, error: string | null): boolean {
  const msg = `${stderr}\n${error || ''}`.toLowerCase();
  return msg.includes('--effort') && (msg.includes('unknown') || msg.includes('unrecognized') || msg.includes('invalid option'));
}

function isRateLimitError(stderr: string, error: string | null): boolean {
  // Only scan stderr/error (never scan normal stdout text which might mention "429" or "quota")
  const msg = `${stderr}\n${error || ''}`.toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('quota exceeded') ||
    msg.includes('overloaded')
  );
}

async function invokeCodeBuddyOnce(
  ctx: ProviderTurnContext,
  model: string,
  effort: string,
  skipPermissions: boolean,
  remainingTimeoutMs: number
): Promise<ProviderTurnResult> {
  const args = ['-p'];
  if (skipPermissions) args.push('--dangerously-skip-permissions');
  if (model) args.push('--model', model);
  if (effort && effort !== 'auto') args.push('--effort', effort);
  if (ctx.jsonOutput) args.push('--output-format', 'json');

  const proc = await runProcess({
    command: ctx.config.workbuddy.command,
    args,
    cwd: ctx.cwd,
    stdin: ctx.prompt,
    timeoutMs: remainingTimeoutMs,
    signal: ctx.signal,
    onChunk: ({ stream, text }) => {
      if (stream === 'stdout' && ctx.onStream) {
        ctx.onStream({ type: 'delta', text, stream: 'stdout' });
      }
    },
  });

  const authRequired =
    /Authentication required|Please use \/login/i.test(proc.stdout) ||
    /Authentication required|Please use \/login/i.test(proc.stderr);

  if (authRequired) {
    return {
      ok: false,
      providerId: 'workbuddy',
      transport: 'workbuddy-cli',
      text: '',
      stderr: proc.stderr,
      exitCode: proc.exitCode || 1,
      durationMs: proc.durationMs,
      cwd: ctx.cwd,
      model,
      effort,
      aborted: proc.aborted,
      timedOut: proc.timedOut,
      error: 'WorkBuddy CLI 未登录，请先在终端运行 codebuddy 并执行 /login 完成授权。',
    };
  }

  let finalText = proc.stdout;
  let parsedJson: unknown = undefined;
  if (proc.ok && ctx.jsonOutput && proc.stdout) {
    try {
      const parsed = JSON.parse(proc.stdout);
      parsedJson = parsed;
      if (typeof parsed?.result === 'string') finalText = parsed.result;
      else if (typeof parsed?.text === 'string') finalText = parsed.text;
    } catch {}
  }

  const ok = proc.ok && Boolean(finalText);
  return {
    ok,
    providerId: 'workbuddy',
    transport: 'workbuddy-cli',
    text: ok ? finalText : '',
    stderr: proc.stderr,
    exitCode: proc.exitCode,
    durationMs: proc.durationMs,
    cwd: ctx.cwd,
    model,
    effort,
    aborted: proc.aborted,
    timedOut: proc.timedOut,
    error: ok ? null : proc.error || (finalText ? `codebuddy 退出码 ${proc.exitCode}` : 'WorkBuddy 返回内容为空'),
    meta: parsedJson ? { json: parsedJson, skipPermissions } : { skipPermissions },
  };
}

export class WorkBuddyProvider implements AgentProvider {
  readonly id = 'workbuddy';
  readonly displayName = 'WorkBuddy CLI (codebuddy -p)';
  readonly capabilities = {
    statefulResume: false,
    streaming: true,
    sandboxModes: false,
    efforts: true,
    localFiles: true,
    imageGen: false,
  };

  async checkHealth(config: HubConfig, signal?: AbortSignal): Promise<ProviderHealth> {
    const res = await runProcess({
      command: config.workbuddy.command,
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

  async listModels(_config: HubConfig, workspaceDir?: string): Promise<ModelInfo[]> {
    const map = new Map<string, ModelInfo>();
    const paths = [
      path.join(os.homedir(), '.codebuddy', 'models.json'),
      workspaceDir ? path.join(workspaceDir, '.codebuddy', 'models.json') : null,
    ].filter((p): p is string => Boolean(p));

    for (const p of paths) {
      for (const m of readModelsJsonFile(p)) {
        if (!map.has(m.id.toLowerCase())) map.set(m.id.toLowerCase(), m);
      }
    }
    for (const m of BUILTIN_WORKBUDDY_MODELS) {
      if (!map.has(m.id.toLowerCase())) map.set(m.id.toLowerCase(), { ...m });
    }
    return Array.from(map.values());
  }

  async runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult> {
    const deadline = Date.now() + Math.max(10_000, ctx.timeoutMs ?? ctx.config.workbuddy.timeoutMs);
    const policy = resolveWorkBuddyPermissionCeiling(ctx.config, ctx.skipPermissionsOverride);
    const model = (ctx.model !== undefined ? ctx.model : ctx.config.workbuddy.model).trim();
    const fallbackModel = (ctx.fallbackModel !== undefined ? ctx.fallbackModel : ctx.config.workbuddy.fallbackModel).trim();
    const rawEffort = (ctx.effort !== undefined ? ctx.effort : ctx.config.workbuddy.effort).trim().toLowerCase();
    let effectiveEffort = VALID_EFFORTS.has(rawEffort) ? rawEffort : 'auto';

    let attempt = await invokeCodeBuddyOnce(ctx, model, effectiveEffort, policy.skipPermissions, deadline - Date.now());

    // Preserve downgraded effort='auto' for any subsequent fallbackModel retry!
    if (!attempt.ok && !attempt.aborted && !attempt.timedOut && effectiveEffort !== 'auto' && isUnsupportedEffortError(attempt.stderr, attempt.error)) {
      effectiveEffort = 'auto';
      const remaining = deadline - Date.now();
      if (remaining > 5000) {
        attempt = await invokeCodeBuddyOnce(ctx, model, effectiveEffort, policy.skipPermissions, remaining);
      }
    }

    if (
      !attempt.ok &&
      !attempt.aborted &&
      !attempt.timedOut &&
      fallbackModel &&
      fallbackModel !== model &&
      isRateLimitError(attempt.stderr, attempt.error)
    ) {
      const remaining = deadline - Date.now();
      if (remaining > 5000) {
        const retry = await invokeCodeBuddyOnce(ctx, fallbackModel, effectiveEffort, policy.skipPermissions, remaining);
        return {
          ...retry,
          meta: { ...(retry.meta || {}), usedFallbackModel: true, primaryError: attempt.error },
        };
      }
    }

    return attempt;
  }
}

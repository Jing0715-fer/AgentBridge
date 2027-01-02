import type { HubConfig, VerificationRun } from '../../shared/schemas.js';
import { runProcess } from '../runners/process-runner.js';
import { DEFAULT_DLP_POLICY, scanAndRedactText } from '../security/dlp-redactor.js';
import { resolveSafeWorkingDir, validateVerificationCommand } from '../security/policy.js';
import { nowIso, uid } from '../utils/ids.js';

export interface RunVerifyOptions {
  sessionId: string;
  command: string;
  cwd?: string | null;
  sessionWorkspaceDir?: string | null;
  config: HubConfig;
  timeoutMs?: number;
  confirmed?: boolean;
  signal?: AbortSignal;
  onChunk?: (ev: { stream: 'stdout' | 'stderr'; text: string }) => void;
}

/**
 * Executes a verification command with strict policy validation, safe CWD checking,
 * accurate PowerShell $? + $LASTEXITCODE error propagation, streaming chunks, and process-tree cleanup.
 */
export async function executeVerificationCommand(opts: RunVerifyOptions): Promise<VerificationRun> {
  const check = validateVerificationCommand(opts.config, opts.command, {
    allowConfirmedNonAllowlist: Boolean(opts.confirmed),
  });
  if (!check.ok) {
    throw new Error(check.error);
  }

  const effectiveCwd = resolveSafeWorkingDir(opts.config, opts.cwd, opts.sessionWorkspaceDir);
  const timeoutMs = Math.min(Math.max(Number(opts.timeoutMs) || 45_000, 3_000), 120_000);
  const isWin = process.platform === 'win32';
  const shellBin = isWin ? 'powershell.exe' : '/bin/sh';

  // Fixes legacy bug: checks BOTH $LASTEXITCODE (native bins) AND $? (PowerShell cmdlet errors)!
  const winWrapped = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$LASTEXITCODE = 0',
    opts.command,
    '$__ab_ok = $?',
    'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
    'if (-not $__ab_ok) { exit 1 }',
  ].join('; ');

  const shellArgs = isWin ? ['-NoProfile', '-NonInteractive', '-Command', winWrapped] : ['-c', opts.command];

  const proc = await runProcess({
    command: shellBin,
    args: shellArgs,
    cwd: effectiveCwd,
    scrubEnv: true,
    timeoutMs,
    maxOutputBytes: 64 * 1024,
    signal: opts.signal,
    rawExecutable: true,
    onChunk: opts.onChunk,
  });

  const cleanOut = scanAndRedactText(proc.stdout.slice(0, 6000), DEFAULT_DLP_POLICY, { forceRedact: true }).text;
  const cleanErr = scanAndRedactText(proc.stderr.slice(0, 6000), DEFAULT_DLP_POLICY, { forceRedact: true }).text;

  return {
    id: uid('ver'),
    sessionId: opts.sessionId,
    command: opts.command.trim(),
    cwd: effectiveCwd,
    exitCode: proc.exitCode,
    ok: proc.ok,
    durationMs: proc.durationMs,
    stdout: cleanOut,
    stderr: (proc.timedOut ? `[TIMEOUT ${timeoutMs}ms]\n` : '') + cleanErr,
    timedOut: proc.timedOut,
    at: nowIso(),
  };
}

export {
  runVisualVerifyGate as executeVisualVerification,
  buildVisualVerifyMultimodalFeedback,
  validateVisualVerifyUrl,
  type RunVisualVerifyOptions,
  type VisualVerifyProbeResult,
} from './visual-verify-gate.js';

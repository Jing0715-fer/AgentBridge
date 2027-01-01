import crypto from 'node:crypto';
import type { HubConfig, Session, VerificationRun } from '../../shared/schemas.js';
import { getWorkspaceChangeFingerprint } from '../git/git-context.js';
import { executeVerificationCommand, type RunVerifyOptions } from './verification-gate.js';

export type AutoVerifyOutcome =
  | { status: 'skipped'; reason: 'no_command' | 'fingerprint_unchanged'; fingerprint: string | null }
  | { status: 'passed'; run: VerificationRun; fingerprint: string | null }
  | { status: 'failed_reject_consensus'; run: VerificationRun; fingerprint: string | null; errorSignature: string }
  | { status: 'circuit_break'; run: VerificationRun; fingerprint: string | null; errorSignature: string; repeatCount: number }
  | { status: 'failed_continue'; run: VerificationRun; fingerprint: string | null; errorSignature: string };

export interface AutoVerifyControllerDeps {
  getFingerprint?: (workspaceDir?: string | null) => Promise<string | null>;
  runCommand?: (opts: RunVerifyOptions) => Promise<VerificationRun>;
  maxIdenticalFailures?: number;
}

/**
 * Computes a normalized hash of a verification failure output so identical consecutive errors
 * can be detected and circuit-broken cleanly (even if timestamps or durations differ).
 */
export function computeVerifyErrorSignature(run: VerificationRun): string {
  const normalized = `${run.exitCode}\n${run.stderr || ''}\n${run.stdout || ''}`
    .replace(/\b\d+(?:\.\d+)?\s*m?s\b/gi, '<dur>')
    .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Controls automatic verification gate execution:
 * 1. Skips redundant verification when workspace fingerprint has not changed (unless consensus was claimed).
 * 2. Intercepts premature `[CONSENSUS]` when verification fails and `requireVerifyBeforeConsensus` is enabled.
 * 3. Circuit-breaks after 2 consecutive identical verification failures to stop infinite retry loops.
 */
export class AutoVerifyController {
  private readonly getFingerprint: (workspaceDir?: string | null) => Promise<string | null>;
  private readonly runCommand: (opts: RunVerifyOptions) => Promise<VerificationRun>;
  private readonly maxIdenticalFailures: number;
  private readonly failureHistory = new Map<string, { signature: string; count: number }>();

  constructor(deps: AutoVerifyControllerDeps = {}) {
    this.getFingerprint = deps.getFingerprint ?? getWorkspaceChangeFingerprint;
    this.runCommand = deps.runCommand ?? executeVerificationCommand;
    this.maxIdenticalFailures = Math.max(2, deps.maxIdenticalFailures ?? 2);
  }

  resetSession(sessionId: string): void {
    this.failureHistory.delete(sessionId);
  }

  async evaluate(params: {
    session: Session;
    config: HubConfig;
    consensusClaimed: boolean;
    signal?: AbortSignal;
    onChunk?: (ev: { stream: 'stdout' | 'stderr'; text: string }) => void;
  }): Promise<AutoVerifyOutcome> {
    const { session, config, consensusClaimed, signal, onChunk } = params;
    const cmd = session.autoVerifyCmd.trim();
    if (!cmd) {
      return { status: 'skipped', reason: 'no_command', fingerprint: null };
    }

    const ws = session.workspaceDir || config.writePolicy.defaultWorkspace;
    const fpBefore = await this.getFingerprint(ws);

    if (fpBefore && session.lastAutoVerifyFingerprint === fpBefore && !consensusClaimed) {
      return { status: 'skipped', reason: 'fingerprint_unchanged', fingerprint: fpBefore };
    }

    const run = await this.runCommand({
      sessionId: session.id,
      command: cmd,
      cwd: ws,
      sessionWorkspaceDir: session.workspaceDir,
      config,
      confirmed: true,
      signal,
      onChunk,
    });

    const fpAfter = (await this.getFingerprint(ws)) || fpBefore;

    if (run.ok) {
      this.failureHistory.delete(session.id);
      return { status: 'passed', run, fingerprint: fpAfter };
    }

    const errorSignature = computeVerifyErrorSignature(run);
    const prev = this.failureHistory.get(session.id);
    const repeatCount = prev && prev.signature === errorSignature ? prev.count + 1 : 1;
    this.failureHistory.set(session.id, { signature: errorSignature, count: repeatCount });

    if (repeatCount >= this.maxIdenticalFailures) {
      return {
        status: 'circuit_break',
        run,
        fingerprint: fpAfter,
        errorSignature,
        repeatCount,
      };
    }

    if (session.requireVerifyBeforeConsensus) {
      return {
        status: 'failed_reject_consensus',
        run,
        fingerprint: fpAfter,
        errorSignature,
      };
    }

    return {
      status: 'failed_continue',
      run,
      fingerprint: fpAfter,
      errorSignature,
    };
  }
}

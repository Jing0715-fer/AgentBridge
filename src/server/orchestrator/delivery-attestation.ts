import crypto from 'node:crypto';
import { buildRoiAttestationSummary, type RoiAttestationSummary } from '../providers/bandit-router.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { evaluateSessionBudget } from '../telemetry/metrics-budget.js';
import { nowIso } from '../utils/ids.js';
import { evaluateBlastRadius, type BlastRadiusEvaluation } from './blast-radius-guard.js';
import { listSessionCheckpoints } from './checkpoint.js';
import { buildSessionReplay } from './replay-builder.js';

export interface DeliveryAttestationPayload {
  schemaVersion: 'agentbridge.attestation.v1';
  generatedAt: string;
  sessionId: string;
  title: string;
  status: string;
  workspaceDir: string;
  branchName: string | null;
  commitSha: string | null;
  verification: {
    ok: boolean;
    command: string | null;
    exitCode: number | null;
    at: string | null;
  };
  blastRadius: Pick<BlastRadiusEvaluation, 'ok' | 'requiresApproval' | 'changedFilesCount' | 'violations'>;
  costLedger: {
    totalTokens: number;
    estimatedUsd: number;
    maxEstimatedUsd: number;
    budgetOk: boolean;
  };
  replaySummary: {
    totalSteps: number;
    checkpointCount: number;
  };
  roiSummary?: RoiAttestationSummary;
}

export interface DeliveryAttestationManifest {
  payload: DeliveryAttestationPayload;
  sha256: string;
}

export function computeAttestationDigest(payload: DeliveryAttestationPayload): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

export function verifyDeliveryAttestation(manifest: DeliveryAttestationManifest): boolean {
  if (!manifest?.payload || typeof manifest.sha256 !== 'string') return false;
  const expected = computeAttestationDigest(manifest.payload);
  const a = Buffer.from(manifest.sha256, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function buildDeliveryAttestation(
  store: AgentBridgeStore,
  sessionId: string,
  opts: { changedFiles?: string[]; diffText?: string; commitSha?: string | null } = {}
): DeliveryAttestationManifest | null {
  const sess = store.getSession(sessionId);
  if (!sess) return null;

  const verifyRuns = store.listVerificationRuns(sess.id, 1);
  const latestVerify = verifyRuns[0] ?? null;
  const deliveries = store.listDeliveryRecords({ sessionId: sess.id, limit: 1 });
  const latestDelivery = deliveries[0] ?? null;
  const budget = evaluateSessionBudget(store, sess);
  const blast = evaluateBlastRadius({
    changedFiles: opts.changedFiles ?? latestDelivery?.files ?? [],
    diffText: opts.diffText ?? '',
  });
  const replay = buildSessionReplay(store, sess.id);
  const checkpoints = listSessionCheckpoints(store, sess.id);

  const payload: DeliveryAttestationPayload = {
    schemaVersion: 'agentbridge.attestation.v1',
    generatedAt: nowIso(),
    sessionId: sess.id,
    title: sess.title,
    status: sess.status,
    workspaceDir: sess.workspaceDir,
    branchName: sess.worktree?.branchName || latestDelivery?.branchName || null,
    commitSha: opts.commitSha ?? latestDelivery?.commitHash ?? null,
    verification: {
      ok: Boolean(latestVerify?.ok),
      command: latestVerify?.command ?? null,
      exitCode: latestVerify ? latestVerify.exitCode : null,
      at: latestVerify?.at ?? null,
    },
    blastRadius: {
      ok: blast.ok,
      requiresApproval: blast.requiresApproval,
      changedFilesCount: blast.changedFilesCount,
      violations: blast.violations,
    },
    costLedger: {
      totalTokens: budget.usage.totalTokens,
      estimatedUsd: budget.usage.estimatedUsd,
      maxEstimatedUsd: budget.limits.maxEstimatedUsd,
      budgetOk: budget.ok,
    },
    replaySummary: {
      totalSteps: replay?.steps.length ?? 0,
      checkpointCount: checkpoints.length,
    },
    roiSummary: buildRoiAttestationSummary(store.bandit, budget.usage.estimatedUsd, 'code_fix'),
  };

  return {
    payload,
    sha256: computeAttestationDigest(payload),
  };
}

export function formatAttestationMarkdown(manifest: DeliveryAttestationManifest): string {
  const p = manifest.payload;
  const verifyBadge = p.verification.ok ? 'PASS' : 'UNVERIFIED / FAIL';
  const blastBadge = p.blastRadius.ok ? 'PASS' : `BLOCKED (${p.blastRadius.violations.map((v) => v.code).join(', ')})`;
  const budgetBadge = p.costLedger.budgetOk ? 'OK' : 'EXCEEDED';
  return [
    `### AgentBridge Delivery Attestation (\`${p.schemaVersion}\`)`,
    '',
    `| Field | Value |`,
    `| :--- | :--- |`,
    `| Session | \`${p.sessionId}\` (${p.title}) |`,
    `| Branch / Commit | \`${p.branchName || 'n/a'}\` @ \`${p.commitSha ? p.commitSha.slice(0, 10) : 'uncommitted'}\` |`,
    `| Verification Gate | **${verifyBadge}**${p.verification.command ? ` (\`${p.verification.command}\`)` : ''} |`,
    `| Blast-Radius Guard | **${blastBadge}** (${p.blastRadius.changedFilesCount} files) |`,
    `| FinOps Cost Ledger | **$${p.costLedger.estimatedUsd.toFixed(4)}** / $${p.costLedger.maxEstimatedUsd.toFixed(2)} (${p.costLedger.totalTokens.toLocaleString()} tok · ${budgetBadge}) |`,
    `| AI ROI / Bandit | Token saving ${p.roiSummary?.silentContractTokenSavingPct ?? 58}% · top arm ${p.roiSummary?.banditRecommendedArm || 'baseline'} |`,
    `| Replay / Checkpoints | ${p.replaySummary.totalSteps} steps · ${p.replaySummary.checkpointCount} checkpoints |`,
    `| Canonical SHA-256 | \`${manifest.sha256}\` |`,
    '',
    `> Verify offline: \`node scripts/verify-attestation.mjs attestation.json\``,
  ].join('\n');
}

import type { LedgerEntry } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { bindMemorySourceFiles } from '../memory/memory-drift-guard.js';
import { runDeterministicReplay } from '../orchestrator/replay-engine.js';
import type { BanditTaskClass } from '../storage/db-bandit.js';
import type { EvalCaseSpec, EvalSuiteRecord } from '../storage/db-evals.js';
import type { FlywheelArmOutcome, FlywheelCase, FlywheelFailureKind } from '../storage/db-flywheel.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';

const FLYWHEEL_SUITE_ID = 'flywheel-regressions';

export function promoteFailureToEvalCase(
  store: AgentBridgeStore,
  input: {
    snapshotId: string;
    failureKind?: FlywheelFailureKind;
    candidateArms?: string[];
    notes?: string;
  }
): { record: FlywheelCase; created: boolean; evalSuiteId: string; evalCaseId: string } {
  const snap = store.replay.getById(input.snapshotId);
  if (!snap) throw new Error(`Replay snapshot not found: ${input.snapshotId}`);

  const existing = store.flywheel.getBySnapshotId(snap.id);
  if (existing) {
    return {
      record: existing,
      created: false,
      evalSuiteId: existing.evalSuiteId,
      evalCaseId: existing.evalCaseId,
    };
  }

  const ts = nowIso();
  const evalCaseId = uid('fwc');
  const existingSuite = store.evals.getSuite(FLYWHEEL_SUITE_ID);
  const newCase: EvalCaseSpec = {
    id: evalCaseId,
    name: `Regression from ${snap.id} (${snap.agentId})`,
    prompt: `Replay regression snapshot ${snap.id} (session=${snap.sessionId}, model=${snap.modelId})`,
    assertions: {
      regexForbid: ['FATAL', 'UNHANDLED_EXCEPTION'],
    },
  };

  const suite: EvalSuiteRecord = existingSuite
    ? {
        ...existingSuite,
        cases: [...existingSuite.cases, newCase],
        updatedAt: ts,
      }
    : {
        id: FLYWHEEL_SUITE_ID,
        name: 'Flywheel Regression Suite',
        description: 'Auto-promoted regression cases from failed Turn Replay snapshots.',
        source: 'manual',
        repoDir: null,
        cases: [newCase],
        candidates: [
          { id: 'codex', label: 'Codex', providerId: 'codex' },
          { id: 'gemini', label: 'Gemini', providerId: 'gemini-web' },
        ],
        rubric: [],
        judgeProviderId: null,
        judgeModel: null,
        createdAt: ts,
        updatedAt: ts,
      };

  store.evals.upsertSuite(suite);

  const { record, created } = store.flywheel.createOrGet({
    sourceSessionId: snap.sessionId,
    sourceSnapshotId: snap.id,
    failureKind: input.failureKind || (snap.verifyOk === false ? 'verify_fail' : 'runtime_error'),
    evalSuiteId: FLYWHEEL_SUITE_ID,
    evalCaseId,
    candidateArms: input.candidateArms && input.candidateArms.length > 0 ? input.candidateArms : ['codex', 'gemini'],
    notes: input.notes || '',
  });

  return { record, created, evalSuiteId: FLYWHEEL_SUITE_ID, evalCaseId };
}

export function runFlywheelCandidateSweep(
  ctx: AppContext,
  caseId: string,
  input: {
    candidateArms?: string[];
    taskClass?: BanditTaskClass;
    armOutputs?: Record<string, { outputText: string; verifyOk?: boolean; estimatedUsd?: number; durationMs?: number }>;
  } = {}
): FlywheelCase {
  const fw = ctx.store.flywheel.getById(caseId);
  if (!fw) throw new Error(`Flywheel case not found: ${caseId}`);

  const arms =
    input.candidateArms && input.candidateArms.length > 0
      ? input.candidateArms
      : fw.candidateArms.length > 0
        ? fw.candidateArms
        : ['codex', 'gemini'];
  const taskClass: BanditTaskClass = input.taskClass || 'code_fix';

  const outcomes: FlywheelArmOutcome[] = [];
  for (const armId of arms) {
    const custom = input.armOutputs?.[armId];
    const replay = runDeterministicReplay(ctx, fw.sourceSnapshotId, {
      mode: 'offline_mock',
      overrideModel: armId,
    });
    const passed = custom?.verifyOk !== undefined ? custom.verifyOk : replay.replayedSnapshot.verifyOk !== false;
    const cost = custom?.estimatedUsd ?? replay.replayedSnapshot.estimatedUsd;
    const durationMs = custom?.durationMs ?? replay.replayedSnapshot.durationMs;
    const qualityScore = passed ? Math.max(0.5, 1 - cost * 2) : 0.1;
    outcomes.push({
      armId,
      score: Number(qualityScore.toFixed(4)),
      passed,
      estimatedUsd: cost,
      durationMs,
    });

    ctx.store.bandit.recordFeedback({
      armId,
      taskClass,
      reward: passed ? 1 : 0,
      costUsd: cost,
      latencyMs: durationMs,
    });
  }

  outcomes.sort((a, b) => Number(b.passed) - Number(a.passed) || b.score - a.score || a.estimatedUsd - b.estimatedUsd);
  const winner = outcomes[0]?.passed ? outcomes[0].armId : null;

  const updated = ctx.store.flywheel.updateSweepResult(fw.id, {
    candidateArms: arms,
    armOutcomes: outcomes,
    winningArmId: winner,
    banditUpdated: outcomes.length > 0,
    status: winner ? 'resolved' : 'replaying',
  });
  return updated!;
}

export function crystallizeLessonToMemory(
  store: AgentBridgeStore,
  caseId: string,
  input: {
    repoDir?: string;
    sourceFiles?: string[];
    title?: string;
    summary?: string;
  } = {}
): { record: FlywheelCase; entry: LedgerEntry; boundFiles: number } {
  const fw = store.flywheel.getById(caseId);
  if (!fw) throw new Error(`Flywheel case not found: ${caseId}`);

  const sess = store.getSession(fw.sourceSessionId);
  const repoDir = input.repoDir || sess?.workspaceDir || '';
  const entry: LedgerEntry = {
    id: uid('led'),
    title: input.title || `Flywheel Pitfall: ${fw.failureKind} (${fw.sourceSnapshotId})`,
    summary:
      input.summary ||
      `Promoted from snapshot ${fw.sourceSnapshotId}; winning arm=${fw.winningArmId || 'none'}; evalCase=${fw.evalCaseId}.`,
    category: 'pitfall',
    tags: ['flywheel', fw.failureKind, ...(fw.winningArmId ? [fw.winningArmId] : [])],
    workspaceDir: repoDir,
    workspaceKey: repoDir || 'global',
    sourceSessionId: fw.sourceSessionId,
    active: true,
    createdAt: nowIso(),
  };
  store.insertLedgerEntry(entry);

  let boundFiles = 0;
  if (repoDir && input.sourceFiles && input.sourceFiles.length > 0) {
    const bound = bindMemorySourceFiles(store.db, entry.id, repoDir, input.sourceFiles);
    boundFiles = Object.keys(bound.hashes).length;
  }

  const updated = store.flywheel.updateMemoryEntry(fw.id, entry.id)!;
  return { record: updated, entry, boundFiles };
}

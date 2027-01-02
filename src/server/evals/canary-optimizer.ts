import crypto from 'node:crypto';
import { dispatchOutboundEvent } from '../control-plane/outbound-webhook.js';
import type { SseBroker } from '../sse/broker.js';
import type { CanaryArm, CanaryExperiment, CanarySample } from '../storage/db-canary.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { uid } from '../utils/ids.js';

export interface CanaryArmStats {
  samples: number;
  verifiedSamples: number;
  passRatePct: number | null;
  avgDurationMs: number;
  avgUsd: number;
  totalUsd: number;
}

export interface CanaryEvaluation {
  experiment: CanaryExperiment;
  baseline: CanaryArmStats;
  candidate: CanaryArmStats;
  passDropPct: number | null;
  usdSavingPct: number | null;
  decision: 'collecting' | 'ready_to_promote' | 'auto_rollback';
  reason: string;
}

function summarizeArm(samples: CanarySample[]): CanaryArmStats {
  const n = samples.length;
  const verified = samples.filter((s) => s.verifyPassed !== null);
  const passed = verified.filter((s) => s.verifyPassed === true).length;
  const totalDur = samples.reduce((a, s) => a + s.durationMs, 0);
  const totalUsd = samples.reduce((a, s) => a + s.estimatedUsd, 0);
  return {
    samples: n,
    verifiedSamples: verified.length,
    passRatePct: verified.length > 0 ? Number(((passed / verified.length) * 100).toFixed(2)) : null,
    avgDurationMs: n > 0 ? Math.round(totalDur / n) : 0,
    avgUsd: n > 0 ? Number((totalUsd / n).toFixed(6)) : 0,
    totalUsd: Number(totalUsd.toFixed(6)),
  };
}

/**
 * Deterministic sticky traffic assignment: SHA-256(experimentId:sessionId) % 100 < trafficPct.
 */
export function selectCanaryArm(experiment: CanaryExperiment, stickyKey: string): CanaryArm {
  if (experiment.status !== 'running') return 'baseline';
  const digest = crypto.createHash('sha256').update(`${experiment.id}:${stickyKey}`).digest();
  const bucket = digest.readUInt32BE(0) % 100;
  return bucket < experiment.trafficPct ? 'candidate' : 'baseline';
}

export function evaluateCanaryExperiment(store: AgentBridgeStore, experimentId: string): CanaryEvaluation | null {
  const exp = store.canary.getExperiment(experimentId);
  if (!exp) return null;
  const allSamples = store.canary.listSamples(exp.id, 1000);
  const baseline = summarizeArm(allSamples.filter((s) => s.arm === 'baseline'));
  const candidate = summarizeArm(allSamples.filter((s) => s.arm === 'candidate'));

  const passDropPct =
    baseline.passRatePct !== null && candidate.passRatePct !== null
      ? Number((baseline.passRatePct - candidate.passRatePct).toFixed(2))
      : null;

  const usdSavingPct =
    baseline.avgUsd > 0 && candidate.samples > 0
      ? Number((((baseline.avgUsd - candidate.avgUsd) / baseline.avgUsd) * 100).toFixed(2))
      : null;

  const earlyRollbackMin = Math.max(3, Math.ceil(exp.minSamples / 2));
  if (
    candidate.verifiedSamples >= earlyRollbackMin &&
    baseline.verifiedSamples >= earlyRollbackMin &&
    passDropPct !== null &&
    passDropPct > exp.maxPassDropPct * 2
  ) {
    return {
      experiment: exp,
      baseline,
      candidate,
      passDropPct,
      usdSavingPct,
      decision: 'auto_rollback',
      reason: `Candidate pass@1 下降 ${passDropPct}% 超过自动回滚红线 (${exp.maxPassDropPct * 2}%)`,
    };
  }

  if (
    baseline.samples >= exp.minSamples &&
    candidate.samples >= exp.minSamples &&
    (passDropPct === null || passDropPct <= exp.maxPassDropPct) &&
    usdSavingPct !== null &&
    usdSavingPct >= exp.minUsdSavingPct
  ) {
    return {
      experiment: exp,
      baseline,
      candidate,
      passDropPct,
      usdSavingPct,
      decision: 'ready_to_promote',
      reason: `达标可晋升: pass@1 差值 ${passDropPct ?? 0}% (<= ${exp.maxPassDropPct}%), USD 降幅 ${usdSavingPct}% (>= ${exp.minUsdSavingPct}%)`,
    };
  }

  return {
    experiment: exp,
    baseline,
    candidate,
    passDropPct,
    usdSavingPct,
    decision: 'collecting',
    reason: `样本收集中 (baseline=${baseline.samples}/${exp.minSamples}, candidate=${candidate.samples}/${exp.minSamples})`,
  };
}

export async function recordAndEvaluateCanarySample(
  store: AgentBridgeStore,
  sse: SseBroker,
  input: {
    experimentId: string;
    arm: CanaryArm;
    sessionId?: string | null;
    verifyPassed: boolean | null;
    durationMs: number;
    estimatedUsd: number;
  }
): Promise<{ sample: CanarySample; evaluation: CanaryEvaluation } | null> {
  const exp = store.canary.getExperiment(input.experimentId);
  if (!exp) return null;
  const sample = store.canary.recordSample(input);
  const evaluation = evaluateCanaryExperiment(store, exp.id);
  if (!evaluation) return null;

  if (exp.status === 'running' && evaluation.decision === 'auto_rollback') {
    const updated = store.canary.updateExperimentStatus(exp.id, 'rolled_back')!;
    evaluation.experiment = updated;
    const tr = store.addTrace({
      level: 'warn',
      sessionId: input.sessionId ?? null,
      messageId: null,
      senderId: 'canary',
      targetId: exp.id,
      summary: `金丝雀实验「${exp.name}」触发自动回滚: ${evaluation.reason}`,
    });
    sse.broadcast('trace', tr);
    await dispatchOutboundEvent(store, 'canary.rolled_back', {
      experimentId: exp.id,
      name: exp.name,
      baselineRef: exp.baselineRef,
      candidateRef: exp.candidateRef,
      passDropPct: evaluation.passDropPct,
      reason: evaluation.reason,
    }).catch(() => {});
  } else if (exp.status === 'running' && evaluation.decision === 'ready_to_promote') {
    const proposalId = uid('cprop');
    const updated = store.canary.updateExperimentStatus(exp.id, 'ready_to_promote', proposalId)!;
    evaluation.experiment = updated;
    const tr = store.addTrace({
      level: 'info',
      sessionId: input.sessionId ?? null,
      messageId: null,
      senderId: 'canary',
      targetId: exp.id,
      summary: `金丝雀实验「${exp.name}」达标，已生成晋升提案 ${proposalId}: ${evaluation.reason}`,
    });
    sse.broadcast('trace', tr);
    await dispatchOutboundEvent(store, 'canary.promotion_ready', {
      experimentId: exp.id,
      promotionProposalId: proposalId,
      name: exp.name,
      candidateRef: exp.candidateRef,
      usdSavingPct: evaluation.usdSavingPct,
      passDropPct: evaluation.passDropPct,
    }).catch(() => {});
  }

  return { sample, evaluation };
}

export function promoteCanaryExperiment(
  store: AgentBridgeStore,
  sse: SseBroker,
  experimentId: string,
  actorId: string
): CanaryExperiment | null {
  const exp = store.canary.getExperiment(experimentId);
  if (!exp) return null;
  const updated = store.canary.updateExperimentStatus(exp.id, 'promoted')!;
  store.security.recordAuditEntry({
    actorId,
    eventType: 'canary.promoted',
    targetId: exp.id,
    detail: {
      name: exp.name,
      targetKind: exp.targetKind,
      baselineRef: exp.baselineRef,
      candidateRef: exp.candidateRef,
    },
  });
  const tr = store.addTrace({
    level: 'info',
    sessionId: null,
    messageId: null,
    senderId: actorId,
    targetId: exp.id,
    summary: `操作者 ${actorId} 已批准晋升金丝雀策略「${exp.name}」(${exp.baselineRef} -> ${exp.candidateRef})`,
  });
  sse.broadcast('trace', tr);
  return updated;
}

export function rollbackCanaryExperiment(
  store: AgentBridgeStore,
  sse: SseBroker,
  experimentId: string,
  actorId: string
): CanaryExperiment | null {
  const exp = store.canary.getExperiment(experimentId);
  if (!exp) return null;
  const updated = store.canary.updateExperimentStatus(exp.id, 'rolled_back')!;
  store.security.recordAuditEntry({
    actorId,
    eventType: 'canary.rolled_back',
    targetId: exp.id,
    detail: { name: exp.name, candidateRef: exp.candidateRef },
  });
  const tr = store.addTrace({
    level: 'warn',
    sessionId: null,
    messageId: null,
    senderId: actorId,
    targetId: exp.id,
    summary: `操作者 ${actorId} 已手动回滚金丝雀实验「${exp.name}」`,
  });
  sse.broadcast('trace', tr);
  return updated;
}

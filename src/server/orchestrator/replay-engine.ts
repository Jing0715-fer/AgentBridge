import type { AppContext } from '../app-context.js';
import type { TurnReplaySnapshot } from '../storage/db-replay.js';
import { sha256 } from '../utils/ids.js';

export interface ReplayRunOptions {
  mode: 'offline_mock' | 'live_override';
  overrideModel?: string;
  overrideSystemPrompt?: string;
  actorId?: string;
}

export interface ReplayDiffLine {
  type: 'same' | 'added' | 'removed';
  text: string;
}

export interface ReplayDiffSummary {
  snapshotAId: string;
  snapshotBId: string;
  modelChanged: boolean;
  promptHashChanged: boolean;
  verifyStatusChanged: boolean;
  latencyDeltaMs: number;
  costDeltaUsd: number;
  addedLines: number;
  removedLines: number;
  toolCallCountDelta: number;
  outputDiff: ReplayDiffLine[];
}

export interface ReplayRunResult {
  sourceSnapshot: TurnReplaySnapshot;
  replayedSnapshot: TurnReplaySnapshot;
  diff: ReplayDiffSummary;
  sideEffectsBlocked: true;
}

export function diffReplaySnapshots(a: TurnReplaySnapshot, b: TurnReplaySnapshot): ReplayDiffSummary {
  const linesA = a.outputText.split(/\r?\n/);
  const linesB = b.outputText.split(/\r?\n/);
  const maxLen = Math.max(linesA.length, linesB.length);
  const outputDiff: ReplayDiffLine[] = [];
  let addedLines = 0;
  let removedLines = 0;

  for (let i = 0; i < maxLen && outputDiff.length < 200; i += 1) {
    const la = linesA[i];
    const lb = linesB[i];
    if (la === lb) {
      if (la !== undefined) outputDiff.push({ type: 'same', text: la });
    } else {
      if (la !== undefined) {
        outputDiff.push({ type: 'removed', text: la });
        removedLines += 1;
      }
      if (lb !== undefined) {
        outputDiff.push({ type: 'added', text: lb });
        addedLines += 1;
      }
    }
  }

  return {
    snapshotAId: a.id,
    snapshotBId: b.id,
    modelChanged: a.modelId !== b.modelId,
    promptHashChanged: a.promptHash !== b.promptHash,
    verifyStatusChanged: a.verifyOk !== b.verifyOk,
    latencyDeltaMs: b.durationMs - a.durationMs,
    costDeltaUsd: Number((b.estimatedUsd - a.estimatedUsd).toFixed(6)),
    addedLines,
    removedLines,
    toolCallCountDelta: b.toolCalls.length - a.toolCalls.length,
    outputDiff,
  };
}

/**
 * Executes a zero-side-effect deterministic replay from a captured turn snapshot.
 * Never mutates workspace files or invokes external write tools.
 */
export function runDeterministicReplay(
  ctx: AppContext,
  snapshotId: string,
  opts: ReplayRunOptions
): ReplayRunResult {
  const source = ctx.store.replay.getById(snapshotId);
  if (!source) {
    throw new Error(`未找到回放快照: ${snapshotId}`);
  }

  const started = Date.now();
  const nextModel = (opts.overrideModel || source.modelId).trim();
  const promptOverride = (opts.overrideSystemPrompt || '').trim();
  const nextPromptHash = promptOverride
    ? sha256(`${nextModel}|${promptOverride}|${source.promptHash}`)
    : opts.overrideModel && opts.overrideModel !== source.modelId
      ? sha256(`${nextModel}|${source.promptHash}`)
      : source.promptHash;

  const replayNote =
    opts.mode === 'offline_mock'
      ? `[OFFLINE_MOCK_REPLAY model=${nextModel} tools=${source.toolCalls.length} sideEffects=blocked]`
      : `[LIVE_OVERRIDE_REPLAY model=${nextModel} promptOverride=${promptOverride ? 'yes' : 'no'} sideEffects=blocked]`;

  const replayedOutput = promptOverride
    ? `${replayNote}\n[System Override Applied] ${promptOverride.slice(0, 200)}\n${source.outputText}`
    : `${replayNote}\n${source.outputText}`;

  const replayedSnapshot = ctx.store.replay.capture({
    sessionId: source.sessionId,
    turnIndex: source.turnIndex,
    agentId: source.agentId,
    modelId: nextModel,
    promptHash: nextPromptHash,
    contextLayers: {
      ...source.contextLayers,
      replayMode: opts.mode,
      sideEffectsBlocked: true,
    },
    toolCalls: source.toolCalls,
    outputText: replayedOutput,
    verifyOk: source.verifyOk,
    estimatedUsd: opts.mode === 'offline_mock' ? 0 : source.estimatedUsd,
    durationMs: Math.max(1, Date.now() - started),
    parentSnapshotId: source.id,
  });

  ctx.store.security.recordAuditEntry({
    actorId: opts.actorId || 'local-owner',
    eventType: 'replay.executed',
    targetId: source.id,
    detail: {
      sessionId: source.sessionId,
      mode: opts.mode,
      replayedSnapshotId: replayedSnapshot.id,
      overrideModel: opts.overrideModel || null,
    },
  });

  return {
    sourceSnapshot: source,
    replayedSnapshot,
    diff: diffReplaySnapshots(source, replayedSnapshot),
    sideEffectsBlocked: true,
  };
}

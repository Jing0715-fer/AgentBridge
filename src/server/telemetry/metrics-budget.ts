import { DEFAULT_BUDGET_POLICY, type BudgetPolicy, type Session, type TurnTelemetry } from '../../shared/schemas.js';
import type { AgentBridgeStore } from '../storage/db.js';

export interface BudgetEvaluation {
  ok: boolean;
  exceededReasons: string[];
  usage: {
    totalDurationSec: number;
    totalTokens: number;
    estimatedUsd: number;
    usdUsagePct: number;
    consecutiveErrors: number;
    turnCount: number;
  };
  limits: BudgetPolicy;
}

export interface PresetMetricsRow {
  debatePreset: string;
  sessions: number;
  completedSessions: number;
  turns: number;
  firstPassVerifyRate: number | null;
  avgRoundsToComplete: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  contextSavingPct: number;
  totalTokens: number;
  estimatedTurns: number;
}

export interface ProviderMetricsRow {
  providerId: string;
  turns: number;
  failedTurns: number;
  successRate: number;
  passAt1Rate: number | null;
  avgTokensPerTurn: number;
  estimatedUsd: number;
  paretoOptimal: boolean;
  p50LatencyMs: number;
  p95LatencyMs: number;
  contextSavingPct: number;
  totalTokens: number;
  estimatedTurns: number;
}

export const MODEL_PRICING_PER_1M_USD: Record<string, { input: number; output: number }> = {
  gemini: { input: 0.35, output: 1.05 },
  'gemini-cli': { input: 0.35, output: 1.05 },
  'gemini-web': { input: 0.0, output: 0.0 },
  codex: { input: 2.5, output: 10.0 },
  'claude-code': { input: 3.0, output: 15.0 },
  workbuddy: { input: 1.0, output: 3.0 },
  'openai-compat': { input: 1.5, output: 4.5 },
  default: { input: 1.0, output: 3.0 },
};

export function estimateUsdCost(providerId: string, inputTokens: number, outputTokens: number): number {
  const rate = MODEL_PRICING_PER_1M_USD[providerId] || MODEL_PRICING_PER_1M_USD.default!;
  const usd = (Math.max(0, inputTokens) / 1_000_000) * rate.input + (Math.max(0, outputTokens) / 1_000_000) * rate.output;
  return Number(usd.toFixed(4));
}

/**
 * Estimates tokens for mixed CJK/English text (~3.2 chars/token) when a provider
 * does not return native token usage fields.
 */
export function estimateTokensFromChars(chars: number): number {
  const n = Math.max(0, Number(chars) || 0);
  return n === 0 ? 0 : Math.ceil(n / 3.2);
}

export function computePercentile(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1));
  return Math.round(sorted[rank]!);
}

export interface RecordTurnTelemetryInput {
  sessionId: string | null;
  messageId?: string | null;
  agentId: string;
  providerId: string;
  model?: string;
  debatePreset?: string;
  ok: boolean;
  durationMs: number;
  promptChars: number;
  replyChars: number;
  contextMode?: string;
  contextChars?: number;
  estimatedFullChars?: number;
  nativeInputTokens?: number | null;
  nativeOutputTokens?: number | null;
  errorCode?: string | null;
  verifyPassed?: boolean | null;
}

/**
 * Records authentic turn telemetry into both `turn_telemetry` (v3.1) and `telemetry_events` (v3.0 compat).
 */
export function recordTurnTelemetry(store: AgentBridgeStore, input: RecordTurnTelemetryInput): TurnTelemetry {
  const hasNative =
    typeof input.nativeInputTokens === 'number' &&
    input.nativeInputTokens >= 0 &&
    typeof input.nativeOutputTokens === 'number' &&
    input.nativeOutputTokens >= 0;

  const estInputTokens = hasNative ? Math.round(input.nativeInputTokens!) : estimateTokensFromChars(input.promptChars);
  const estOutputTokens = hasNative ? Math.round(input.nativeOutputTokens!) : estimateTokensFromChars(input.replyChars);
  const contextChars = Math.max(0, input.contextChars ?? 0);
  const estimatedFullChars = Math.max(contextChars, input.estimatedFullChars ?? contextChars);
  const contextSavedChars = Math.max(0, estimatedFullChars - contextChars);

  // Maintain v3.0 telemetry_events table for backward compatibility
  store.addTelemetry({
    sessionId: input.sessionId,
    agentId: input.agentId,
    providerId: input.providerId,
    ok: input.ok,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    contextMode: input.contextMode || 'empty',
    contextChars,
    estimatedFullChars,
    inputTokens: estInputTokens,
    outputTokens: estOutputTokens,
    errorCode: input.ok ? null : input.errorCode || 'error',
  });

  const saved = store.addTurnTelemetry({
    sessionId: input.sessionId,
    messageId: input.messageId ?? null,
    agentId: input.agentId,
    providerId: input.providerId,
    model: input.model || '',
    debatePreset: input.debatePreset || 'balanced',
    durationMs: Math.max(0, Math.round(input.durationMs)),
    promptChars: Math.max(0, Math.round(input.promptChars)),
    replyChars: Math.max(0, Math.round(input.replyChars)),
    estInputTokens,
    estOutputTokens,
    estimated: !hasNative,
    contextSavedChars,
    verifyPassed: input.verifyPassed ?? null,
  });

  // M41: Auto-capture DLP-redacted Replay Snapshot & feed Bandit on turn outcome
  if (input.sessionId) {
    try {
      const estCost = Number((((estInputTokens + estOutputTokens) / 1_000_000) * 3).toFixed(6));
      const existing = store.replay.listBySession(input.sessionId, 1);
      store.replay.capture({
        sessionId: input.sessionId,
        turnIndex: (existing[0]?.turnIndex ?? 0) + 1,
        agentId: input.agentId,
        modelId: input.model || input.providerId,
        promptText: `turn:${input.agentId}:${input.providerId}`,
        outputText: input.ok ? `ok(chars=${input.replyChars})` : `error:${input.errorCode || 'failed'}`,
        verifyOk: input.verifyPassed ?? (input.ok ? null : false),
        estimatedUsd: estCost,
        durationMs: Math.max(0, Math.round(input.durationMs)),
      });
      if (!input.ok) {
        store.bandit.recordFeedback({
          armId: input.providerId,
          taskClass: 'general',
          reward: 0,
          costUsd: estCost,
          latencyMs: Math.max(0, Math.round(input.durationMs)),
        });
      }
    } catch {}
  }

  return saved;
}

/**
 * Evaluates a session's cumulative duration, estimated tokens, and consecutive failures
 * against its configured `budgetPolicy`. Checked before every orchestrated turn.
 */
export function evaluateSessionBudget(store: AgentBridgeStore, sess: Session): BudgetEvaluation {
  const limits: BudgetPolicy = {
    ...DEFAULT_BUDGET_POLICY,
    ...(sess.budgetPolicy || {}),
  };

  const turns = store.listTurnTelemetry({ sessionId: sess.id, limit: 500 });
  const totalDurationMs = turns.reduce((acc, t) => acc + t.durationMs, 0);
  const totalDurationSec = Math.round(totalDurationMs / 1000);
  const totalTokens = turns.reduce((acc, t) => acc + t.estInputTokens + t.estOutputTokens, 0);
  const estimatedUsd = Number(
    turns.reduce((acc, t) => acc + estimateUsdCost(t.providerId, t.estInputTokens, t.estOutputTokens), 0).toFixed(4)
  );
  const maxUsd = limits.maxEstimatedUsd ?? DEFAULT_BUDGET_POLICY.maxEstimatedUsd;
  const usdUsagePct = maxUsd > 0 ? Math.min(999, Math.round((estimatedUsd / maxUsd) * 100)) : 0;
  const consecutiveErrors = sess.consecutiveErrors || 0;

  const exceededReasons: string[] = [];
  if (totalDurationSec >= limits.maxTotalDurationSec) {
    exceededReasons.push(`累计耗时 ${totalDurationSec}s 达到上限 ${limits.maxTotalDurationSec}s`);
  }
  if (totalTokens >= limits.maxEstimatedTokens) {
    exceededReasons.push(`累计估算 Token ${totalTokens.toLocaleString()} 达到上限 ${limits.maxEstimatedTokens.toLocaleString()}`);
  }
  if (estimatedUsd >= maxUsd) {
    exceededReasons.push(`累计估算成本 $${estimatedUsd.toFixed(4)} 达到 USD 熔断上限 $${maxUsd.toFixed(2)}`);
  }
  if (consecutiveErrors >= limits.maxConsecutiveFailures) {
    exceededReasons.push(`连续失败 ${consecutiveErrors} 次达到熔断上限 ${limits.maxConsecutiveFailures} 次`);
  }

  return {
    ok: exceededReasons.length === 0,
    exceededReasons,
    usage: {
      totalDurationSec,
      totalTokens,
      estimatedUsd,
      usdUsagePct,
      consecutiveErrors,
      turnCount: turns.length,
    },
    limits,
  };
}

/**
 * Extends v3.0 collaboration metrics with v3.1 per-preset and per-provider analytics:
 * First-Pass Verification Rate, P50/P95 latency, context savings, and token usage.
 */
export function buildEnhancedCollaborationMetrics(store: AgentBridgeStore) {
  const base = store.buildCollaborationMetrics();
  const sessions = store.listSessions();
  const turnTel = store.listTurnTelemetry({ limit: 2000 });

  // Compute per-session first verification outcome (true/false/null)
  const firstVerifyBySession = new Map<string, boolean>();
  for (const s of sessions) {
    const runs = store.listVerificationRuns(s.id, 20);
    if (runs.length > 0) {
      firstVerifyBySession.set(s.id, Boolean(runs[0]!.ok));
    }
  }

  const totalVerifiedSessions = firstVerifyBySession.size;
  const totalFirstPassSessions = Array.from(firstVerifyBySession.values()).filter(Boolean).length;
  const overallFirstPassVerifyRate =
    totalVerifiedSessions > 0 ? Math.round((totalFirstPassSessions / totalVerifiedSessions) * 100) : null;

  const allDurations = turnTel.map((t) => t.durationMs).filter((d) => d > 0);
  const overallP50 = computePercentile(allDurations, 50);
  const overallP95 = computePercentile(allDurations, 95);
  const totalEstimatedTokens = turnTel.reduce((acc, t) => acc + t.estInputTokens + t.estOutputTokens, 0);

  // Group by debatePreset
  const presetKeys = new Set<string>();
  for (const s of sessions) presetKeys.add(s.debatePreset);
  for (const t of turnTel) presetKeys.add(t.debatePreset);

  const byPreset: PresetMetricsRow[] = Array.from(presetKeys).map((preset) => {
    const pSessions = sessions.filter((s) => s.debatePreset === preset);
    const pCompleted = pSessions.filter((s) => s.status === 'completed');
    const pTurns = turnTel.filter((t) => t.debatePreset === preset);
    const durations = pTurns.map((t) => t.durationMs).filter((d) => d > 0);

    const verifiedList = pSessions
      .map((s) => firstVerifyBySession.get(s.id))
      .filter((v): v is boolean => typeof v === 'boolean');
    const firstPassRate =
      verifiedList.length > 0 ? Math.round((verifiedList.filter(Boolean).length / verifiedList.length) * 100) : null;

    const totalSaved = pTurns.reduce((a, t) => a + t.contextSavedChars, 0);
    const totalFull = pTurns.reduce((a, t) => a + t.promptChars + t.contextSavedChars, 0);
    const totalTokens = pTurns.reduce((a, t) => a + t.estInputTokens + t.estOutputTokens, 0);

    return {
      debatePreset: preset,
      sessions: pSessions.length,
      completedSessions: pCompleted.length,
      turns: pTurns.length,
      firstPassVerifyRate: firstPassRate,
      avgRoundsToComplete:
        pCompleted.length > 0
          ? Number((pCompleted.reduce((a, s) => a + s.currentRound, 0) / pCompleted.length).toFixed(1))
          : 0,
      p50LatencyMs: computePercentile(durations, 50),
      p95LatencyMs: computePercentile(durations, 95),
      contextSavingPct: totalFull > 0 ? Math.round((totalSaved / totalFull) * 100) : 0,
      totalTokens,
      estimatedTurns: pTurns.filter((t) => t.estimated).length,
    };
  });

  // Group by providerId
  const providerKeys = new Set<string>();
  for (const ag of base.agents) providerKeys.add(ag.providerId);
  for (const t of turnTel) providerKeys.add(t.providerId);

  const byProvider: ProviderMetricsRow[] = Array.from(providerKeys).map((providerId) => {
    const pTurns = turnTel.filter((t) => t.providerId === providerId);
    const matchingAgents = base.agents.filter((a) => a.providerId === providerId);
    const turns = Math.max(
      pTurns.length,
      matchingAgents.reduce((acc, a) => acc + a.turns, 0)
    );
    const failedTurns = matchingAgents.reduce((acc, a) => acc + a.failedTurns, 0);
    const totalAttempts = turns + failedTurns;
    const durations = pTurns.map((t) => t.durationMs).filter((d) => d > 0);
    const totalSaved = pTurns.reduce((a, t) => a + t.contextSavedChars, 0);
    const totalFull = pTurns.reduce((a, t) => a + t.promptChars + t.contextSavedChars, 0);
    const totalTokens = pTurns.reduce((a, t) => a + t.estInputTokens + t.estOutputTokens, 0);

    const verifiedTurns = pTurns.filter((t) => typeof t.verifyPassed === 'boolean');
    const passAt1Rate =
      verifiedTurns.length > 0
        ? Math.round((verifiedTurns.filter((t) => t.verifyPassed).length / verifiedTurns.length) * 100)
        : null;
    const avgTokensPerTurn = turns > 0 ? Math.round(totalTokens / turns) : 0;
    const totalInput = pTurns.reduce((a, t) => a + t.estInputTokens, 0);
    const totalOutput = pTurns.reduce((a, t) => a + t.estOutputTokens, 0);
    const estimatedUsd = estimateUsdCost(providerId, totalInput, totalOutput);

    return {
      providerId,
      turns,
      failedTurns,
      successRate: totalAttempts > 0 ? Math.round((turns / totalAttempts) * 100) : 100,
      passAt1Rate,
      avgTokensPerTurn,
      estimatedUsd,
      paretoOptimal: false,
      p50LatencyMs: computePercentile(durations, 50),
      p95LatencyMs: computePercentile(durations, 95),
      contextSavingPct: totalFull > 0 ? Math.round((totalSaved / totalFull) * 100) : 0,
      totalTokens,
      estimatedTurns: pTurns.filter((t) => t.estimated).length,
    };
  });

  // Compute Pareto frontier: a provider is Pareto-optimal if no other active provider
  // has BOTH strictly higher quality (passAt1Rate ?? successRate) AND lower-or-equal avgTokensPerTurn
  // (or equal quality AND strictly lower avgTokensPerTurn).
  const activeProviders = byProvider.filter((r) => r.turns > 0);
  for (const candidate of activeProviders) {
    const qA = candidate.passAt1Rate ?? candidate.successRate;
    const cA = candidate.avgTokensPerTurn || Number.MAX_SAFE_INTEGER;
    const dominated = activeProviders.some((other) => {
      if (other.providerId === candidate.providerId) return false;
      const qB = other.passAt1Rate ?? other.successRate;
      const cB = other.avgTokensPerTurn || Number.MAX_SAFE_INTEGER;
      return qB >= qA && cB <= cA && (qB > qA || cB < cA);
    });
    candidate.paretoOptimal = !dominated;
  }

  // v3.2 Unit Repair Cost & Circuit-Breaker Benchmarks
  const deliveries = store.listDeliveryRecords({ limit: 500 });
  const greenDeliveries = deliveries.filter((d) => d.verified);
  const tokensBySession = new Map<string, number>();
  for (const t of turnTel) {
    if (!t.sessionId) continue;
    tokensBySession.set(t.sessionId, (tokensBySession.get(t.sessionId) || 0) + t.estInputTokens + t.estOutputTokens);
  }
  const greenSessionTokenSamples = greenDeliveries
    .map((d) => tokensBySession.get(d.sessionId) || 0)
    .filter((tok) => tok > 0);
  const avgTokensPerGreenDelivery =
    greenSessionTokenSamples.length > 0
      ? Math.round(greenSessionTokenSamples.reduce((a, b) => a + b, 0) / greenSessionTokenSamples.length)
      : null;

  const traces = store.listTraces(500);
  const circuitBreakerIntercepts = traces.filter((tr) =>
    /熔断|budget|circuit|重复报错/i.test(tr.summary || '')
  ).length;

  // v3.3 Comparative A/B & ROI Benchmarks
  const sessionById = new Map(sessions.map((s) => [s.id, s]));
  const avgOrNull = (arr: number[]) =>
    arr.length > 0 ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null;

  const silentOnGreenTokens: number[] = [];
  const silentOffGreenTokens: number[] = [];
  for (const d of greenDeliveries) {
    const tok = tokensBySession.get(d.sessionId) || 0;
    if (tok <= 0) continue;
    const sess = sessionById.get(d.sessionId);
    if (sess?.silentContract) silentOnGreenTokens.push(tok);
    else silentOffGreenTokens.push(tok);
  }

  const pitfalls = store.listPitfallEntries(undefined, 200);
  const pitfallTotalHits = pitfalls.reduce((acc, p) => acc + (p.hitCount || 0), 0);

  const visualRuns = store.listAllVisualVerifyRuns(500);
  const visualFailedRuns = visualRuns.filter((v) => !v.ok).length;
  const visualDiffRegressions = visualRuns.filter(
    (v) => typeof v.diffRatio === 'number' && v.diffRatio > 0.02
  ).length;

  const forkedSessions = sessions.filter((s) => Boolean(s.forkedFromSessionId));
  const standardSessions = sessions.filter((s) => !s.forkedFromSessionId);
  const forkedCompletionRate =
    forkedSessions.length > 0
      ? Math.round((forkedSessions.filter((s) => s.status === 'completed').length / forkedSessions.length) * 100)
      : null;
  const standardCompletionRate =
    standardSessions.length > 0
      ? Math.round((standardSessions.filter((s) => s.status === 'completed').length / standardSessions.length) * 100)
      : null;

  const comparisons = {
    silentContract: {
      onSessions: sessions.filter((s) => s.silentContract).length,
      offSessions: sessions.filter((s) => !s.silentContract).length,
      onAvgTokensPerGreenDelivery: avgOrNull(silentOnGreenTokens),
      offAvgTokensPerGreenDelivery: avgOrNull(silentOffGreenTokens),
    },
    pitfalls: {
      entryCount: pitfalls.length,
      totalHits: pitfallTotalHits,
      firstPassVerifyRate: overallFirstPassVerifyRate,
    },
    visualVerify: {
      totalRuns: visualRuns.length,
      passedRuns: visualRuns.length - visualFailedRuns,
      failedRuns: visualFailedRuns,
      diffRegressions: visualDiffRegressions,
    },
    forkReplay: {
      forkedSessions: forkedSessions.length,
      forkedCompletionRate,
      standardSessions: standardSessions.length,
      standardCompletionRate,
    },
  };

  return {
    ...base,
    summary: {
      ...base.summary,
      firstPassVerifyRate: overallFirstPassVerifyRate,
      p50LatencyMs: overallP50,
      p95LatencyMs: overallP95,
      totalEstimatedTokens,
      greenDeliveriesCount: greenDeliveries.length,
      avgTokensPerGreenDelivery,
      circuitBreakerIntercepts,
    },
    comparisons,
    byPreset,
    byProvider,
  };
}

export function buildProviderParetoBenchmarks(store: AgentBridgeStore) {
  const metrics = buildEnhancedCollaborationMetrics(store);
  const providers = [...metrics.byProvider].sort((a, b) => {
    if (a.paretoOptimal !== b.paretoOptimal) return a.paretoOptimal ? -1 : 1;
    return (b.passAt1Rate ?? b.successRate) - (a.passAt1Rate ?? a.successRate);
  });
  const totalEstimatedUsd = Number(metrics.byProvider.reduce((acc, p) => acc + p.estimatedUsd, 0).toFixed(4));
  return {
    generatedAt: new Date().toISOString(),
    paretoFrontier: providers.filter((p) => p.paretoOptimal).map((p) => p.providerId),
    providers,
    summary: {
      firstPassVerifyRate: metrics.summary.firstPassVerifyRate,
      p50LatencyMs: metrics.summary.p50LatencyMs,
      p95LatencyMs: metrics.summary.p95LatencyMs,
      avgTokensPerGreenDelivery: metrics.summary.avgTokensPerGreenDelivery,
      totalEstimatedUsd,
    },
  };
}

export function recommendParetoProvider(store: AgentBridgeStore, candidateIds?: string[]) {
  const bench = buildProviderParetoBenchmarks(store);
  const filterSet =
    Array.isArray(candidateIds) && candidateIds.length > 0 ? new Set(candidateIds.map((c) => c.trim())) : null;
  const pool = bench.providers.filter((p) => p.turns > 0 && (!filterSet || filterSet.has(p.providerId)));
  if (pool.length === 0) {
    const fallback = candidateIds?.[0] || 'gemini';
    return {
      recommendedProviderId: fallback,
      reason: '暂无足够历史遥测样本，回退默认 Provider',
      candidates: [],
    };
  }
  const ranked = [...pool].sort((a, b) => {
    if (a.paretoOptimal !== b.paretoOptimal) return a.paretoOptimal ? -1 : 1;
    const qDiff = (b.passAt1Rate ?? b.successRate) - (a.passAt1Rate ?? a.successRate);
    if (qDiff !== 0) return qDiff;
    return a.avgTokensPerTurn - b.avgTokensPerTurn;
  });
  const top = ranked[0]!;
  return {
    recommendedProviderId: top.providerId,
    reason: `${top.paretoOptimal ? 'Pareto 最优' : '综合最优'} · 质量 ${top.passAt1Rate ?? top.successRate}% · 单轮 ${top.avgTokensPerTurn} tok · $${top.estimatedUsd}`,
    candidates: ranked,
  };
}

export function buildCostAttribution(store: AgentBridgeStore) {
  const sessions = store.listSessions();
  const sessionMap = new Map(sessions.map((s) => [s.id, s]));
  const turns = store.listTurnTelemetry({ limit: 5000 });

  const byWorkspaceMap = new Map<string, { workspaceDir: string; turns: number; tokens: number; estimatedUsd: number }>();
  const bySessionMap = new Map<string, { sessionId: string; title: string; turns: number; tokens: number; estimatedUsd: number }>();
  const byProviderMap = new Map<string, { providerId: string; turns: number; tokens: number; estimatedUsd: number }>();

  let totalEstimatedUsd = 0;
  let totalTokens = 0;

  for (const t of turns) {
    const tokens = t.estInputTokens + t.estOutputTokens;
    const usd = estimateUsdCost(t.providerId, t.estInputTokens, t.estOutputTokens);
    totalTokens += tokens;
    totalEstimatedUsd += usd;

    const sess = t.sessionId ? sessionMap.get(t.sessionId) : undefined;
    const ws = sess?.workspaceDir || '(unassigned)';
    const wsRow = byWorkspaceMap.get(ws) || { workspaceDir: ws, turns: 0, tokens: 0, estimatedUsd: 0 };
    wsRow.turns += 1;
    wsRow.tokens += tokens;
    wsRow.estimatedUsd = Number((wsRow.estimatedUsd + usd).toFixed(4));
    byWorkspaceMap.set(ws, wsRow);

    if (t.sessionId) {
      const sRow = bySessionMap.get(t.sessionId) || {
        sessionId: t.sessionId,
        title: sess?.title || t.sessionId,
        turns: 0,
        tokens: 0,
        estimatedUsd: 0,
      };
      sRow.turns += 1;
      sRow.tokens += tokens;
      sRow.estimatedUsd = Number((sRow.estimatedUsd + usd).toFixed(4));
      bySessionMap.set(t.sessionId, sRow);
    }

    const pRow = byProviderMap.get(t.providerId) || { providerId: t.providerId, turns: 0, tokens: 0, estimatedUsd: 0 };
    pRow.turns += 1;
    pRow.tokens += tokens;
    pRow.estimatedUsd = Number((pRow.estimatedUsd + usd).toFixed(4));
    byProviderMap.set(t.providerId, pRow);
  }

  return {
    generatedAt: new Date().toISOString(),
    totalTurns: turns.length,
    totalTokens,
    totalEstimatedUsd: Number(totalEstimatedUsd.toFixed(4)),
    byWorkspace: Array.from(byWorkspaceMap.values()).sort((a, b) => b.estimatedUsd - a.estimatedUsd),
    bySession: Array.from(bySessionMap.values()).sort((a, b) => b.estimatedUsd - a.estimatedUsd).slice(0, 50),
    byProvider: Array.from(byProviderMap.values()).sort((a, b) => b.estimatedUsd - a.estimatedUsd),
  };
}

export interface DailyCostTrendPoint {
  date: string;
  turns: number;
  tokens: number;
  estimatedUsd: number;
  avgLatencyMs: number;
  firstPassVerifyRate: number | null;
  anomaly: boolean;
}

export interface CostTrendsReport {
  generatedAt: string;
  days: number;
  thresholdUsd: number;
  series: DailyCostTrendPoint[];
  summary: {
    totalTurns: number;
    totalTokens: number;
    totalEstimatedUsd: number;
    avgDailyUsd: number;
    maxDailyUsd: number;
    anomalyDays: number;
  };
}

/**
 * v4.0 FinOps Multi-Day Cost & Latency Trend Aggregation with Anomaly Flagging.
 */
export function buildCostTrends(
  store: AgentBridgeStore,
  opts: { days?: number; dailyUsdThreshold?: number } = {}
): CostTrendsReport {
  const days = Math.min(Math.max(Math.round(opts.days ?? 14) || 14, 1), 90);
  const thresholdUsd = Math.max(0.0001, Number(opts.dailyUsdThreshold ?? 2.0) || 2.0);
  const now = new Date();
  const buckets = new Map<
    string,
    {
      date: string;
      turns: number;
      tokens: number;
      estimatedUsd: number;
      latencySum: number;
      verifyTotal: number;
      verifyPass: number;
    }
  >();

  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    buckets.set(key, {
      date: key,
      turns: 0,
      tokens: 0,
      estimatedUsd: 0,
      latencySum: 0,
      verifyTotal: 0,
      verifyPass: 0,
    });
  }

  const turns = store.listTurnTelemetry({ limit: 5000 });
  for (const t of turns) {
    const key = String(t.createdAt || '').slice(0, 10);
    const bucket = buckets.get(key);
    if (!bucket) continue;
    bucket.turns += 1;
    bucket.tokens += t.estInputTokens + t.estOutputTokens;
    bucket.estimatedUsd += estimateUsdCost(t.providerId, t.estInputTokens, t.estOutputTokens);
    bucket.latencySum += t.durationMs || 0;
    if (t.verifyPassed !== null) {
      bucket.verifyTotal += 1;
      if (t.verifyPassed) bucket.verifyPass += 1;
    }
  }

  const series: DailyCostTrendPoint[] = Array.from(buckets.values()).map((b) => {
    const usd = Number(b.estimatedUsd.toFixed(4));
    return {
      date: b.date,
      turns: b.turns,
      tokens: b.tokens,
      estimatedUsd: usd,
      avgLatencyMs: b.turns > 0 ? Math.round(b.latencySum / b.turns) : 0,
      firstPassVerifyRate: b.verifyTotal > 0 ? Math.round((b.verifyPass / b.verifyTotal) * 100) : null,
      anomaly: usd > thresholdUsd,
    };
  });

  const totalTurns = series.reduce((a, b) => a + b.turns, 0);
  const totalTokens = series.reduce((a, b) => a + b.tokens, 0);
  const totalEstimatedUsd = Number(series.reduce((a, b) => a + b.estimatedUsd, 0).toFixed(4));
  const maxDailyUsd = series.reduce((m, b) => Math.max(m, b.estimatedUsd), 0);
  const anomalyDays = series.filter((b) => b.anomaly).length;

  return {
    generatedAt: now.toISOString(),
    days,
    thresholdUsd,
    series,
    summary: {
      totalTurns,
      totalTokens,
      totalEstimatedUsd,
      avgDailyUsd: Number((totalEstimatedUsd / days).toFixed(4)),
      maxDailyUsd: Number(maxDailyUsd.toFixed(4)),
      anomalyDays,
    },
  };
}

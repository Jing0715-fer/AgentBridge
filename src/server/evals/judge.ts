import type { HubConfig } from '../../shared/schemas.js';
import { executeVerificationCommand } from '../orchestrator/verification-gate.js';
import type { ModelPoolRouter } from '../providers/pool-router.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AgentProvider } from '../providers/types.js';
import type { AgentBridgeStore } from '../storage/db.js';
import type { EvalCaseAssertions, EvalRubricDimension } from '../storage/db-evals.js';
import { estimateUsdCost } from '../telemetry/metrics-budget.js';

export interface AssertionOutcome {
  kind: string;
  ok: boolean;
  detail: string;
}

export interface DeterministicEvalResult {
  passed: boolean;
  score: number;
  assertions: AssertionOutcome[];
}

function tryExtractJsonObject(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*\r?\n([\s\S]*?)```/i);
  const candidates = [fenced?.[1], text.trim()];
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      const brace = raw.match(/\{[\s\S]*\}/);
      if (brace) {
        try {
          const parsed = JSON.parse(brace[0]);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {}
      }
    }
  }
  return null;
}

export async function evaluateDeterministicAssertions(opts: {
  output: string;
  assertions?: EvalCaseAssertions;
  cwd: string;
  config: HubConfig;
  latencyMs: number;
  estimatedUsd: number;
}): Promise<DeterministicEvalResult> {
  const a = opts.assertions || {};
  const outcomes: AssertionOutcome[] = [];
  for (const p of a.regexMatch || []) {
    try {
      const ok = new RegExp(p, 'im').test(opts.output);
      outcomes.push({ kind: 'regexMatch', ok, detail: ok ? `命中 /${p}/` : `未命中 /${p}/` });
    } catch {
      outcomes.push({ kind: 'regexMatch', ok: false, detail: `正则无效: ${p}` });
    }
  }
  for (const p of a.regexForbid || []) {
    try {
      const hit = new RegExp(p, 'im').test(opts.output);
      outcomes.push({ kind: 'regexForbid', ok: !hit, detail: !hit ? `未命中禁用 /${p}/` : `命中禁用 /${p}/` });
    } catch {
      outcomes.push({ kind: 'regexForbid', ok: false, detail: `禁用正则无效: ${p}` });
    }
  }

  if (a.jsonKeys && a.jsonKeys.length > 0) {
    const obj = tryExtractJsonObject(opts.output);
    if (!obj) {
      outcomes.push({ kind: 'jsonKeys', ok: false, detail: '输出未包含合法 JSON 对象' });
    } else {
      const missing = a.jsonKeys.filter((k) => !(k in obj));
      outcomes.push({
        kind: 'jsonKeys',
        ok: missing.length === 0,
        detail: missing.length === 0 ? `JSON 键完整 (${a.jsonKeys.join(', ')})` : `缺少 JSON 键: ${missing.join(', ')}`,
      });
    }
  }

  if (typeof a.maxLatencyMs === 'number' && a.maxLatencyMs > 0) {
    const ok = opts.latencyMs <= a.maxLatencyMs;
    outcomes.push({
      kind: 'maxLatencyMs',
      ok,
      detail: `${opts.latencyMs}ms ${ok ? '<=' : '>'} ${a.maxLatencyMs}ms`,
    });
  }

  if (typeof a.maxUsd === 'number' && a.maxUsd >= 0) {
    const ok = opts.estimatedUsd <= a.maxUsd;
    outcomes.push({
      kind: 'maxUsd',
      ok,
      detail: `$${opts.estimatedUsd.toFixed(4)} ${ok ? '<=' : '>'} $${a.maxUsd.toFixed(4)}`,
    });
  }

  if (a.verifyCommand && a.verifyCommand.trim()) {
    const cmd = a.verifyCommand.trim();
    try {
      const vRun = await executeVerificationCommand({
        sessionId: 'eval-verify',
        command: cmd,
        cwd: opts.cwd,
        sessionWorkspaceDir: opts.cwd,
        config: opts.config,
        timeoutMs: 60_000,
      });
      outcomes.push({
        kind: 'verifyCommand',
        ok: vRun.ok,
        detail: vRun.ok
          ? `命令 \`${cmd}\` 验绿 (${vRun.durationMs}ms)`
          : `命令 \`${cmd}\` 失败 (exit ${vRun.exitCode})`,
      });
    } catch (err) {
      outcomes.push({
        kind: 'verifyCommand',
        ok: false,
        detail: `命令执行阻断: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (outcomes.length === 0) {
    const hasText = opts.output.trim().length > 0;
    return {
      passed: hasText,
      score: hasText ? 100 : 0,
      assertions: [{ kind: 'nonEmpty', ok: hasText, detail: hasText ? '非空输出' : '输出为空' }],
    };
  }

  const passedCount = outcomes.filter((o) => o.ok).length;
  const score = Number(((passedCount / outcomes.length) * 100).toFixed(1));
  return {
    passed: passedCount === outcomes.length,
    score,
    assertions: outcomes,
  };
}

export async function runLlmRubricJudge(opts: {
  prompt: string;
  output: string;
  rubric: EvalRubricDimension[];
  judgeProvider: AgentProvider;
  judgeModel?: string;
  cwd: string;
  config: HubConfig;
}): Promise<{
  score: number;
  dimensions: Array<{ id: string; score: number; reason: string }>;
  overallReason: string;
} | null> {
  if (!opts.rubric || opts.rubric.length === 0) return null;

  const rubricSpec = opts.rubric
    .map((r) => `- ${r.id} (${r.name}, 权重 ${r.weight}): ${r.criteria}`)
    .join('\n');

  const judgePrompt = [
    '你是严谨的工程评测裁判（LLM-as-a-Judge）。请严格按以下 Rubric 维度对候选回答打 1 到 5 分（整数），并仅返回合法 JSON：',
    '```json',
    '{"dimensions":[{"id":"...","score":5,"reason":"..."}],"overallReason":"..."}',
    '```',
    '',
    `【评测维度】\n${rubricSpec}`,
    '',
    `【原始题目】\n${opts.prompt.slice(0, 2000)}`,
    '',
    `【候选回答】\n${opts.output.slice(0, 4000)}`,
  ].join('\n');

  try {
    const res = await opts.judgeProvider.runTurn({
      prompt: judgePrompt,
      cwd: opts.cwd,
      config: opts.config,
      permissionTier: 'read_only',
      model: opts.judgeModel || undefined,
      timeoutMs: 45_000,
    });
    if (!res.ok || !res.text.trim()) return null;
    const obj = tryExtractJsonObject(res.text);
    if (!obj || !Array.isArray(obj.dimensions)) return null;

    const dims: Array<{ id: string; score: number; reason: string }> = [];
    const weightById = new Map(opts.rubric.map((r) => [r.id, Math.max(0.1, r.weight || 1)]));
    let weightedSum = 0;
    let totalWeight = 0;

    for (const d of obj.dimensions as Array<Record<string, unknown>>) {
      const id = String(d?.id || '').trim();
      const rawScore = Number(d?.score);
      if (!id || !Number.isFinite(rawScore)) continue;
      const clamped = Math.max(1, Math.min(5, rawScore));
      const w = weightById.get(id) ?? 1;
      dims.push({ id, score: clamped, reason: String(d?.reason || '').slice(0, 240) });
      weightedSum += ((clamped - 1) / 4) * 100 * w;
      totalWeight += w;
    }

    if (dims.length === 0 || totalWeight <= 0) return null;
    return {
      score: Number((weightedSum / totalWeight).toFixed(1)),
      dimensions: dims,
      overallReason: String(obj.overallReason || '').slice(0, 400),
    };
  } catch {
    return null;
  }
}

export interface ArenaAutoJudgeReport {
  arenaId: string;
  recommendedWinner: 'A' | 'B' | 'tie';
  scoreA: number;
  scoreB: number;
  breakdown: {
    branchA: { sessionId: string; verifyOk: boolean | null; rounds: number; totalUsd: number; avgMs: number; judgeScore: number | null };
    branchB: { sessionId: string; verifyOk: boolean | null; rounds: number; totalUsd: number; avgMs: number; judgeScore: number | null };
  };
  reasoning: string;
}

export async function autoJudgeArena(opts: {
  store: AgentBridgeStore;
  providers: ProviderRegistry;
  modelPool: ModelPoolRouter;
  arenaId: string;
  judgeProviderId?: string | null;
  judgeModel?: string | null;
}): Promise<ArenaAutoJudgeReport> {
  const arena = opts.store.listArenas().find((a) => a.id === opts.arenaId);
  if (!arena) throw new Error('竞技场记录不存在');

  const collectBranch = (sessionId: string) => {
    const sess = opts.store.getSession(sessionId);
    const verifs = opts.store.listVerificationRuns(sessionId, 5);
    const latestVer = verifs[0] ?? null;
    const turns = opts.store.listTurnTelemetry({ sessionId, limit: 100 });
    const totalUsd = Number(
      turns.reduce((acc, t) => acc + estimateUsdCost(t.providerId, t.estInputTokens, t.estOutputTokens), 0).toFixed(4)
    );
    const avgMs = turns.length > 0 ? Math.round(turns.reduce((a, t) => a + t.durationMs, 0) / turns.length) : 0;
    const msgs = opts.store.listMessages({ sessionId, limit: 30 });
    const lastReply =
      [...msgs].reverse().find((m) => m.senderId !== 'you')?.content ||
      (sess?.digest ? sess.digest.consensus.join('\n') : '');
    return {
      sessionId,
      verifyOk: latestVer ? latestVer.ok : null,
      rounds: sess?.currentRound ?? 0,
      totalUsd,
      avgMs,
      lastReply,
      completed: sess?.status === 'completed',
    };
  };

  const a = collectBranch(arena.branchASessionId);
  const b = collectBranch(arena.branchBSessionId);

  const baseScore = (x: typeof a, peer: typeof a) => {
    let s = 50;
    if (x.verifyOk === true) s += 30;
    else if (x.verifyOk === false) s -= 25;
    if (x.completed) s += 10;
    if (x.totalUsd < peer.totalUsd) s += 5;
    if (x.avgMs > 0 && peer.avgMs > 0 && x.avgMs < peer.avgMs) s += 5;
    return Math.max(0, Math.min(100, s));
  };

  let scoreA = baseScore(a, b);
  let scoreB = baseScore(b, a);
  let judgeScoreA: number | null = null;
  let judgeScoreB: number | null = null;
  let llmReason = '';

  const resolvedJudgeId =
    opts.judgeProviderId ||
    opts.modelPool.resolveEndpoint({ requiredCapabilities: ['reasoning'] }).providerId ||
    null;
  const judgeProv = resolvedJudgeId ? opts.providers.get(resolvedJudgeId) : null;

  if (judgeProv && (a.lastReply || b.lastReply)) {
    const cfg = opts.store.getConfig();
    const rubric: EvalRubricDimension[] = [
      { id: 'correctness', name: '工程正确性', weight: 0.6, criteria: '方案准确、无逻辑漏洞且可直接落地' },
      { id: 'clarity', name: '清晰与可执行性', weight: 0.4, criteria: '结构清晰、改动范围明确、风险说明完整' },
    ];
    const [ja, jb] = await Promise.all([
      runLlmRubricJudge({
        prompt: arena.goal || 'A/B 方案对比',
        output: a.lastReply || '(空)',
        rubric,
        judgeProvider: judgeProv,
        judgeModel: opts.judgeModel || undefined,
        cwd: cfg.writePolicy.defaultWorkspace || process.cwd(),
        config: cfg,
      }),
      runLlmRubricJudge({
        prompt: arena.goal || 'A/B 方案对比',
        output: b.lastReply || '(空)',
        rubric,
        judgeProvider: judgeProv,
        judgeModel: opts.judgeModel || undefined,
        cwd: cfg.writePolicy.defaultWorkspace || process.cwd(),
        config: cfg,
      }),
    ]);
    if (ja && jb) {
      judgeScoreA = ja.score;
      judgeScoreB = jb.score;
      scoreA = Number((scoreA * 0.5 + ja.score * 0.5).toFixed(1));
      scoreB = Number((scoreB * 0.5 + jb.score * 0.5).toFixed(1));
      llmReason = `LLM 裁判(${resolvedJudgeId}): A=${ja.score} (${ja.overallReason || 'ok'}) | B=${jb.score} (${jb.overallReason || 'ok'})`;
    }
  }

  const diff = scoreA - scoreB;
  const recommendedWinner: 'A' | 'B' | 'tie' = Math.abs(diff) < 3 ? 'tie' : diff > 0 ? 'A' : 'B';
  const reasoning = [
    `分支 A 综合分 ${scoreA} (验绿=${String(a.verifyOk)}, 轮次=${a.rounds}, 费用=$${a.totalUsd})`,
    `分支 B 综合分 ${scoreB} (验绿=${String(b.verifyOk)}, 轮次=${b.rounds}, 费用=$${b.totalUsd})`,
    llmReason,
  ]
    .filter(Boolean)
    .join('；');

  return {
    arenaId: arena.id,
    recommendedWinner,
    scoreA,
    scoreB,
    breakdown: {
      branchA: { sessionId: a.sessionId, verifyOk: a.verifyOk, rounds: a.rounds, totalUsd: a.totalUsd, avgMs: a.avgMs, judgeScore: judgeScoreA },
      branchB: { sessionId: b.sessionId, verifyOk: b.verifyOk, rounds: b.rounds, totalUsd: b.totalUsd, avgMs: b.avgMs, judgeScore: judgeScoreB },
    },
    reasoning,
  };
}

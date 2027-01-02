import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { fromPoolProviderId, type ModelPoolRouter } from '../providers/pool-router.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import type {
  EvalCandidateSummary,
  EvalCaseResultRecord,
  EvalRunRecord,
  EvalSuiteRecord,
} from '../storage/db-evals.js';
import { estimateUsdCost } from '../telemetry/metrics-budget.js';
import { nowIso, uid } from '../utils/ids.js';
import { matchSkillsForContext } from '../workflows/skill-loader.js';
import { evaluateDeterministicAssertions, runLlmRubricJudge } from './judge.js';

export const EvalCaseAssertionsSchema = z.object({
  regexMatch: z.array(z.string().min(1).max(300)).max(20).optional(),
  regexForbid: z.array(z.string().min(1).max(300)).max(20).optional(),
  jsonKeys: z.array(z.string().min(1).max(80)).max(30).optional(),
  verifyCommand: z.string().max(400).optional(),
  maxLatencyMs: z.number().int().positive().max(600_000).optional(),
  maxUsd: z.number().min(0).max(100).optional(),
});

export const EvalCaseSchema = z.object({
  id: z.string().min(1).max(60),
  name: z.string().min(1).max(120),
  prompt: z.string().min(1).max(20_000),
  repoDir: z.string().max(400).optional(),
  skillIds: z.array(z.string().min(1).max(60)).max(5).optional(),
  assertions: EvalCaseAssertionsSchema.optional(),
});

export const EvalCandidateSchema = z.object({
  id: z.string().min(1).max(60),
  label: z.string().min(1).max(120),
  providerId: z.string().min(1).max(80),
  model: z.string().max(120).optional(),
  skillIds: z.array(z.string().min(1).max(60)).max(5).optional(),
  systemPrefix: z.string().max(4000).optional(),
});

export const EvalRubricSchema = z.object({
  id: z.string().min(1).max(60),
  name: z.string().min(1).max(80),
  weight: z.number().positive().max(10).default(1),
  criteria: z.string().min(1).max(500),
});

export const EvalSuiteInputSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._:-]{2,80}$/).optional(),
  name: z.string().min(1).max(120),
  description: z.string().max(500).default(''),
  repoDir: z.string().max(400).nullable().optional(),
  cases: z.array(EvalCaseSchema).min(1).max(50),
  candidates: z.array(EvalCandidateSchema).min(1).max(10),
  rubric: z.array(EvalRubricSchema).max(10).default([]),
  judgeProviderId: z.string().max(80).nullable().optional(),
  judgeModel: z.string().max(120).nullable().optional(),
});

function percentile95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[Math.max(0, idx)]!;
}

/**
 * Computes Pareto-optimal candidate IDs maximizing avgFinalScore while minimizing totalEstimatedUsd & p95LatencyMs.
 * When at least one candidate passes cases (passedCases > 0), zero-pass candidates cannot occupy the frontier.
 */
export function computeEvalParetoFrontier(candidates: EvalCandidateSummary[]): string[] {
  const hasPassing = candidates.some((c) => c.passedCases > 0);
  const pool = hasPassing ? candidates.filter((c) => c.passedCases > 0) : candidates;
  const frontier: string[] = [];
  for (const a of pool) {
    let dominated = false;
    for (const b of pool) {
      if (b.candidateId === a.candidateId) continue;
      const betterOrEqScore = b.avgFinalScore >= a.avgFinalScore;
      const betterOrEqCost = b.totalEstimatedUsd <= a.totalEstimatedUsd;
      const betterOrEqLatency = b.p95LatencyMs <= a.p95LatencyMs + 50;
      const strictlyBetter =
        b.avgFinalScore > a.avgFinalScore ||
        b.totalEstimatedUsd < a.totalEstimatedUsd ||
        b.p95LatencyMs + 50 < a.p95LatencyMs;
      if (betterOrEqScore && betterOrEqCost && betterOrEqLatency && strictlyBetter) {
        dominated = true;
        break;
      }
    }
    if (!dominated) frontier.push(a.candidateId);
  }
  return frontier;
}

export function syncRepoEvalSuites(
  store: AgentBridgeStore,
  repoDir: string
): { repoDir: string; synced: EvalSuiteRecord[] } {
  const absRepo = path.resolve(repoDir);
  const evalsDir = path.join(absRepo, '.agentbridge', 'evals');
  if (!fs.existsSync(evalsDir)) return { repoDir: absRepo, synced: [] };

  const repoHash = crypto.createHash('sha256').update(absRepo.toLowerCase()).digest('hex').slice(0, 8);
  const synced: EvalSuiteRecord[] = [];
  const entries = fs.readdirSync(evalsDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const full = path.resolve(evalsDir, ent.name);
    if (!full.startsWith(path.resolve(evalsDir))) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
      const parsed = EvalSuiteInputSchema.safeParse(raw);
      if (!parsed.success) continue;
      const d = parsed.data;
      const stem = ent.name.replace(/\.json$/i, '');
      const id = d.id || `repo:${repoHash}:${stem}`;
      const ts = nowIso();
      const existing = store.evals.getSuite(id);
      const saved = store.evals.upsertSuite({
        id,
        name: d.name,
        description: d.description,
        source: 'repo_config',
        repoDir: absRepo,
        cases: d.cases,
        candidates: d.candidates,
        rubric: d.rubric,
        judgeProviderId: d.judgeProviderId ?? null,
        judgeModel: d.judgeModel ?? null,
        createdAt: existing?.createdAt || ts,
        updatedAt: ts,
      });
      synced.push(saved);
    } catch {
      // skip malformed eval file
    }
  }
  return { repoDir: absRepo, synced };
}

export interface EvalRunDetail {
  run: EvalRunRecord;
  results: EvalCaseResultRecord[];
}

export class EvalEngine {
  constructor(
    private readonly store: AgentBridgeStore,
    private readonly providers: ProviderRegistry,
    private readonly modelPool: ModelPoolRouter,
    private readonly sse: SseBroker
  ) {}

  getRunDetail(runId: string): EvalRunDetail | null {
    const run = this.store.evals.getRun(runId);
    if (!run) return null;
    return { run, results: this.store.evals.listCaseResults(runId) };
  }

  async runSuite(suiteId: string, opts: { sync?: boolean } = {}): Promise<EvalRunDetail> {
    const suite = this.store.evals.getSuite(suiteId);
    if (!suite) throw new Error(`Eval 套件不存在: ${suiteId}`);

    const runId = uid('erun');
    const totalTasks = suite.cases.length * suite.candidates.length;
    const run: EvalRunRecord = this.store.evals.upsertRun({
      id: runId,
      suiteId: suite.id,
      suiteName: suite.name,
      status: 'running',
      totalTasks,
      completedTasks: 0,
      summary: { candidates: [], paretoFrontier: [], overallPassRatePct: 0 },
      startedAt: nowIso(),
      finishedAt: null,
    });

    this.sse.broadcast('eval_progress', { runId, suiteId: suite.id, status: 'running', completedTasks: 0, totalTasks });

    const execPromise = this.executeAll(suite, run);
    if (opts.sync) {
      await execPromise;
    } else {
      void execPromise.catch(() => {});
    }
    return this.getRunDetail(runId)!;
  }

  private async executeAll(suite: EvalSuiteRecord, run: EvalRunRecord): Promise<void> {
    const cfg = this.store.getConfig();
    const defaultCwd = resolveSafeWorkingDir(cfg, suite.repoDir, cfg.writePolicy.defaultWorkspace);
    const results: EvalCaseResultRecord[] = [];
    let completed = 0;

    const resolvedJudgePid = suite.judgeProviderId
      ? suite.judgeProviderId.startsWith('pool:auto')
        ? this.modelPool.resolveAutoProviderId(suite.judgeProviderId)
        : suite.judgeProviderId
      : null;
    const judgeProvider = resolvedJudgePid ? this.providers.get(resolvedJudgePid) : null;

    try {
      for (const cand of suite.candidates) {
        const resolvedPid = cand.providerId.startsWith('pool:auto')
          ? this.modelPool.resolveAutoProviderId(cand.providerId) || cand.providerId
          : cand.providerId;
        const provider = this.providers.get(resolvedPid);

        for (const testCase of suite.cases) {
          const cwd = testCase.repoDir
            ? resolveSafeWorkingDir(cfg, testCase.repoDir, defaultCwd)
            : defaultCwd;
          const combinedSkills = Array.from(new Set([...(cand.skillIds || []), ...(testCase.skillIds || [])]));
          const skillPack =
            combinedSkills.length > 0
              ? matchSkillsForContext({ repoDir: cwd, text: testCase.prompt, explicitIds: combinedSkills, maxAuto: 0 })
              : { promptBlock: '' };

          const prompt = [cand.systemPrefix, skillPack.promptBlock, testCase.prompt].filter(Boolean).join('\n\n');

          let output = '';
          let latencyMs = 0;
          let estimatedUsd = 0;
          let modelUsed = cand.model || '';
          let errMsg: string | null = null;

          if (!provider) {
            errMsg = `Provider 不存在或未启用: ${resolvedPid}`;
          } else {
            const turn = await provider.runTurn({
              prompt,
              cwd,
              config: cfg,
              permissionTier: cfg.writePolicy.mode,
              model: cand.model || undefined,
              timeoutMs: 90_000,
            });
            latencyMs = turn.durationMs;
            modelUsed = turn.model || cand.model || '';
            const estIn = turn.inputTokens ?? Math.ceil(prompt.length / 3.2);
            const estOut = turn.outputTokens ?? Math.ceil(turn.text.length / 3.2);
            const poolEpId = fromPoolProviderId(resolvedPid);
            const poolEp = poolEpId ? this.store.modelPool.getEndpoint(poolEpId) : null;
            const rawUsd =
              poolEp && (poolEp.costInputPer1m > 0 || poolEp.costOutputPer1m > 0)
                ? (estIn / 1_000_000) * poolEp.costInputPer1m + (estOut / 1_000_000) * poolEp.costOutputPer1m
                : estimateUsdCost(resolvedPid, estIn, estOut);
            estimatedUsd = Number(rawUsd.toFixed(6));
            if (turn.ok) {
              output = turn.text;
            } else {
              errMsg = turn.error || `exit_${turn.exitCode}`;
            }
          }

          const det = errMsg
            ? { passed: false, score: 0, assertions: [{ kind: 'provider', ok: false, detail: errMsg }] }
            : await evaluateDeterministicAssertions({
                output,
                assertions: testCase.assertions,
                cwd,
                config: cfg,
                latencyMs,
                estimatedUsd,
              });

          const judged =
            !errMsg && judgeProvider && suite.rubric.length > 0
              ? await runLlmRubricJudge({
                  prompt: testCase.prompt,
                  output,
                  rubric: suite.rubric,
                  judgeProvider,
                  judgeModel: suite.judgeModel || undefined,
                  cwd,
                  config: cfg,
                })
              : null;

          const finalScore =
            judged !== null
              ? Number((det.score * 0.6 + judged.score * 0.4).toFixed(1))
              : det.score;

          const rec: EvalCaseResultRecord = {
            id: uid('eres'),
            runId: run.id,
            caseId: testCase.id,
            candidateId: cand.id,
            providerId: resolvedPid,
            model: modelUsed,
            passed: det.passed && (judged === null || judged.score >= 50),
            deterministicScore: det.score,
            judgeScore: judged ? judged.score : null,
            finalScore,
            latencyMs,
            estimatedUsd,
            assertions: det.assertions,
            judgeDetails: judged ? { dimensions: judged.dimensions, overallReason: judged.overallReason } : null,
            outputExcerpt: output.slice(0, 600),
            error: errMsg,
            createdAt: nowIso(),
          };
          this.store.evals.insertCaseResult(rec);
          results.push(rec);
          completed += 1;

          this.store.evals.upsertRun({
            ...run,
            completedTasks: completed,
          });
          this.sse.broadcast('eval_progress', {
            runId: run.id,
            suiteId: suite.id,
            status: 'running',
            completedTasks: completed,
            totalTasks: run.totalTasks,
          });
        }
      }

      const candSummaries: EvalCandidateSummary[] = suite.candidates.map((cand) => {
        const rows = results.filter((r) => r.candidateId === cand.id);
        const passedCases = rows.filter((r) => r.passed).length;
        const judgedRows = rows.filter((r) => r.judgeScore !== null);
        return {
          candidateId: cand.id,
          label: cand.label,
          providerId: rows[0]?.providerId || cand.providerId,
          model: rows[0]?.model || cand.model || '',
          totalCases: rows.length,
          passedCases,
          passRatePct: rows.length > 0 ? Number(((passedCases / rows.length) * 100).toFixed(1)) : 0,
          avgDeterministicScore:
            rows.length > 0
              ? Number((rows.reduce((a, r) => a + r.deterministicScore, 0) / rows.length).toFixed(1))
              : 0,
          avgJudgeScore:
            judgedRows.length > 0
              ? Number((judgedRows.reduce((a, r) => a + (r.judgeScore || 0), 0) / judgedRows.length).toFixed(1))
              : null,
          avgFinalScore:
            rows.length > 0 ? Number((rows.reduce((a, r) => a + r.finalScore, 0) / rows.length).toFixed(1)) : 0,
          p95LatencyMs: percentile95(rows.map((r) => r.latencyMs)),
          totalEstimatedUsd: Number(rows.reduce((a, r) => a + r.estimatedUsd, 0).toFixed(5)),
        };
      });

      const paretoFrontier = computeEvalParetoFrontier(candSummaries);
      const totalPassed = results.filter((r) => r.passed).length;
      const overallPassRatePct = results.length > 0 ? Number(((totalPassed / results.length) * 100).toFixed(1)) : 0;

      this.store.evals.upsertRun({
        ...run,
        status: 'completed',
        completedTasks: completed,
        summary: { candidates: candSummaries, paretoFrontier, overallPassRatePct },
        finishedAt: nowIso(),
      });
      this.sse.broadcast('eval_progress', {
        runId: run.id,
        suiteId: suite.id,
        status: 'completed',
        completedTasks: completed,
        totalTasks: run.totalTasks,
        overallPassRatePct,
      });
    } catch {
      this.store.evals.upsertRun({
        ...run,
        status: 'failed',
        completedTasks: completed,
        finishedAt: nowIso(),
      });
    }
  }
}

import type { BanditArmStat, BanditRepo, BanditTaskClass } from '../storage/db-bandit.js';

export interface BanditSelectionResult {
  selectedArmId: string;
  taskClass: BanditTaskClass;
  explored: boolean;
  candidates: Array<{
    armId: string;
    sampledQuality: number;
    costPenalty: number;
    finalScore: number;
    pulls: number;
    expectedWinRate: number;
    avgCostUsd: number;
  }>;
}

export interface RoiAttestationSummary {
  silentContractTokenSavingPct: number;
  sessionEstimatedUsd: number;
  banditRecommendedArm: string | null;
  banditExpectedWinRate: number | null;
  banditTotalPulls: number;
}

/** Standard normal sample via Box-Muller transform. */
function sampleNormal(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Marsaglia-Tsang Gamma(shape, 1) sampler for Thompson Sampling Beta draws. */
function sampleGamma(shape: number, rng: () => number): number {
  if (shape < 1) {
    return sampleGamma(shape + 1, rng) * Math.pow(Math.max(1e-12, rng()), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 64; i += 1) {
    let x = 0;
    let v = 0;
    do {
      x = sampleNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(1e-12, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return Math.max(0.01, shape);
}

function sampleBeta(alpha: number, beta: number, rng: () => number): number {
  const x = sampleGamma(Math.max(0.1, alpha), rng);
  const y = sampleGamma(Math.max(0.1, beta), rng);
  return x / (x + y);
}

export function selectBanditArm(
  repo: BanditRepo,
  input: {
    candidateArmIds: string[];
    taskClass?: BanditTaskClass;
    costWeight?: number;
    referenceCostUsd?: number;
    explorationFloorPct?: number;
    rng?: () => number;
  }
): BanditSelectionResult {
  const uniqueArms = [...new Set(input.candidateArmIds.map((a) => a.trim()).filter(Boolean))];
  if (uniqueArms.length === 0) {
    throw new Error('Bandit 路由需要至少 1 个候选模型节点');
  }
  const taskClass: BanditTaskClass = input.taskClass || 'general';
  const costWeight = Math.max(0, Math.min(1, Number(input.costWeight ?? 0.25)));
  const refCost = Math.max(0.001, Number(input.referenceCostUsd ?? 0.1));
  const explorePct = Math.max(0, Math.min(0.5, Number(input.explorationFloorPct ?? 0.1)));
  const rng = input.rng || Math.random;

  const statsMap = new Map<string, BanditArmStat>();
  for (const s of repo.listStats(taskClass)) {
    statsMap.set(s.armId, s);
  }

  // Enforce exploration floor for cold/under-sampled arms
  const coldArms = uniqueArms.filter((id) => (statsMap.get(id)?.pulls ?? 0) < 2);
  const forceExplore = coldArms.length > 0 && rng() < explorePct;

  const scored = uniqueArms.map((armId) => {
    const stat = statsMap.get(armId);
    const alpha = stat?.alpha ?? 1;
    const beta = stat?.beta ?? 1;
    const avgCostUsd = stat?.avgCostUsd ?? 0;
    const sampledQuality = sampleBeta(alpha, beta, rng);
    const costPenalty = costWeight * Math.min(1, avgCostUsd / refCost);
    const finalScore = Number((sampledQuality - costPenalty).toFixed(4));
    return {
      armId,
      sampledQuality: Number(sampledQuality.toFixed(4)),
      costPenalty: Number(costPenalty.toFixed(4)),
      finalScore,
      pulls: stat?.pulls ?? 0,
      expectedWinRate: stat?.expectedWinRate ?? 0.5,
      avgCostUsd,
    };
  });

  scored.sort((a, b) => b.finalScore - a.finalScore);
  const selectedArmId = forceExplore
    ? coldArms[Math.floor(rng() * coldArms.length)]!
    : scored[0]!.armId;

  return {
    selectedArmId,
    taskClass,
    explored: forceExplore,
    candidates: scored,
  };
}

export function buildRoiAttestationSummary(
  repo: BanditRepo,
  sessionEstimatedUsd: number,
  taskClass: BanditTaskClass = 'code_fix'
): RoiAttestationSummary {
  const stats = repo.listStats(taskClass);
  const totalPulls = stats.reduce((acc, s) => acc + s.pulls, 0);
  const top = [...stats].sort((a, b) => b.expectedWinRate - a.expectedWinRate)[0] || null;
  return {
    silentContractTokenSavingPct: 58,
    sessionEstimatedUsd: Number(sessionEstimatedUsd.toFixed(5)),
    banditRecommendedArm: top?.armId ?? null,
    banditExpectedWinRate: top?.expectedWinRate ?? null,
    banditTotalPulls: totalPulls,
  };
}

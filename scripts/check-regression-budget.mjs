#!/usr/bin/env node
/**
 * AgentBridge v3.7 CI Regression Budget Gate
 * Fails CI if:
 *  1. Main frontend entry JS bundle exceeds 450 kB
 *  2. dogfood-bench Silent Contract token saving drops below 50% or risk matrix < 4/4
 *  3. bench-history Pareto frontier fails to identify gemini, includes dominated legacy-slow,
 *     or exceeds USD / p95 latency drift budgets
 *  4. Modularized governance/audit source modules exceed their size budget
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_ENTRY_BUNDLE_KB = 450;
const MIN_SILENT_SAVING_PCT = 50;
const MAX_BENCH_USD = 0.5;
const MAX_BENCH_P95_MS = 10_000;

const assetsDir = path.resolve('dist', 'public', 'assets');
if (!fs.existsSync(assetsDir)) {
  console.error('dist/public/assets missing — run npm run build first');
  process.exit(1);
}

const entryFiles = fs.readdirSync(assetsDir).filter((f) => /^index-.*\.js$/.test(f));
if (entryFiles.length === 0) {
  console.error('No index-*.js entry bundle found in dist/public/assets');
  process.exit(1);
}
const entryStat = fs.statSync(path.join(assetsDir, entryFiles[0]));
const entryKb = Number((entryStat.size / 1024).toFixed(2));
if (entryKb > MAX_ENTRY_BUNDLE_KB) {
  console.error(`Bundle regression: ${entryFiles[0]} is ${entryKb} kB (max ${MAX_ENTRY_BUNDLE_KB} kB)`);
  process.exit(1);
}

const dogfoodOut = execFileSync(process.execPath, ['scripts/dogfood-bench.mjs'], { encoding: 'utf8' });
const dogfood = JSON.parse(dogfoodOut);
if (dogfood.silentContractTokenSavingPct < MIN_SILENT_SAVING_PCT) {
  console.error(
    `Silent Contract saving regression: ${dogfood.silentContractTokenSavingPct}% < ${MIN_SILENT_SAVING_PCT}%`
  );
  process.exit(1);
}
if (dogfood.riskMatrixAccuracy !== '4/4') {
  console.error(`Risk matrix accuracy regression: ${dogfood.riskMatrixAccuracy} !== 4/4`);
  process.exit(1);
}

const paretoOut = execFileSync(process.execPath, ['scripts/bench-history.mjs'], { encoding: 'utf8' });
const pareto = JSON.parse(paretoOut);
if (!Array.isArray(pareto.paretoFrontier) || !pareto.paretoFrontier.includes('gemini')) {
  console.error(`Pareto frontier regression: expected gemini in ${JSON.stringify(pareto.paretoFrontier)}`);
  process.exit(1);
}
if (pareto.paretoFrontier.includes('legacy-slow')) {
  console.error(`Pareto frontier regression: dominated legacy-slow should not be Pareto-optimal`);
  process.exit(1);
}
if (typeof pareto.summary?.totalEstimatedUsd === 'number' && pareto.summary.totalEstimatedUsd > MAX_BENCH_USD) {
  console.error(`USD drift regression: $${pareto.summary.totalEstimatedUsd} > $${MAX_BENCH_USD}`);
  process.exit(1);
}
if (typeof pareto.summary?.p95LatencyMs === 'number' && pareto.summary.p95LatencyMs > MAX_BENCH_P95_MS) {
  console.error(`Latency drift regression: p95=${pareto.summary.p95LatencyMs}ms > ${MAX_BENCH_P95_MS}ms`);
  process.exit(1);
}

// v3.7 Modular Source Budget Gate
const MODULE_SIZE_LIMITS_KB = {
  'src/server/routes/sessions.ts': 43,
  'src/server/routes/sessions-audit.ts': 25,
  'src/server/storage/db-control-plane.ts': 25,
  'src/server/control-plane/outbound-webhook.ts': 25,
  'src/server/orchestrator/delivery-attestation.ts': 25,
};
const moduleSizesKb = {};
for (const [relPath, maxKb] of Object.entries(MODULE_SIZE_LIMITS_KB)) {
  const full = path.resolve(relPath);
  if (!fs.existsSync(full)) {
    console.error(`Missing modular source file: ${relPath}`);
    process.exit(1);
  }
  const kb = Number((fs.statSync(full).size / 1024).toFixed(2));
  moduleSizesKb[relPath] = kb;
  if (kb > maxKb) {
    console.error(`Source bloat regression: ${relPath} is ${kb} kB (max ${maxKb} kB)`);
    process.exit(1);
  }
}

console.log(
  JSON.stringify(
    {
      ok: true,
      entryBundle: entryFiles[0],
      entryBundleKb: entryKb,
      maxEntryBundleKb: MAX_ENTRY_BUNDLE_KB,
      silentContractTokenSavingPct: dogfood.silentContractTokenSavingPct,
      riskMatrixAccuracy: dogfood.riskMatrixAccuracy,
      paretoFrontier: pareto.paretoFrontier,
      totalEstimatedUsd: pareto.summary?.totalEstimatedUsd ?? null,
      p95LatencyMs: pareto.summary?.p95LatencyMs ?? null,
      moduleSizesKb,
    },
    null,
    2
  )
);

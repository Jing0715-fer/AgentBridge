#!/usr/bin/env node
/**
 * AgentBridge v3.5 Provider Pareto Benchmark Runner
 * Evaluates Pass@1 verification rate, avg tokens/turn, and Pareto optimality
 * across providers on either a real SQLite dataDir or an isolated synthetic fixture.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentBridgeStore } from '../dist/server/storage/db.js';
import { buildProviderParetoBenchmarks, recordTurnTelemetry } from '../dist/server/telemetry/metrics-budget.js';
import { SessionSchema } from '../dist/shared/schemas.js';

const explicitDataDir = process.argv[2] ? path.resolve(process.argv[2]) : null;
const tmpDir = explicitDataDir ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-pareto-bench-'));
const store = new AgentBridgeStore(explicitDataDir || tmpDir, explicitDataDir || tmpDir);

try {
  if (!explicitDataDir) {
    const now = new Date().toISOString();
    const profiles = [
      { providerId: 'gemini', turns: 4, promptChars: 2200, replyChars: 800, durationMs: 1400, verifyPassed: [true, true, true, false] },
      { providerId: 'codex', turns: 4, promptChars: 3400, replyChars: 1100, durationMs: 2100, verifyPassed: [true, true, true, true] },
      { providerId: 'legacy-slow', turns: 4, promptChars: 5800, replyChars: 2400, durationMs: 4200, verifyPassed: [true, false, false, true] },
    ];
    for (const p of profiles) {
      const s = store.upsertSession(
        SessionSchema.parse({
          id: `pareto_${p.providerId}`,
          title: `Pareto ${p.providerId}`,
          goal: 'Benchmark provider efficiency',
          channelId: 'general',
          participants: [p.providerId],
          debatePreset: 'dev_pipeline',
          silentContract: true,
          status: 'completed',
          currentRound: 2,
          maxRounds: 4,
          workspaceDir: tmpDir,
          createdAt: now,
          updatedAt: now,
        })
      );
      for (let i = 0; i < p.turns; i++) {
        recordTurnTelemetry(store, {
          sessionId: s.id,
          agentId: p.providerId,
          providerId: p.providerId,
          debatePreset: 'dev_pipeline',
          ok: true,
          durationMs: p.durationMs + i * 80,
          promptChars: p.promptChars,
          replyChars: p.replyChars,
          contextChars: Math.round(p.promptChars * 0.6),
          estimatedFullChars: p.promptChars,
          verifyPassed: p.verifyPassed[i],
        });
      }
    }
  }

  const report = buildProviderParetoBenchmarks(store);
  console.log(JSON.stringify(report, null, 2));
} finally {
  store.close();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { recordTurnTelemetry } from '../../src/server/telemetry/metrics-budget.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

describe('E2E: v3.8 Self-Healing Failover, FinOps Cost Attribution, Attestation Markdown & Offline CLI Verifier', () => {
  it('verifies FinOps cost attribution, Markdown attestation, offline SHA-256 CLI verifier, and self-healing failover', async () => {
    const hub = await createIsolatedTestHub();
    const headers = { 'Content-Type': 'application/json' };
    try {
      // 1. Create session
      const createRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: 'v3.8 Resilience & FinOps',
          goal: 'Verify cost attribution, offline attestation CLI, and self-healing failover',
          workspaceDir: hub.workspaceDir,
          participants: ['codex', 'gemini'],
        }),
      });
      assert.equal(createRes.status, 201);
      const sess = (await createRes.json()) as { id: string };

      // 2. Pillar 3: FinOps Cost Attribution API
      recordTurnTelemetry(hub.instance.ctx.store, {
        sessionId: sess.id,
        agentId: 'codex',
        providerId: 'codex',
        ok: true,
        durationMs: 1800,
        promptChars: 8000,
        replyChars: 4000,
        nativeInputTokens: 4000,
        nativeOutputTokens: 2000,
      });
      recordTurnTelemetry(hub.instance.ctx.store, {
        sessionId: sess.id,
        agentId: 'gemini',
        providerId: 'gemini',
        ok: true,
        durationMs: 900,
        promptChars: 4000,
        replyChars: 2000,
        nativeInputTokens: 2000,
        nativeOutputTokens: 1000,
      });

      const costRes = await fetch(`${hub.url}/api/benchmarks/cost-attribution`);
      assert.equal(costRes.status, 200);
      const cost = (await costRes.json()) as {
        totalTurns: number;
        totalEstimatedUsd: number;
        byWorkspace: Array<{ workspaceDir: string; estimatedUsd: number }>;
        bySession: Array<{ sessionId: string; estimatedUsd: number }>;
        byProvider: Array<{ providerId: string; estimatedUsd: number }>;
      };
      assert.equal(cost.totalTurns, 2);
      assert.ok(cost.totalEstimatedUsd > 0);
      assert.equal(cost.bySession[0]!.sessionId, sess.id);
      assert.equal(cost.byProvider.length, 2);

      // 3. Pillar 5: Attestation JSON + Markdown + Offline CLI Verifier
      const attRes = await fetch(`${hub.url}/api/sessions/${sess.id}/attestation`);
      assert.equal(attRes.status, 200);
      const manifest = await attRes.json();

      const mdRes = await fetch(`${hub.url}/api/sessions/${sess.id}/attestation.md`);
      assert.equal(mdRes.status, 200);
      const mdText = await mdRes.text();
      assert.match(mdText, /AgentBridge Delivery Attestation/);
      assert.match(mdText, /Canonical SHA-256/);

      const tmpFile = path.join(os.tmpdir(), `ab-att-${Date.now()}.json`);
      const tamperedFile = path.join(os.tmpdir(), `ab-att-bad-${Date.now()}.json`);
      try {
        fs.writeFileSync(tmpFile, JSON.stringify(manifest, null, 2), 'utf8');
        const cliOut = execFileSync(process.execPath, ['scripts/verify-attestation.mjs', tmpFile], {
          encoding: 'utf8',
        });
        const parsed = JSON.parse(cliOut);
        assert.equal(parsed.ok, true);
        assert.equal(parsed.sessionId, sess.id);

        const tampered = structuredClone(manifest);
        tampered.payload.title = 'TAMPERED';
        fs.writeFileSync(tamperedFile, JSON.stringify(tampered, null, 2), 'utf8');
        let failed = false;
        try {
          execFileSync(process.execPath, ['scripts/verify-attestation.mjs', tamperedFile], {
            encoding: 'utf8',
            stdio: 'pipe',
          });
        } catch {
          failed = true;
        }
        assert.equal(failed, true, 'Offline CLI verifier must exit non-zero on tampered manifest');
      } finally {
        fs.rmSync(tmpFile, { force: true });
        fs.rmSync(tamperedFile, { force: true });
      }

      // 4. Pillar 1: Self-Healing Failover on repeated agent failure
      const stored = hub.instance.ctx.store.getSession(sess.id)!;
      stored.status = 'waiting_agent';
      stored.currentSpeaker = 'codex';
      stored.consecutiveErrors = 2; // next failure hits maxConsecutiveFailures=3
      stored.budgetPolicy = { ...stored.budgetPolicy, maxConsecutiveFailures: 3 };
      hub.instance.ctx.store.upsertSession(stored);

      // Save a checkpoint first so self-heal can restore it
      await fetch(`${hub.url}/api/sessions/${sess.id}/checkpoint`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ label: 'pre-failure-anchor' }),
      });

      const runner = (hub.instance.ctx.orchestrator as unknown as {
        runner: { onAgentTurnFailure: (sid: string, ag: string, err: string, ep: number) => void };
      }).runner;
      runner.onAgentTurnFailure(sess.id, 'codex', 'provider 429 rate limit', stored.turnEpoch);

      const healed = hub.instance.ctx.store.getSession(sess.id)!;
      assert.equal(healed.status, 'running');
      assert.equal(healed.currentSpeaker, 'gemini');
      assert.equal(healed.consecutiveErrors, 0);

      // Second failure burst on same epoch should pause (no infinite failover loop)
      healed.status = 'waiting_agent';
      healed.consecutiveErrors = 2;
      hub.instance.ctx.store.upsertSession(healed);
      runner.onAgentTurnFailure(sess.id, 'gemini', 'second failure', healed.turnEpoch);
      const paused = hub.instance.ctx.store.getSession(sess.id)!;
      assert.equal(paused.status, 'paused');
    } finally {
      await hub.close();
    }
  });
});

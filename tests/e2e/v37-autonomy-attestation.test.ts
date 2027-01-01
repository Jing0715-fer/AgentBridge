import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { verifyOutboundSignature } from '../../src/server/control-plane/outbound-webhook.js';
import {
  verifyDeliveryAttestation,
  type DeliveryAttestationManifest,
} from '../../src/server/orchestrator/delivery-attestation.js';
import { DynamicRouterStrategy } from '../../src/server/orchestrator/strategies/dynamic-router.js';
import { evaluateSessionBudget, recordTurnTelemetry } from '../../src/server/telemetry/metrics-budget.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

describe('E2E: v3.7 Self-Healing Pareto Routing, Checkpoint Fork, USD Circuit Breaker, Outbound Webhooks & SHA-256 Attestation', () => {
  it('verifies all 5 v3.7 pillars end-to-end', async () => {
    const hub = await createIsolatedTestHub();
    const headers = { 'Content-Type': 'application/json' };
    try {
      // 1. Create session
      const createRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: 'v3.7 Autonomy & Attestation',
          goal: 'Verify Pareto routing, checkpoint fork, USD breaker, outbound webhooks & attestation',
          workspaceDir: hub.workspaceDir,
          participants: ['codex', 'gemini', 'workbuddy'],
        }),
      });
      assert.equal(createRes.status, 201);
      const sess = (await createRes.json()) as { id: string };
      const storedSess = hub.instance.ctx.store.getSession(sess.id)!;

      // 2. Pillar 1: DynamicRouterStrategy honors Pareto recommendedSpeaker
      const strat = new DynamicRouterStrategy();
      const decision = strat.planNextTurn({
        session: { ...storedSess, currentRound: 0, maxRounds: 5 },
        participants: ['codex', 'gemini', 'workbuddy'],
        nextRound: 1,
        quorum: 2,
        recommendedSpeaker: 'gemini',
      });
      assert.equal(decision.action, 'dispatch_single');
      assert.deepEqual(decision.speakers, ['gemini']);
      assert.match(decision.reason, /Pareto/);

      // 3. Pillar 2: Checkpoint Fork clones messages up to checkpoint into a new idle session
      hub.instance.ctx.orchestrator.createAndRouteMessage({
        sessionId: sess.id,
        senderId: 'you',
        content: 'msg-1 before checkpoint',
        bypassRateLimit: true,
      });
      hub.instance.ctx.orchestrator.createAndRouteMessage({
        sessionId: sess.id,
        senderId: 'you',
        content: 'msg-2 before checkpoint',
        bypassRateLimit: true,
      });

      const cpRes = await fetch(`${hub.url}/api/sessions/${sess.id}/checkpoint`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ label: 'before-risky-turn' }),
      });
      assert.equal(cpRes.status, 201);
      const cp = (await cpRes.json()) as { id: string };

      hub.instance.ctx.orchestrator.createAndRouteMessage({
        sessionId: sess.id,
        senderId: 'you',
        content: 'msg-3 after checkpoint',
        bypassRateLimit: true,
      });

      const forkRes = await fetch(`${hub.url}/api/sessions/${sess.id}/fork-checkpoint`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ checkpointId: cp.id, title: 'Forked Experiment' }),
      });
      assert.equal(forkRes.status, 201);
      const forkData = (await forkRes.json()) as {
        ok: boolean;
        copiedMessages: number;
        forkedSession: { id: string; title: string; status: string };
      };
      assert.equal(forkData.ok, true);
      assert.equal(forkData.forkedSession.title, 'Forked Experiment');
      assert.equal(forkData.forkedSession.status, 'idle');
      assert.equal(forkData.copiedMessages, 2);

      const forkedMsgs = hub.instance.ctx.store.listMessages({ sessionId: forkData.forkedSession.id, limit: 20 });
      assert.equal(forkedMsgs.length, 2);
      assert.equal(forkedMsgs[1]!.content, 'msg-2 before checkpoint');

      // 4. Pillar 3: USD Hard Budget Circuit Breaker triggers when estimatedUsd >= maxEstimatedUsd
      storedSess.budgetPolicy = {
        maxTotalDurationSec: 900,
        maxEstimatedTokens: 1_000_000,
        maxConsecutiveFailures: 5,
        maxEstimatedUsd: 0.05,
      };
      hub.instance.ctx.store.upsertSession(storedSess);

      recordTurnTelemetry(hub.instance.ctx.store, {
        sessionId: sess.id,
        agentId: 'claude',
        providerId: 'claude-code',
        ok: true,
        durationMs: 1200,
        promptChars: 32_000,
        replyChars: 16_000,
        nativeInputTokens: 10_000,
        nativeOutputTokens: 5_000,
      });

      const evalRes = evaluateSessionBudget(hub.instance.ctx.store, storedSess);
      assert.equal(evalRes.ok, false);
      assert.ok(evalRes.usage.estimatedUsd >= 0.1);
      assert.ok(evalRes.exceededReasons.some((r) => r.includes('USD')));

      // 5. Pillar 5: Outbound Webhook HMAC-SHA256 signing & Delivery Attestation tamper detection
      const addRes = await fetch(`${hub.url}/api/control-plane/outbound-webhooks`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          url: 'https://hooks.example.test/agentbridge',
          events: ['delivery.merged', 'blast_radius.blocked'],
          secret: 'top-secret-v37',
        }),
      });
      assert.equal(addRes.status, 201);
      const created = (await addRes.json()) as { webhook: { id: string } };

      const testRes = await fetch(`${hub.url}/api/control-plane/outbound-webhooks/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ event: 'delivery.merged', dryRun: true, payload: { commit: 'abc1234' } }),
      });
      assert.equal(testRes.status, 200);
      const testData = (await testRes.json()) as {
        ok: boolean;
        receipts: Array<{ ok: boolean; dryRun: boolean; signature: string }>;
      };
      assert.equal(testData.receipts.length, 1);
      assert.equal(testData.receipts[0]!.ok, true);
      assert.equal(testData.receipts[0]!.dryRun, true);
      assert.match(testData.receipts[0]!.signature, /^sha256=[0-9a-f]{64}$/);
      assert.equal(verifyOutboundSignature('{"hello":"world"}', 'top-secret-v37', 'sha256=deadbeef'), false);

      const delRes = await fetch(`${hub.url}/api/control-plane/outbound-webhooks/${created.webhook.id}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);

      const attRes = await fetch(`${hub.url}/api/sessions/${sess.id}/attestation`);
      assert.equal(attRes.status, 200);
      const manifest = (await attRes.json()) as DeliveryAttestationManifest;
      assert.equal(manifest.payload.schemaVersion, 'agentbridge.attestation.v1');
      assert.equal(verifyDeliveryAttestation(manifest), true);

      const tampered: DeliveryAttestationManifest = {
        ...manifest,
        payload: {
          ...manifest.payload,
          costLedger: { ...manifest.payload.costLedger, estimatedUsd: 999.99 },
        },
      };
      assert.equal(verifyDeliveryAttestation(tampered), false);
    } finally {
      await hub.close();
    }
  });
});

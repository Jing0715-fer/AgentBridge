import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AgentProvider, ProviderTurnContext, ProviderTurnResult } from '../../src/server/providers/types.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

function waitMs(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs = 6000, stepMs = 40): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await waitMs(stepMs);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe('E2E v4.3: HITL 2.0 Live Steering (queue_next & interrupt_now)', () => {
  let hub: IsolatedTestHub;
  const capturedPrompts: Array<{ providerId: string; prompt: string; aborted: boolean }> = [];
  let slowMode = false;
  let slowStartedCount = 0;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });

    const makeMockProvider = (id: string): AgentProvider => ({
      id,
      displayName: `Mock ${id}`,
      capabilities: {
        statefulResume: false,
        streaming: false,
        sandboxModes: false,
        efforts: false,
        localFiles: false,
        imageGen: false,
        vision: false,
      },
      async checkHealth() {
        return {
          providerId: id,
          installed: true,
          online: true,
          version: 'mock-1.0',
          detail: 'ok',
          checkedAt: new Date().toISOString(),
        };
      },
      async runTurn(ctx: ProviderTurnContext): Promise<ProviderTurnResult> {
        const start = Date.now();
        if (ctx.signal?.aborted) {
          capturedPrompts.push({ providerId: id, prompt: ctx.prompt, aborted: true });
          return { ok: false, text: '', aborted: true, error: 'aborted', durationMs: Date.now() - start };
        }
        if (slowMode) {
          slowStartedCount += 1;
          return new Promise<ProviderTurnResult>((resolve) => {
            const onAbort = () => {
              clearTimeout(timer);
              capturedPrompts.push({ providerId: id, prompt: ctx.prompt, aborted: true });
              resolve({
                ok: false,
                text: '',
                aborted: true,
                error: 'aborted by interrupt_now',
                durationMs: Date.now() - start,
              });
            };
            if (ctx.signal?.aborted) {
              onAbort();
              return;
            }
            ctx.signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => {
              ctx.signal?.removeEventListener('abort', onAbort);
              capturedPrompts.push({ providerId: id, prompt: ctx.prompt, aborted: false });
              resolve({
                ok: true,
                text: `[${id}] slow reply done`,
                error: null,
                durationMs: Date.now() - start,
              });
            }, 8000);
          });
        }
        capturedPrompts.push({ providerId: id, prompt: ctx.prompt, aborted: false });
        return {
          ok: true,
          text: `[${id}] acknowledged prompt (${ctx.prompt.length} chars)`,
          error: null,
          durationMs: Date.now() - start,
        };
      },
    });

    hub.instance.ctx.providers.register(makeMockProvider('gemini-web'));
    hub.instance.ctx.providers.register(makeMockProvider('codex'));
  });

  after(async () => {
    await hub.close();
  });

  it('supports queue_next steering CRUD, forcedSpeaker routing, and prompt injection', async () => {
    capturedPrompts.length = 0;
    slowMode = false;

    const createRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Steering Queue Test',
        goal: 'Implement user repository',
        participants: ['gemini', 'codex'],
        cooldownSec: 1,
        maxRounds: 4,
      }),
    });
    assert.equal(createRes.status, 201);
    const sess = (await createRes.json()) as { id: string };

    // Enqueue a directive and then cancel it to verify DELETE
    const firstSteerRes = await fetch(`${hub.url}/api/sessions/${sess.id}/steer`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ mode: 'queue_next', instruction: 'temp directive to cancel' }),
    });
    assert.equal(firstSteerRes.status, 201);
    const firstSteer = (await firstSteerRes.json()) as { directive: { id: string } };

    const delRes = await fetch(`${hub.url}/api/sessions/${sess.id}/steer/${firstSteer.directive.id}`, {
      method: 'DELETE',
      headers: hub.authHeaders,
    });
    assert.equal(delRes.status, 200);

    // Enqueue real queue_next directive targeting @codex
    const steerRes = await fetch(`${hub.url}/api/sessions/${sess.id}/steer`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        mode: 'queue_next',
        instruction: '请改为使用 Drizzle ORM 而不是手写 SQL',
        targetAgent: 'codex',
      }),
    });
    assert.equal(steerRes.status, 201);

    const listBefore = (await (
      await fetch(`${hub.url}/api/sessions/${sess.id}/steer`, { headers: hub.authHeaders })
    ).json()) as { pending: Array<{ id: string; targetAgent: string }> };
    assert.equal(listBefore.pending.length, 1);
    assert.equal(listBefore.pending[0]!.targetAgent, 'codex');

    // Step one turn: must honor forcedSpeaker=codex and inject the steering prefix
    const stepRes = await fetch(`${hub.url}/api/sessions/${sess.id}/step`, {
      method: 'POST',
      headers: hub.authHeaders,
    });
    assert.equal(stepRes.status, 200);

    await waitUntil(() => capturedPrompts.length >= 1, 5000);
    assert.equal(capturedPrompts[0]!.providerId, 'codex');
    assert.ok(capturedPrompts[0]!.prompt.includes('人工实时纠偏指令'));
    assert.ok(capturedPrompts[0]!.prompt.includes('Drizzle ORM'));

    const listAfter = (await (
      await fetch(`${hub.url}/api/sessions/${sess.id}/steer`, { headers: hub.authHeaders })
    ).json()) as { pending: unknown[]; recent: Array<{ consumedAt: string | null }> };
    assert.equal(listAfter.pending.length, 0);
    assert.ok(listAfter.recent.length >= 1);
    assert.ok(listAfter.recent[0]!.consumedAt);
  });

  it('interrupt_now aborts in-flight turn, bumps turnEpoch, and re-runs immediately with directive', async () => {
    capturedPrompts.length = 0;
    slowStartedCount = 0;
    slowMode = true;

    const createRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Steering Interrupt Test',
        goal: 'Long analysis task',
        participants: ['gemini', 'codex'],
        cooldownSec: 1,
        maxRounds: 4,
      }),
    });
    assert.equal(createRes.status, 201);
    const sess = (await createRes.json()) as { id: string; turnEpoch: number };

    // Start session in slow mode
    try {
      const startRes = await fetch(`${hub.url}/api/sessions/${sess.id}/start`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(startRes.status, 200);
      const started = (await startRes.json()) as { turnEpoch: number };

      // Wait until the slow turn has genuinely entered runTurn and is registered in ActiveTurnRegistry
      await waitUntil(
        () => slowStartedCount >= 1 && hub.instance.ctx.activeTurns.list().some((t) => t.sessionId === sess.id),
        5000
      );

      // Switch mock provider to fast mode for the re-dispatched turn, then send interrupt_now
      slowMode = false;
      const interruptRes = await fetch(`${hub.url}/api/sessions/${sess.id}/steer`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          mode: 'interrupt_now',
          instruction: '立即改用最小侵入方案并先写单测',
          targetAgent: 'codex',
        }),
      });
      assert.equal(interruptRes.status, 201);
      const interruptData = (await interruptRes.json()) as {
        abortedTurns: number;
        session: { turnEpoch: number };
      };
      assert.ok(interruptData.abortedTurns >= 1, 'interrupt_now should abort active turn');
      assert.ok(interruptData.session.turnEpoch > started.turnEpoch, 'turnEpoch must bump');

      // Wait for both the aborted turn and the newly dispatched steering turn
      await waitUntil(
        () =>
          capturedPrompts.some((p) => p.aborted) &&
          capturedPrompts.some((p) => !p.aborted && p.prompt.includes('最小侵入方案')),
        6000
      );

      const reRun = capturedPrompts.find((p) => !p.aborted && p.prompt.includes('最小侵入方案'));
      assert.ok(reRun);
      assert.equal(reRun!.providerId, 'codex');
    } finally {
      await fetch(`${hub.url}/api/sessions/${sess.id}/stop`, {
        method: 'POST',
        headers: hub.authHeaders,
      });
      await waitMs(80);
    }
  });
});

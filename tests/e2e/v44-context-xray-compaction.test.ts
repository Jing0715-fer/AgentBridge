import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

function startMockFastPool(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '### 提炼状态备忘\n- 核心共识：保留最小改动并通过全量单测\n- 风险提示：已脱敏所有敏感凭据',
            },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 30 },
      })
    );
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('E2E v4.4 M24: Context X-Ray 7-Layer Breakdown & Hybrid Rolling Compaction', () => {
  let hub: IsolatedTestHub;
  let fastPool: Awaited<ReturnType<typeof startMockFastPool>>;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
    fastPool = await startMockFastPool();
  });

  after(async () => {
    await fastPool.close();
    await hub.close();
  });

  it('reports per-layer Context X-Ray breakdown and performs DLP-safe deterministic & hybrid_pool compaction', async () => {
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Context X-Ray Session',
        goal: 'Optimize database query caching',
        workspaceDir: hub.workspaceDir,
        participants: ['gemini', 'codex'],
      }),
    });
    const sess = (await sessRes.json()) as { id: string };

    // Seed blackboard pin, verification run, and 8 multi-turn messages (including fake AWS secret)
    await fetch(`${hub.url}/api/sessions/${sess.id}/blackboard`, {
      method: 'PATCH',
      headers: hub.authHeaders,
      body: JSON.stringify({
        action: 'add',
        kind: 'constraint',
        text: 'Do not break backward compatibility (ref AKIAIOSFODNN7EXAMPLE)',
        by: 'you',
      }),
    });

    hub.instance.ctx.store.addVerificationRun({
      id: 'ver_ctx_1',
      sessionId: sess.id,
      command: 'npm test',
      cwd: hub.workspaceDir,
      ok: true,
      exitCode: 0,
      stdout: 'all pass',
      stderr: '',
      durationMs: 310,
      timedOut: false,
      at: new Date().toISOString(),
    });

    for (let i = 1; i <= 8; i += 1) {
      hub.instance.ctx.store.insertMessage({
        id: `msg_xray_${i}`,
        channelId: 'general-hub',
        sessionId: sess.id,
        senderId: i % 2 === 1 ? 'gemini' : 'codex',
        content: `Round ${i} detailed architecture analysis: ${'cache-layer-invariant '.repeat(30)}`,
        mentions: [],
        replyTo: null,
        threadId: sess.id,
        hopCount: 0,
        roundNumber: i,
        sourceTransport: 'web',
        payload: null,
        deliveries: [],
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      });
    }

    // 1. Inspect Context X-Ray before compaction
    const xrayBefore = (await (
      await fetch(`${hub.url}/api/sessions/${sess.id}/context-xray?agentId=codex`, { headers: hub.authHeaders })
    ).json()) as {
      contextChars: number;
      estimatedTokens: number;
      breakdown: Array<{ section: string; chars: number; estimatedTokens: number }>;
      latestCompaction: unknown;
    };
    assert.ok(xrayBefore.contextChars > 0);
    assert.ok(xrayBefore.estimatedTokens > 0);
    assert.ok(xrayBefore.breakdown.length >= 2);
    assert.ok(xrayBefore.breakdown.some((b) => b.section === 'history'));
    assert.equal(xrayBefore.latestCompaction, null);

    // 2. Trigger deterministic compaction (zero LLM cost)
    const cmpDetRes = await fetch(`${hub.url}/api/sessions/${sess.id}/compact`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ useModelPool: false }),
    });
    assert.equal(cmpDetRes.status, 201);
    const cmpDet = (await cmpDetRes.json()) as {
      snapshot: { mode: string; summaryMarkdown: string; messageCount: number };
      savedPct: number;
    };
    assert.equal(cmpDet.snapshot.mode, 'deterministic');
    assert.ok(cmpDet.snapshot.messageCount >= 4);
    assert.ok(!cmpDet.snapshot.summaryMarkdown.includes('AKIAIOSFODNN7EXAMPLE'), 'Compaction must scrub secrets via DLP');
    assert.ok(cmpDet.snapshot.summaryMarkdown.includes('[REDACTED:AWS_ACCESS_KEY]'));

    // 3. Re-inspect Context X-Ray: must now include `compaction` layer
    const xrayAfter = (await (
      await fetch(`${hub.url}/api/sessions/${sess.id}/context-xray?agentId=codex`, { headers: hub.authHeaders })
    ).json()) as {
      breakdown: Array<{ section: string; chars: number }>;
      latestCompaction: { mode: string } | null;
    };
    assert.ok(xrayAfter.breakdown.some((b) => b.section === 'compaction'));
    assert.equal(xrayAfter.latestCompaction?.mode, 'deterministic');

    // 4. Register a fast pool endpoint and trigger hybrid_pool compaction
    await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        id: 'fast-compactor',
        name: 'Fast Compactor',
        baseUrl: fastPool.url,
        defaultModel: 'fast-summarizer',
        capabilities: ['fast'],
        enableBuiltinTools: false,
      }),
    });
    const cmpHybridRes = await fetch(`${hub.url}/api/sessions/${sess.id}/compact`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ useModelPool: true }),
    });
    assert.equal(cmpHybridRes.status, 201);
    const cmpHybrid = (await cmpHybridRes.json()) as { snapshot: { mode: string; summaryMarkdown: string } };
    assert.equal(cmpHybrid.snapshot.mode, 'hybrid_pool');
    assert.ok(cmpHybrid.snapshot.summaryMarkdown.includes('提炼状态备忘'));
  });
});

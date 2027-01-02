import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

function signWorkerRequest(secret: string, workerId: string, body: string, tsSec = Math.floor(Date.now() / 1000)) {
  const ts = String(tsSec);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`, 'utf8').digest('hex');
  return {
    'X-AB-Worker-Id': workerId,
    'X-AB-Timestamp': ts,
    'X-AB-Signature': sig,
  };
}

describe('v4.9 E2E: Workspace Quota Breaker, Worker HMAC/Taints, Overnight Flywheel, Repo Benchmark & IM ChatOps', () => {
  let hub: IsolatedTestHub;
  let headers: Record<string, string>;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
    headers = { ...hub.authHeaders, 'Content-Type': 'application/json' };
  });

  after(async () => {
    await hub.close();
  });

  it('M50: enforces workspace FinOps quotas, Worker HMAC signing + trust/taint matching, and 11-point Governance Doctor', async () => {
    // 1. Configure tight workspace quota
    const putQuota = await fetch(`${hub.url}/api/finops/quotas`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        workspaceDir: hub.workspaceDir,
        dailyUsdLimit: 0.05,
        weeklyUsdLimit: 0.25,
        softDegradePct: 80,
        degradeStrategy: 'cost_first',
        hardBlockEnabled: true,
      }),
    });
    assert.equal(putQuota.status, 200);
    const quotaJson = (await putQuota.json()) as { ok: boolean; decision: { status: string } };
    assert.equal(quotaJson.ok, true);
    assert.equal(quotaJson.decision.status, 'ok');

    // Create a session and record telemetry exceeding dailyUsdLimit -> hard_blocked
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Quota Test Session', workspaceDir: hub.workspaceDir }),
    });
    assert.equal(sessRes.status, 201);
    const sess = (await sessRes.json()) as { id: string };

    hub.instance.ctx.store.addTurnTelemetry({
      sessionId: sess.id,
      messageId: null,
      agentId: 'codex',
      providerId: 'codex',
      model: 'gpt-6-luna',
      debatePreset: 'standard',
      ok: true,
      durationMs: 1200,
      promptChars: 4000,
      replyChars: 4000,
      estInputTokens: 20_000,
      estOutputTokens: 20_000,
      contextMode: 'full',
      contextChars: 4000,
      contextSavedChars: 0,
      verifyPassed: true,
      errorCode: null,
    });

    const statusRes = await fetch(
      `${hub.url}/api/finops/quotas/status?workspaceDir=${encodeURIComponent(hub.workspaceDir)}`,
      { headers }
    );
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { decision: { status: string; dailyUsd: number } };
    assert.equal(statusJson.decision.status, 'hard_blocked');
    assert.ok(statusJson.decision.dailyUsd >= 0.05);

    // Relax quota back so later tests aren't blocked
    await fetch(`${hub.url}/api/finops/quotas`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ workspaceDir: hub.workspaceDir, dailyUsdLimit: 50, weeklyUsdLimit: 200 }),
    });

    // 2. Worker HMAC signing + trustTier + taints/tolerations
    const secret = 'worker-super-secret-v49';
    const regRes = await fetch(`${hub.url}/api/workers/register`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'gpu-trusted-worker',
        tags: ['gpu', 'linux'],
        trustTier: 'trusted',
        taints: ['gpu-dedicated'],
        signingSecret: secret,
      }),
    });
    assert.equal(regRes.status, 201);
    const regJson = (await regRes.json()) as { worker: { id: string; hasSigningSecret: boolean; trustTier: string } };
    assert.equal(regJson.worker.hasSigningSecret, true);
    assert.equal(regJson.worker.trustTier, 'trusted');
    const workerId = regJson.worker.id;

    // Unsigned heartbeat must be rejected with 401
    const unsignedHb = await fetch(`${hub.url}/api/workers/${workerId}/heartbeat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ status: 'online' }),
    });
    assert.equal(unsignedHb.status, 401);

    // Valid HMAC-signed heartbeat succeeds
    const hbBody = JSON.stringify({ status: 'online' });
    const signedHb = await fetch(`${hub.url}/api/workers/${workerId}/heartbeat`, {
      method: 'POST',
      headers: { ...headers, ...signWorkerRequest(secret, workerId, hbBody) },
      body: hbBody,
    });
    assert.equal(signedHb.status, 200);

    // Enqueue a job WITHOUT gpu-dedicated toleration -> tainted worker must NOT claim it
    const job1Res = await fetch(`${hub.url}/api/workers/jobs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        requiredTags: ['gpu'],
        requiredTrustTier: 'trusted',
        repoDir: hub.workspaceDir,
        command: 'echo untolerated',
      }),
    });
    assert.equal(job1Res.status, 201);

    const claimBody = JSON.stringify({ leaseSec: 60 });
    const claimMiss = await fetch(`${hub.url}/api/workers/${workerId}/claim`, {
      method: 'POST',
      headers: { ...headers, ...signWorkerRequest(secret, workerId, claimBody) },
      body: claimBody,
    });
    assert.equal(claimMiss.status, 200);
    const claimMissJson = (await claimMiss.json()) as { job: unknown };
    assert.equal(claimMissJson.job, null);

    // Enqueue a job WITH gpu-dedicated toleration -> tainted trusted worker claims it
    const job2Res = await fetch(`${hub.url}/api/workers/jobs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        requiredTags: ['gpu'],
        requiredTrustTier: 'trusted',
        tolerations: ['gpu-dedicated'],
        repoDir: hub.workspaceDir,
        command: 'echo tolerated',
      }),
    });
    assert.equal(job2Res.status, 201);
    const job2Json = (await job2Res.json()) as { job: { id: string } };

    const claimHit = await fetch(`${hub.url}/api/workers/${workerId}/claim`, {
      method: 'POST',
      headers: { ...headers, ...signWorkerRequest(secret, workerId, claimBody) },
      body: claimBody,
    });
    assert.equal(claimHit.status, 200);
    const claimHitJson = (await claimHit.json()) as { job: { id: string } | null };
    assert.equal(claimHitJson.job?.id, job2Json.job.id);

    // M49: Live worker log ingestion (with DLP redaction) + SSE/JSON stream
    const logBody = JSON.stringify({
      stream: 'stdout',
      chunk: 'running step 1 with leaked token sk-1234567890abcdef1234567890abcdef',
    });
    const logPost = await fetch(`${hub.url}/api/workers/jobs/${job2Json.job.id}/logs`, {
      method: 'POST',
      headers: { ...headers, ...signWorkerRequest(secret, workerId, logBody) },
      body: logBody,
    });
    assert.equal(logPost.status, 201);

    const logStreamJson = await fetch(`${hub.url}/api/workers/jobs/${job2Json.job.id}/logs/stream?format=json`, {
      headers,
    });
    assert.equal(logStreamJson.status, 200);
    const logsData = (await logStreamJson.json()) as { logs: Array<{ chunk: string }> };
    assert.equal(logsData.logs.length, 1);
    assert.ok(!logsData.logs[0]!.chunk.includes('sk-1234567890abcdef'));

    // 3. 11-point Governance Doctor check
    const docRes = await fetch(`${hub.url}/api/ops/doctor?repoDir=${encodeURIComponent(hub.workspaceDir)}`, { headers });
    assert.equal(docRes.status, 200);
    const docJson = (await docRes.json()) as { checks: Array<{ id: string }> };
    assert.equal(docJson.checks.length, 11);
    assert.ok(docJson.checks.some((c) => c.id === 'quota_and_worker_trust'));
  });

  it('M47 & M48: executes Overnight Autonomous Flywheel sweep and Real-World Repo Benchmark leaderboard', async () => {
    // Seed a failed turn replay snapshot (verifyOk = false)
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Overnight Flywheel Session', workspaceDir: hub.workspaceDir }),
    });
    const sess = (await sessRes.json()) as { id: string };

    const snapRes = await fetch(`${hub.url}/api/sessions/${sess.id}/replay/snapshots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        turnIndex: 1,
        agentId: 'codex',
        modelId: 'gpt-6-luna',
        outputText: 'TypeError: cannot read property of undefined',
        verifyOk: false,
        estimatedUsd: 0.012,
        durationMs: 900,
      }),
    });
    assert.equal(snapRes.status, 201);

    // Run overnight autonomous flywheel sweep
    const overnightRes = await fetch(`${hub.url}/api/flywheel/overnight/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ lookbackHours: 24, maxCases: 5, maxBudgetUsd: 1.0 }),
    });
    assert.equal(overnightRes.status, 201);
    const overnightJson = (await overnightRes.json()) as {
      ok: boolean;
      report: { scannedFailures: number; promotedCount: number; sweptCount: number; digestMarkdown: string };
    };
    assert.equal(overnightJson.ok, true);
    assert.ok(overnightJson.report.scannedFailures >= 1);
    assert.ok(overnightJson.report.sweptCount >= 1);
    assert.ok(overnightJson.report.digestMarkdown.includes('夜间自治飞轮巡检简报'));

    const reportsRes = await fetch(`${hub.url}/api/flywheel/overnight/reports`, { headers });
    assert.equal(reportsRes.status, 200);
    const reportsJson = (await reportsRes.json()) as { reports: unknown[] };
    assert.ok(reportsJson.reports.length >= 1);

    // M48: Run real-world mini-repo benchmark harness
    const benchRes = await fetch(`${hub.url}/api/benchmarks/repo/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ suiteName: 'ci-v49-bench', candidateArms: ['codex', 'gemini', 'workbuddy'] }),
    });
    assert.equal(benchRes.status, 201);
    const benchJson = (await benchRes.json()) as {
      ok: boolean;
      run: {
        taskCount: number;
        costDeltaPct: number;
        strategies: Array<{ strategy: string; passAt1Pct: number }>;
      };
    };
    assert.equal(benchJson.ok, true);
    assert.equal(benchJson.run.taskCount, 3);
    assert.equal(benchJson.run.strategies.length, 2);
    assert.ok(benchJson.run.strategies.every((s) => s.passAt1Pct === 100));
    assert.ok(benchJson.run.costDeltaPct < 0);

    const lbRes = await fetch(`${hub.url}/api/benchmarks/repo/leaderboard`, { headers });
    assert.equal(lbRes.status, 200);
    const lbJson = (await lbRes.json()) as { latest: { suiteName: string } | null };
    assert.equal(lbJson.latest?.suiteName, 'ci-v49-bench');
  });

  it('M49: generates Slack/Feishu approval cards, verifies Slack HMAC signature, and exposes OpenAPI 4.9.0', async () => {
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'ChatOps Card Session', workspaceDir: hub.workspaceDir }),
    });
    const sess = (await sessRes.json()) as { id: string };

    // Create pending write proposal
    const writeRes = await fetch(`${hub.url}/api/writes/propose`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: sess.id,
        targetPath: `${hub.workspaceDir}/chatops-test.txt`,
        content: 'approved via slack',
        requestedBy: 'codex',
        reason: 'test',
      }),
    });
    assert.equal(writeRes.status, 201);
    const writeBody = (await writeRes.json()) as { id?: string; proposal?: { id: string } };
    const writeProposal = { id: writeBody.proposal?.id || writeBody.id || '' };
    assert.ok(writeProposal.id);

    // Generate Slack & Feishu approval cards
    const slackCardRes = await fetch(`${hub.url}/api/approvals/chatops/card`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        platform: 'slack',
        kind: 'write',
        targetId: writeProposal.id,
        title: 'Write chatops-test.txt',
      }),
    });
    assert.equal(slackCardRes.status, 201);
    const slackCard = (await slackCardRes.json()) as {
      card: { blocks: unknown[] };
      actionTokens: { approve: string; reject: string };
    };
    assert.ok(Array.isArray(slackCard.card.blocks));

    const feishuCardRes = await fetch(`${hub.url}/api/approvals/chatops/card`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        platform: 'feishu',
        kind: 'write',
        targetId: writeProposal.id,
        title: 'Write chatops-test.txt',
      }),
    });
    assert.equal(feishuCardRes.status, 201);
    const feishuCard = (await feishuCardRes.json()) as { card: { header: unknown; elements: unknown[] } };
    assert.ok(Array.isArray(feishuCard.card.elements));

    // Set signing secret and verify invalid Slack signature is rejected (401)
    const chatopsSecret = 'slack-signing-secret-v49';
    hub.instance.ctx.store.setMeta('chatops_signing_secret', chatopsSecret);
    const cbBody = JSON.stringify({ actionToken: slackCard.actionTokens.approve, actor: 'slack:u1' });
    const ts = String(Math.floor(Date.now() / 1000));

    const badCb = await fetch(`${hub.url}/api/approvals/chatops/callback`, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Slack-Request-Timestamp': ts,
        'X-Slack-Signature': 'v0=deadbeef',
      },
      body: cbBody,
    });
    assert.equal(badCb.status, 401);

    // Valid Slack v0= HMAC signature executes approval
    const validSig = `v0=${crypto.createHmac('sha256', chatopsSecret).update(`v0:${ts}:${cbBody}`, 'utf8').digest('hex')}`;
    const okCb = await fetch(`${hub.url}/api/approvals/chatops/callback`, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Slack-Request-Timestamp': ts,
        'X-Slack-Signature': validSig,
      },
      body: cbBody,
    });
    assert.equal(okCb.status, 200);

    // Replay of same token is blocked with 409
    const replayCb = await fetch(`${hub.url}/api/approvals/chatops/callback`, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Slack-Request-Timestamp': ts,
        'X-Slack-Signature': validSig,
      },
      body: cbBody,
    });
    assert.equal(replayCb.status, 409);

    // OpenAPI version is 4.9.0
    const oaRes = await fetch(`${hub.url}/api/openapi.json`, { headers });
    assert.equal(oaRes.status, 200);
    const oa = (await oaRes.json()) as { info: { version: string }; paths: Record<string, unknown> };
    assert.equal(oa.info.version, '4.9.0');
    assert.ok(oa.paths['/api/finops/quotas']);
    assert.ok(oa.paths['/api/flywheel/overnight/run']);
    assert.ok(oa.paths['/api/benchmarks/repo/leaderboard']);
  });
});

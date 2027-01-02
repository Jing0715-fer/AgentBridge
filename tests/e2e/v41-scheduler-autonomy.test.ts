import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { computeNextCronRun, validateCronExpression } from '../../src/server/control-plane/cron-parser.js';
import {
  addOutboundWebhook,
  dispatchOutboundEvent,
  verifyOutboundSignature,
} from '../../src/server/control-plane/outbound-webhook.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', '..', 'bridge-cli.mjs');

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

describe('v4.1 Scheduler & Autonomous Cron Engine E2E', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    process.env.AGENT_BRIDGE_ALLOW_FAST_INTERVAL = '1';
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
  });

  after(async () => {
    delete process.env.AGENT_BRIDGE_ALLOW_FAST_INTERVAL;
    await hub.close();
  });

  it('1. validates 5-field Cron expressions, performs Schedule CRUD, and runs ops.backup_verify', async () => {
    assert.equal(validateCronExpression('0 3 * * *').ok, true);
    assert.equal(validateCronExpression('*/15 9-17 * * 1-5').ok, true);
    assert.equal(validateCronExpression('@daily').ok, true);
    assert.equal(validateCronExpression('invalid cron').ok, false);

    const next = computeNextCronRun('30 4 * * *', new Date('2026-01-01T02:00:00.000Z'), 'UTC');
    assert.equal(next.toISOString(), '2026-01-01T04:30:00.000Z');

    // Presets
    const presetsRes = await fetch(`${hub.url}/api/control-plane/schedules/presets`, { headers: hub.authHeaders });
    assert.equal(presetsRes.status, 200);
    const presetsData = (await presetsRes.json()) as { presets: Array<{ id: string }> };
    assert.equal(presetsData.presets.length, 4);

    // Create ops.backup_verify schedule
    const createRes = await fetch(`${hub.url}/api/control-plane/schedules`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'E2E Backup & Verify',
        jobType: 'ops.backup_verify',
        scheduleKind: 'cron',
        cronExpr: '0 3 * * *',
        payload: { label: 'e2e-sched', maxRetention: 5 },
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { id: string; nextRunAt: string | null };
    assert.ok(created.nextRunAt);

    // Update schedule
    const patchRes = await fetch(`${hub.url}/api/control-plane/schedules/${created.id}`, {
      method: 'PATCH',
      headers: hub.authHeaders,
      body: JSON.stringify({ cronExpr: '@daily' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { cronExpr: string };
    assert.equal(patched.cronExpr, '0 0 * * *');

    // Run immediately -> creates hot backup + verifies SHA-256 & integrity_check
    const runRes = await fetch(`${hub.url}/api/control-plane/schedules/${created.id}/run`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: '{}',
    });
    assert.equal(runRes.status, 200);
    const runData = (await runRes.json()) as { ok: boolean; run: { status: string; summary: string } };
    assert.equal(runData.ok, true);
    assert.equal(runData.run.status, 'succeeded');
    assert.ok(runData.run.summary.includes('SHA-256'));

    // List + runs ledger + delete
    const listRes = await fetch(`${hub.url}/api/control-plane/schedules`, { headers: hub.authHeaders });
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as { schedules: Array<{ id: string }> };
    assert.ok(listData.schedules.some((s) => s.id === created.id));

    const runsRes = await fetch(`${hub.url}/api/control-plane/schedules/${created.id}/runs`, {
      headers: hub.authHeaders,
    });
    const runsData = (await runsRes.json()) as { runs: Array<{ status: string }> };
    assert.equal(runsData.runs.length, 1);

    const delRes = await fetch(`${hub.url}/api/control-plane/schedules/${created.id}`, {
      method: 'DELETE',
      headers: hub.authHeaders,
    });
    assert.equal(delRes.status, 200);
  });

  it('2. enforces single-flight reentrancy lock (skipped_locked) and FinOps daily budget gate (skipped_budget)', async () => {
    const createRes = await fetch(`${hub.url}/api/control-plane/schedules`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'Slow Lock Test Job',
        jobType: 'ops.db_vacuum',
        scheduleKind: 'interval',
        intervalMs: 1000,
      }),
    });
    assert.equal(createRes.status, 201);
    const job = (await createRes.json()) as { id: string };

    // Register slow test executor to deterministically overlap two concurrent invocations
    let releaseFirst!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirst = resolve;
    });

    hub.instance.ctx.scheduler.registerExecutor('ops.db_vacuum', async () => {
      enteredFirst();
      await gatePromise;
      return { ok: true, estimatedUsd: 0, summary: 'slow vacuum completed' };
    });

    const p1 = hub.instance.ctx.scheduler.runJob(job.id, 'manual');
    await firstEntered;
    const r2 = await hub.instance.ctx.scheduler.runJob(job.id, 'interval');
    assert.equal(r2?.status, 'skipped_locked');

    releaseFirst();
    const r1 = await p1;
    assert.equal(r1?.status, 'succeeded');
    hub.instance.ctx.scheduler.clearCustomExecutors();

    // FinOps daily budget gate: seed today's turn_telemetry exceeding maxDailyUsd ($0.01)
    hub.instance.ctx.store.addTurnTelemetry({
      sessionId: null,
      messageId: null,
      agentId: 'codex',
      providerId: 'codex',
      model: 'gpt-6-luna',
      debatePreset: 'dev_pipeline',
      durationMs: 1200,
      promptChars: 50_000,
      replyChars: 20_000,
      estInputTokens: 200_000,
      estOutputTokens: 50_000,
      estimated: true,
      contextSavedChars: 0,
      verifyPassed: true,
    });

    const budgetJobRes = await fetch(`${hub.url}/api/control-plane/schedules`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'Budget Capped Job',
        jobType: 'ops.doctor_digest',
        scheduleKind: 'cron',
        cronExpr: '0 9 * * *',
        maxDailyUsd: 0.01,
      }),
    });
    assert.equal(budgetJobRes.status, 201);
    const budgetJob = (await budgetJobRes.json()) as { id: string };

    const budgetRunRes = await fetch(`${hub.url}/api/control-plane/schedules/${budgetJob.id}/run`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: '{}',
    });
    const budgetRunData = (await budgetRunRes.json()) as { skipped: boolean; run: { status: string } };
    assert.equal(budgetRunData.skipped, true);
    assert.equal(budgetRunData.run.status, 'skipped_budget');
  });

  it('3. trips circuit breaker on consecutive failures, signs schedule.paused webhook, and replays failed dead-letters', async () => {
    const secret = 'sched_e2e_webhook_secret_123';
    const received: Array<{ event: string; rawBody: string; sig: string }> = [];
    let rejectDelivery = false;

    const receiver = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (rejectDelivery) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end('{"error":"temporarily unavailable"}');
          return;
        }
        received.push({
          event: String(req.headers['x-agentbridge-event'] || ''),
          rawBody,
          sig: String(req.headers['x-agentbridge-signature-256'] || ''),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
    const receiverPort = (receiver.address() as { port: number }).port;
    const receiverUrl = `http://127.0.0.1:${receiverPort}/hook`;

    try {
      addOutboundWebhook(hub.instance.ctx.store, {
        url: receiverUrl,
        secret,
        events: ['schedule.failed', 'schedule.paused', 'schedule.completed'],
      });

      // Create a failing session.run job (missing prompt -> deterministic failure) with threshold = 2
      const failJobRes = await fetch(`${hub.url}/api/control-plane/schedules`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          name: 'Flaky Breaker Job',
          jobType: 'session.run',
          scheduleKind: 'cron',
          cronExpr: '0 2 * * *',
          maxConsecutiveFailures: 2,
          payload: { title: 'Broken', prompt: '' },
        }),
      });
      assert.equal(failJobRes.status, 201);
      const failJob = (await failJobRes.json()) as { id: string };

      // Failure 1 -> still enabled
      const run1 = (await (
        await fetch(`${hub.url}/api/control-plane/schedules/${failJob.id}/run`, {
          method: 'POST',
          headers: hub.authHeaders,
          body: '{}',
        })
      ).json()) as { ok: boolean; job: { enabled: boolean; consecutiveFailures: number } };
      assert.equal(run1.ok, false);
      assert.equal(run1.job.enabled, true);
      assert.equal(run1.job.consecutiveFailures, 1);

      // Failure 2 -> circuit breaker trips enabled=false + emits signed schedule.paused
      const run2 = (await (
        await fetch(`${hub.url}/api/control-plane/schedules/${failJob.id}/run`, {
          method: 'POST',
          headers: hub.authHeaders,
          body: '{}',
        })
      ).json()) as { ok: boolean; job: { enabled: boolean; consecutiveFailures: number } };
      assert.equal(run2.ok, false);
      assert.equal(run2.job.enabled, false);
      assert.equal(run2.job.consecutiveFailures, 2);

      const pausedEvent = received.find((r) => r.event === 'schedule.paused');
      assert.ok(pausedEvent, 'Expected signed schedule.paused webhook event');
      assert.equal(verifyOutboundSignature(pausedEvent.rawBody, secret, pausedEvent.sig), true);

      // Now simulate dead-letter webhook failure, then recover receiver & run ops.webhook_replay_failed
      rejectDelivery = true;
      await dispatchOutboundEvent(hub.instance.ctx.store, 'schedule.completed', { testDeadLetter: true });
      rejectDelivery = false;

      const beforeCount = received.length;
      const replayJobRes = await fetch(`${hub.url}/api/control-plane/schedules`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          name: 'Dead-Letter Replay Job',
          jobType: 'ops.webhook_replay_failed',
          scheduleKind: 'cron',
          cronExpr: '*/30 * * * *',
          payload: { maxBatch: 10, lookbackHours: 24 },
        }),
      });
      const replayJob = (await replayJobRes.json()) as { id: string };
      const replayRun = (await (
        await fetch(`${hub.url}/api/control-plane/schedules/${replayJob.id}/run`, {
          method: 'POST',
          headers: hub.authHeaders,
          body: '{}',
        })
      ).json()) as { ok: boolean; run: { status: string; summary: string } };
      assert.equal(replayRun.ok, true);
      assert.equal(replayRun.run.status, 'succeeded');
      assert.ok(received.length > beforeCount, 'Dead-letter webhook should have been replayed cleanly');
    } finally {
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
  });

  it('4. syncs .agentbridge.json Schedule-as-Code and enforces Git HEAD onlyWhenRepoChanged gate', async () => {
    const repoDir = path.join(hub.workspaceDir, 'sched-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    await runGit(repoDir, ['init', '-b', 'main']);
    await runGit(repoDir, ['config', 'user.email', 'sched@agentbridge.local']);
    await runGit(repoDir, ['config', 'user.name', 'Scheduler Test']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# v1\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, '.agentbridge.json'),
      JSON.stringify(
        {
          name: 'sched-repo',
          schedules: [
            {
              id: 'change-gated-digest',
              name: 'Change Gated Digest',
              jobType: 'ops.doctor_digest',
              cron: '0 2 * * *',
              enabled: true,
              onlyWhenRepoChanged: true,
              payload: { days: 7 },
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
    await runGit(repoDir, ['add', '.']);
    await runGit(repoDir, ['commit', '-m', 'init repo']);

    const syncRes = await fetch(`${hub.url}/api/control-plane/schedules/sync-repo`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ repoDir }),
    });
    assert.equal(syncRes.status, 200);
    const syncData = (await syncRes.json()) as { upserted: Array<{ id: string; source: string }> };
    assert.equal(syncData.upserted.length, 1);
    assert.equal(syncData.upserted[0]!.source, 'repo_config');
    const jobId = syncData.upserted[0]!.id;

    // 1st periodic trigger: no lastSeenCommit yet -> runs & captures commit 1
    const first = await hub.instance.ctx.scheduler.runJob(jobId, 'cron');
    assert.equal(first?.status, 'succeeded');
    assert.ok(first?.repoCommit);

    // 2nd periodic trigger: same HEAD -> skipped_unchanged
    const second = await hub.instance.ctx.scheduler.runJob(jobId, 'cron');
    assert.equal(second?.status, 'skipped_unchanged');
    assert.equal(second?.estimatedUsd, 0);

    // Add a new commit -> 3rd periodic trigger runs again!
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# v2\n', 'utf8');
    await runGit(repoDir, ['add', 'README.md']);
    await runGit(repoDir, ['commit', '-m', 'second commit']);

    const third = await hub.instance.ctx.scheduler.runJob(jobId, 'cron');
    assert.equal(third?.status, 'succeeded');
    assert.notEqual(third?.repoCommit, first?.repoCommit);
  });

  it('5. supports bridge-cli.mjs cron subcommands and exposes scheduler_health in Governance Doctor', async () => {
    const connFlags = ['--host', '127.0.0.1', '--port', String(hub.port), '--token', hub.token];

    // cron add
    const addOut = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'cron', 'add', '--name', 'CLI Vacuum', '--type', 'ops.db_vacuum', '--cron', '@weekly', ...connFlags],
      { windowsHide: true }
    );
    const added = JSON.parse(addOut.stdout) as { id: string; name: string };
    assert.equal(added.name, 'CLI Vacuum');

    // cron list
    const listOut = await execFileAsync(process.execPath, [CLI_PATH, 'cron', 'list', ...connFlags], {
      windowsHide: true,
    });
    const listJson = JSON.parse(listOut.stdout) as { schedules: Array<{ id: string }> };
    assert.ok(listJson.schedules.some((s) => s.id === added.id));

    // cron run
    const runOut = await execFileAsync(process.execPath, [CLI_PATH, 'cron', 'run', added.id, ...connFlags], {
      windowsHide: true,
    });
    const runJson = JSON.parse(runOut.stdout) as { ok: boolean; run: { status: string } };
    assert.equal(runJson.ok, true);
    assert.equal(runJson.run.status, 'succeeded');

    // cron pause & resume
    const pauseOut = await execFileAsync(process.execPath, [CLI_PATH, 'cron', 'pause', added.id, ...connFlags], {
      windowsHide: true,
    });
    assert.equal((JSON.parse(pauseOut.stdout) as { enabled: boolean }).enabled, false);

    const resumeOut = await execFileAsync(process.execPath, [CLI_PATH, 'cron', 'resume', added.id, ...connFlags], {
      windowsHide: true,
    });
    assert.equal((JSON.parse(resumeOut.stdout) as { enabled: boolean }).enabled, true);

    // cron history
    const histOut = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'cron', 'history', added.id, '--limit', '10', ...connFlags],
      { windowsHide: true }
    );
    const histJson = JSON.parse(histOut.stdout) as { runs: Array<{ status: string }> };
    assert.equal(histJson.runs.length, 1);

    // Governance Doctor check #6: scheduler_health
    const docRes = await fetch(`${hub.url}/api/ops/doctor`, { headers: hub.authHeaders });
    assert.equal(docRes.status, 200);
    const docData = (await docRes.json()) as { checks: Array<{ id: string; status: string; detail: string }> };
    assert.equal(docData.checks.length, 6);
    const schedCheck = docData.checks.find((c) => c.id === 'scheduler_health');
    assert.ok(schedCheck, 'Expected 6th check scheduler_health in Governance Doctor');
    // Subtest 3 tripped 1 circuit breaker -> scheduler_health should warn with cron history guidance
    assert.equal(schedCheck.status, 'warn');
    assert.ok(schedCheck.detail.includes('bridge-cli.mjs cron history'));
  });
});

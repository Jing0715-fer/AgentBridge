import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);

describe('v4.0 Backup Verify, Webhook Replay, FinOps Trends, Governance Doctor & Worktree Split E2E', () => {
  let hub: IsolatedTestHub;
  let tempRepoDir: string;
  let sessionId = '';
  let latestBackupFile = '';

  const api = (endpoint: string, init: RequestInit = {}) =>
    fetch(`${hub.url}${endpoint}`, {
      ...init,
      headers: { ...hub.authHeaders, ...(init.headers as Record<string, string> | undefined) },
    });

  before(async () => {
    hub = await createIsolatedTestHub();
    tempRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v40-repo-'));
    fs.writeFileSync(
      path.join(tempRepoDir, '.agentbridge.json'),
      JSON.stringify(
        {
          name: 'v40-doctor-repo',
          blastRadius: { maxFilesChanged: 5, allowedGlobs: ['src/**'] },
          budgetPolicy: { maxEstimatedUsd: 1.5, maxEstimatedTokens: 50000 },
        },
        null,
        2
      ),
      'utf8'
    );

    const createRes = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        title: 'v40-e2e-session',
        goal: 'verify v4.0 governance suite',
        workspaceDir: tempRepoDir,
        participants: ['gemini'],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { id: string };
    sessionId = created.id;
  });

  after(async () => {
    await hub.close();
    fs.rmSync(tempRepoDir, { recursive: true, force: true });
  });

  it('1. SQLite Hot Backup Integrity Verification (valid + tamper detection) & DB Health', async () => {
    const bkpRes = await api('/api/ops/backup', {
      method: 'POST',
      body: JSON.stringify({ label: 'v40check' }),
    });
    assert.equal(bkpRes.status, 201);
    const bkp = (await bkpRes.json()) as { backup: { filename: string } };
    latestBackupFile = bkp.backup.filename;

    const healthRes = await api('/api/ops/db/health');
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { dbSizeBytes: number; backupCount: number; latestBackup: { filename: string } | null };
    assert.ok(health.dbSizeBytes > 0);
    assert.ok(health.backupCount >= 1);
    assert.equal(health.latestBackup?.filename, latestBackupFile);

    const verifyRes = await api(`/api/ops/backups/${encodeURIComponent(latestBackupFile)}/verify`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(verifyRes.status, 200);
    const verify = (await verifyRes.json()) as { ok: boolean; sha256Valid: boolean; integrityOk: boolean; tableCount: number };
    assert.equal(verify.ok, true);
    assert.equal(verify.sha256Valid, true);
    assert.equal(verify.integrityOk, true);
    assert.ok(verify.tableCount >= 5);

    // Tamper the .sha256 sidecar and confirm 422 detection, then restore it
    const shaFile = path.join(hub.dataDir, 'backups', `${latestBackupFile}.sha256`);
    const origSha = fs.readFileSync(shaFile, 'utf8');
    fs.writeFileSync(shaFile, `${'0'.repeat(64)}  ${latestBackupFile}\n`, 'utf8');
    const badRes = await api(`/api/ops/backups/${encodeURIComponent(latestBackupFile)}/verify`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(badRes.status, 422);
    const bad = (await badRes.json()) as { ok: boolean; sha256Valid: boolean };
    assert.equal(bad.ok, false);
    assert.equal(bad.sha256Valid, false);
    fs.writeFileSync(shaFile, origSha, 'utf8');
  });

  it('2. Outbound Webhook Delivery Audit Log & Dead-Letter Replay', async () => {
    // Start a temporary server that returns 500 on first attempt, then 200 on replay
    let attempt = 0;
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        attempt += 1;
        res.writeHead(attempt === 1 ? 500 : 200, { Connection: 'close' });
        res.end(attempt === 1 ? 'fail' : 'ok');
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;

      const subRes = await api('/api/control-plane/outbound-webhooks', {
        method: 'POST',
        body: JSON.stringify({
          url: `http://127.0.0.1:${port}/hook`,
          events: ['delivery.merged'],
          secret: 'v40-replay-secret',
        }),
      });
      assert.equal(subRes.status, 201);

      // Dispatch real (dryRun: false) -> server responds 500
      const testRes = await api('/api/control-plane/outbound-webhooks/test', {
        method: 'POST',
        body: JSON.stringify({ event: 'delivery.merged', dryRun: false, payload: { sessionId } }),
      });
      assert.equal(testRes.status, 200);
      const testData = (await testRes.json()) as { receipts: Array<{ deliveryId: string; ok: boolean; statusCode: number }> };
      assert.equal(testData.receipts.length, 1);
      assert.equal(testData.receipts[0].ok, false);
      assert.equal(testData.receipts[0].statusCode, 500);

      const listRes = await api('/api/control-plane/outbound-webhooks/deliveries?limit=10');
      assert.equal(listRes.status, 200);
      const listData = (await listRes.json()) as { deliveries: Array<{ deliveryId: string; ok: boolean }> };
      const failedId = testData.receipts[0].deliveryId;
      assert.ok(listData.deliveries.some((d) => d.deliveryId === failedId && !d.ok));

      // Replay the failed delivery -> server responds 200
      const replayRes = await api(`/api/control-plane/outbound-webhooks/deliveries/${failedId}/replay`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      assert.equal(replayRes.status, 200);
      const replayData = (await replayRes.json()) as { ok: boolean; delivery: { ok: boolean; replayedFrom: string; statusCode: number } };
      assert.equal(replayData.ok, true);
      assert.equal(replayData.delivery.replayedFrom, failedId);
      assert.equal(replayData.delivery.statusCode, 200);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('3. FinOps Multi-Day Cost Trends & Anomaly Flagging', async () => {
    hub.instance.ctx.store.addTurnTelemetry({
      sessionId,
      messageId: null,
      agentId: 'gemini',
      providerId: 'gemini',
      model: 'Helium',
      debatePreset: 'balanced',
      durationMs: 1450,
      promptChars: 2400,
      replyChars: 1200,
      estInputTokens: 600,
      estOutputTokens: 300,
      estimated: false,
      contextSavedChars: 500,
      verifyPassed: true,
    });

    const trendsRes = await api('/api/benchmarks/cost-trends?days=7&threshold=0.0001');
    assert.equal(trendsRes.status, 200);
    const trends = (await trendsRes.json()) as {
      days: number;
      series: Array<{ date: string; turns: number; anomaly: boolean }>;
      summary: { totalTurns: number; totalEstimatedUsd: number; anomalyDays: number };
    };
    assert.equal(trends.days, 7);
    assert.equal(trends.series.length, 7);
    assert.ok(trends.summary.totalTurns >= 1);
    assert.ok(trends.summary.totalEstimatedUsd > 0);
    assert.ok(trends.summary.anomalyDays >= 1);
  });

  it('4. Governance Doctor API & bridge-cli.mjs doctor subcommand + sessions-worktree route', async () => {
    const docRes = await api(`/api/ops/doctor?repoDir=${encodeURIComponent(tempRepoDir)}`);
    assert.equal(docRes.status, 200);
    const doc = (await docRes.json()) as { ok: boolean; checks: Array<{ id: string; status: string }> };
    assert.equal(doc.ok, true);
    assert.equal(doc.checks.find((c) => c.id === 'policy_as_code')?.status, 'pass');
    assert.equal(doc.checks.find((c) => c.id === 'hot_backup_integrity')?.status, 'pass');

    const cliPath = path.resolve('bridge-cli.mjs');
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliPath, 'doctor', '--repo', tempRepoDir, '--host', '127.0.0.1', '--port', String(hub.port), '--token', hub.token],
      { encoding: 'utf8' }
    );
    const cliDoc = JSON.parse(stdout) as { ok: boolean; checks: unknown[] };
    assert.equal(cliDoc.ok, true);
    assert.equal(cliDoc.checks.length, 5);

    // Verify modularized sessions-worktree route is wired
    const diffRes = await api(`/api/sessions/${sessionId}/worktree/diff`);
    assert.equal(diffRes.status, 400);
  });
});

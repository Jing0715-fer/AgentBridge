import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);

describe('v3.9 Policy-as-Code, SQLite Hot Backup, FinOps CSV, Session Webhook & DevOps CLI E2E', () => {
  let hub: IsolatedTestHub;
  let tempRepoDir: string;
  let sessionId = '';

  const api = (endpoint: string, init: RequestInit = {}) =>
    fetch(`${hub.url}${endpoint}`, {
      ...init,
      headers: { ...hub.authHeaders, ...(init.headers as Record<string, string> | undefined) },
    });

  before(async () => {
    hub = await createIsolatedTestHub();
    tempRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v39-repo-'));
    fs.writeFileSync(
      path.join(tempRepoDir, '.agentbridge.json'),
      JSON.stringify(
        {
          name: 'v39-policy-repo',
          blastRadius: {
            maxFilesChanged: 1,
            allowedGlobs: ['src/**'],
            lockSensitiveFiles: true,
            blockTestTampering: true,
          },
          budgetPolicy: {
            maxEstimatedUsd: 0.77,
            maxEstimatedTokens: 12345,
            maxTotalDurationSec: 240,
            maxConsecutiveFailures: 2,
          },
        },
        null,
        2
      ),
      'utf8'
    );
  });

  after(async () => {
    await hub.close();
    fs.rmSync(tempRepoDir, { recursive: true, force: true });
  });

  it('1. Policy-as-Code (.agentbridge.json) auto-applies budgetPolicy and blastRadius rules', async () => {
    const createRes = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        title: 'v39-policy-session',
        goal: 'verify .agentbridge.json policy-as-code',
        workspaceDir: tempRepoDir,
        participants: ['gemini'],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      id: string;
      budgetPolicy: { maxEstimatedUsd: number; maxEstimatedTokens: number };
    };
    sessionId = created.id;
    assert.equal(created.budgetPolicy.maxEstimatedUsd, 0.77);
    assert.equal(created.budgetPolicy.maxEstimatedTokens, 12345);

    // 2 files exceeds repo maxFilesChanged=1
    const tooManyRes = await api(`/api/sessions/${sessionId}/blast-radius-check`, {
      method: 'POST',
      body: JSON.stringify({ changedFiles: ['src/a.ts', 'src/b.ts'] }),
    });
    assert.equal(tooManyRes.status, 422);
    const tooMany = (await tooManyRes.json()) as { ok: boolean; violations: Array<{ code: string }> };
    assert.equal(tooMany.ok, false);
    assert.ok(tooMany.violations.some((v) => v.code === 'max_files_exceeded'));

    // File outside allowedGlobs=['src/**']
    const outsideRes = await api(`/api/sessions/${sessionId}/blast-radius-check`, {
      method: 'POST',
      body: JSON.stringify({ changedFiles: ['docs/readme.md'] }),
    });
    assert.equal(outsideRes.status, 422);
    const outside = (await outsideRes.json()) as { ok: boolean; violations: Array<{ code: string }> };
    assert.equal(outside.ok, false);
    assert.ok(outside.violations.some((v) => v.code === 'disallowed_path'));

    // 1 file inside src/** passes
    const okRes = await api(`/api/sessions/${sessionId}/blast-radius-check`, {
      method: 'POST',
      body: JSON.stringify({ changedFiles: ['src/app.ts'] }),
    });
    assert.equal(okRes.status, 200);
    const okData = (await okRes.json()) as { ok: boolean };
    assert.equal(okData.ok, true);
  });

  it('2. SQLite WAL Checkpoint, VACUUM & Hot Backup Snapshot with retention pruning', async () => {
    const vacRes = await api('/api/ops/db/vacuum', { method: 'POST', body: '{}' });
    assert.equal(vacRes.status, 200);
    const vac = (await vacRes.json()) as { ok: boolean; dbSizeBytesAfter: number };
    assert.equal(vac.ok, true);
    assert.ok(vac.dbSizeBytesAfter > 0);

    const b1Res = await api('/api/ops/backup', {
      method: 'POST',
      body: JSON.stringify({ label: 'snap1', maxRetention: 1 }),
    });
    assert.equal(b1Res.status, 201);
    const b1 = (await b1Res.json()) as { ok: boolean; backup: { filename: string; sha256: string; sizeBytes: number } };
    assert.equal(b1.ok, true);
    assert.match(b1.backup.sha256, /^[0-9a-f]{64}$/);
    assert.ok(b1.backup.sizeBytes > 0);

    // Second backup with maxRetention=1 should prune the first
    await new Promise((r) => setTimeout(r, 25));
    const b2Res = await api('/api/ops/backup', {
      method: 'POST',
      body: JSON.stringify({ label: 'snap2', maxRetention: 1 }),
    });
    assert.equal(b2Res.status, 201);
    const b2 = (await b2Res.json()) as { ok: boolean; prunedCount: number; totalBackups: number };
    assert.equal(b2.prunedCount, 1);
    assert.equal(b2.totalBackups, 1);

    const listRes = await api('/api/ops/backups');
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as { backups: Array<{ filename: string; sha256: string }> };
    assert.equal(listData.backups.length, 1);
    assert.ok(listData.backups[0].filename.includes('snap2'));
  });

  it('3. FinOps Cost Attribution CSV Export returns valid CSV rows', async () => {
    hub.instance.ctx.store.addTurnTelemetry({
      sessionId,
      messageId: null,
      agentId: 'gemini',
      providerId: 'gemini',
      model: 'Helium',
      debatePreset: 'balanced',
      durationMs: 1200,
      promptChars: 800,
      replyChars: 400,
      estInputTokens: 200,
      estOutputTokens: 100,
      estimated: false,
      contextSavedChars: 300,
      verifyPassed: true,
    });

    const csvRes = await api('/api/benchmarks/cost-attribution.csv');
    assert.equal(csvRes.status, 200);
    assert.ok((csvRes.headers.get('content-type') || '').includes('text/csv'));
    const csvText = await csvRes.text();
    const lines = csvText.trim().split('\n');
    assert.equal(lines[0], 'scope,key,label,turns,tokens,estimatedUsd');
    assert.ok(lines.some((l) => l.startsWith('provider,gemini,gemini,')));
    assert.ok(lines.some((l) => l.startsWith(`session,${sessionId},`)));
  });

  it('4. GovernanceRepo facade & session.completed signed outbound webhook', async () => {
    const store = hub.instance.ctx.store;
    const now = new Date().toISOString();
    store.upsertWatchdog({
      id: 'wd_v39_test',
      name: 'v39-wd',
      workspaceDir: tempRepoDir,
      command: 'echo ok',
      intervalSec: 300,
      enabled: false,
      runCount: 0,
      failCount: 0,
      lastRunAt: null,
      lastOk: null,
      lastExitCode: null,
      lastDurationMs: null,
      lastOutput: '',
      createdAt: now,
    });
    assert.equal(store.getWatchdog('wd_v39_test')?.name, 'v39-wd');
    assert.equal(store.deleteWatchdog('wd_v39_test'), true);

    // Spin up a local loopback webhook receiver
    let receivedBody = '';
    let receivedSig = '';
    let receivedEvent = '';
    const srv = http.createServer();
    const receivedPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for session.completed webhook')), 5000);
      srv.on('request', (req, res) => {
        let chunks = '';
        req.on('data', (c) => {
          chunks += c;
        });
        req.on('end', () => {
          receivedBody = chunks;
          receivedSig = String(req.headers['x-agentbridge-signature-256'] || '');
          receivedEvent = String(req.headers['x-agentbridge-event'] || '');
          res.writeHead(200, { Connection: 'close' });
          res.end('ok');
          clearTimeout(timer);
          resolve();
        });
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const secret = 'v39-test-webhook-secret-123456';
      const subRes = await api('/api/control-plane/outbound-webhooks', {
        method: 'POST',
        body: JSON.stringify({
          url: `http://127.0.0.1:${port}/hook`,
          events: ['session.completed'],
          secret,
        }),
      });
      assert.equal(subRes.status, 201);
      const sess = store.getSession(sessionId);
      assert.ok(sess);
      hub.instance.ctx.orchestrator.finalizeSession(sess, 'v3.9 E2E test complete');
      await receivedPromise;
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    assert.equal(receivedEvent, 'session.completed');
    const expectedSig =
      'sha256=' +
      crypto.createHmac('sha256', 'v39-test-webhook-secret-123456').update(receivedBody, 'utf8').digest('hex');
    assert.equal(receivedSig, expectedSig);
    const parsedPayload = JSON.parse(receivedBody) as { event: string; payload: { sessionId: string; reason: string } };
    assert.equal(parsedPayload.event, 'session.completed');
    assert.equal(parsedPayload.payload.sessionId, sessionId);
  });

  it('5. DevOps CLI (bridge-cli.mjs) subcommands execute against live hub', async () => {
    const cliPath = path.resolve('bridge-cli.mjs');
    const commonArgs = ['--host', '127.0.0.1', '--port', String(hub.port), '--token', hub.token];

    const { stdout: paretoOut } = await execFileAsync(process.execPath, [cliPath, 'pareto', ...commonArgs], {
      encoding: 'utf8',
    });
    const paretoJson = JSON.parse(paretoOut) as { providers: unknown[] };
    assert.ok(Array.isArray(paretoJson.providers));

    const { stdout: costCsvOut } = await execFileAsync(process.execPath, [cliPath, 'cost', '--csv', ...commonArgs], {
      encoding: 'utf8',
    });
    assert.ok(costCsvOut.startsWith('scope,key,label,turns,tokens,estimatedUsd'));

    const { stdout: cpOut } = await execFileAsync(
      process.execPath,
      [cliPath, 'checkpoint', sessionId, '--label', 'cli-v39', ...commonArgs],
      { encoding: 'utf8' }
    );
    const cpJson = JSON.parse(cpOut) as { id: string; sessionId: string };
    assert.equal(cpJson.sessionId, sessionId);

    const { stdout: attestOut } = await execFileAsync(
      process.execPath,
      [cliPath, 'attest', sessionId, '--verify', ...commonArgs],
      { encoding: 'utf8' }
    );
    const attestJson = JSON.parse(attestOut) as { ok: boolean; sha256: string };
    assert.equal(attestJson.ok, true);
    assert.match(attestJson.sha256, /^[0-9a-f]{64}$/);

    const { stdout: backupOut } = await execFileAsync(
      process.execPath,
      [cliPath, 'backup', '--vacuum', '--label', 'cli-snap', ...commonArgs],
      { encoding: 'utf8' }
    );
    const backupJson = JSON.parse(backupOut) as { vacuum: { ok: boolean }; backup: { ok: boolean } };
    assert.equal(backupJson.vacuum.ok, true);
    assert.equal(backupJson.backup.ok, true);
  });
});

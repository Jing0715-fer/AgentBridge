import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { AgentBridgeStore } from '../../src/server/storage/db.js';
import { createHotBackup } from '../../src/server/storage/db-backup.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);

describe('E2E v4.5 M30: Authenticated Prometheus /metrics, Verified CLI Restore, Doctor #8, Knowledge Studio & Docker', () => {
  let hub: IsolatedTestHub;
  const tempDirs: string[] = [];

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
  });

  after(async () => {
    await hub.close();
    for (const d of tempDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  it('protects GET /metrics with auth middleware and serves OpenMetrics text for read_only scoped key', async () => {
    // 1. Unauthenticated non-loopback request MUST be rejected with 401
    const unauth = await hub.instance.app.request('http://192.168.1.99:3880/metrics', {
      headers: { host: '192.168.1.99:3880' },
    });
    assert.equal(unauth.status, 401);

    // 2. Create a read_only Scoped API Key
    const keyRes = await fetch(`${hub.url}/api/security/api-keys`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ name: 'prometheus-scraper', scope: 'read_only' }),
    });
    assert.equal(keyRes.status, 201);
    const createdKey = (await keyRes.json()) as { plainKey: string };
    assert.ok(createdKey.plainKey.startsWith('abk_'));

    // 3. Scrape /metrics using the read_only Scoped API Key even on non-loopback host -> 200 OpenMetrics
    const scraped = await hub.instance.app.request('http://192.168.1.99:3880/metrics', {
      headers: {
        host: '192.168.1.99:3880',
        authorization: `Bearer ${createdKey.plainKey}`,
      },
    });
    assert.equal(scraped.status, 200);
    assert.ok((scraped.headers.get('content-type') || '').includes('text/plain'));
    const body = await scraped.text();
    for (const metric of [
      'agentbridge_uptime_seconds',
      'agentbridge_sessions_total',
      'agentbridge_active_turns',
      'agentbridge_pending_approvals',
      'agentbridge_estimated_usd_total',
      'agentbridge_dlp_events_24h',
      'agentbridge_schedules_total',
      'agentbridge_sqlite_bytes',
    ]) {
      assert.ok(body.includes(metric), `Expected Prometheus metric ${metric} in /metrics output`);
    }
  });

  it('verifies SHA-256 + integrity_check on bridge-cli.mjs restore, rejects tampered backup, and creates pre-restore snapshot', async () => {
    const drDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v45-dr-'));
    tempDirs.push(drDir);

    // 1. Populate DB with a sentinel session and create a verified hot backup
    const store1 = new AgentBridgeStore(drDir, drDir);
    store1.upsertSession({
      id: 'sess_dr_sentinel',
      title: 'DR Sentinel Session',
      autoTitle: false,
      goal: 'Must survive disaster recovery restore',
      workspaceDir: drDir,
      channelId: 'general-hub',
      participants: ['codex'],
      sessionMode: 'multi_agent',
      geminiModel: 'Helium',
      geminiMode: 'task',
      systemPrompt: '',
      mode: 'unattended',
      executionEngine: 'autonomous',
      debatePreset: 'balanced',
      autoVerifyCmd: '',
      requireVerifyBeforeConsensus: false,
      silentContract: false,
      maxRounds: 4,
      currentRound: 0,
      cooldownSec: 3,
      status: 'idle',
      currentSpeaker: null,
      turnEpoch: 0,
      stepOnly: false,
      consecutiveErrors: 0,
      consensusVotes: [],
      consensusScores: {},
      providerThreads: {},
      geminiConversationUrl: null,
      geminiPromptInjectedAt: null,
      agentCursors: {},
      activeBlindBatch: null,
      lastAutoVerifyFingerprint: null,
      forkedFromSessionId: null,
      forkedAtMessageId: null,
      digest: null,
      isolationMode: 'shared',
      worktree: null,
      budgetPolicy: { maxTotalDurationSec: 900, maxEstimatedTokens: 150000, maxConsecutiveFailures: 3, maxEstimatedUsd: 5 },
      visualVerify: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const bkp = createHotBackup(store1, { label: 'golden' });
    // Simulate accidental data deletion
    store1.deleteSession('sess_dr_sentinel');
    assert.equal(store1.getSession('sess_dr_sentinel'), null);
    store1.close();

    // 2. Tampered backup must be rejected before touching live DB
    const backupsDir = path.join(drDir, 'backups');
    const tamperedDb = path.join(backupsDir, 'tampered.db');
    fs.copyFileSync(path.join(backupsDir, bkp.backup.filename), tamperedDb);
    fs.writeFileSync(`${tamperedDb}.sha256`, `${bkp.backup.sha256}  tampered.db\n`, 'utf8');
    fs.appendFileSync(tamperedDb, 'CORRUPTED_BYTES');

    await assert.rejects(
      execFileAsync(process.execPath, ['bridge-cli.mjs', 'restore', 'tampered.db', '--data-dir', drDir, '--confirm'], {
        cwd: path.resolve('.'),
        encoding: 'utf8',
        windowsHide: true,
      }),
      /SHA-256 mismatch/i
    );

    // 3. Missing --confirm flag must be rejected
    await assert.rejects(
      execFileAsync(process.execPath, ['bridge-cli.mjs', 'restore', bkp.backup.filename, '--data-dir', drDir], {
        cwd: path.resolve('.'),
        encoding: 'utf8',
        windowsHide: true,
      }),
      /--confirm/i
    );

    // 4. Valid backup + --confirm restores data and creates pre-restore-*.db safety snapshot
    const { stdout } = await execFileAsync(
      process.execPath,
      ['bridge-cli.mjs', 'restore', bkp.backup.filename, '--data-dir', drDir, '--confirm'],
      { cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true }
    );
    const out = JSON.parse(stdout) as { ok: boolean; sha256Verified: boolean; preRestoreBackup: { filename: string } };
    assert.equal(out.ok, true);
    assert.equal(out.sha256Verified, true);
    assert.match(out.preRestoreBackup.filename, /^pre-restore-.*\.db$/);
    assert.ok(fs.existsSync(path.join(backupsDir, out.preRestoreBackup.filename)));

    const store2 = new AgentBridgeStore(drDir, drDir);
    const recovered = store2.getSession('sess_dr_sentinel');
    assert.equal(recovered?.title, 'DR Sentinel Session');
    store2.close();
  });

  it('exposes Doctor check #8, Knowledge Governance summary/dedupe/pitfall cleanup, and hardened Docker manifests', async () => {
    // 1. Governance Doctor #8
    const docRes = await fetch(`${hub.url}/api/ops/doctor?repoDir=${encodeURIComponent(hub.workspaceDir)}`, {
      headers: hub.authHeaders,
    });
    const doc = (await docRes.json()) as { checks: Array<{ id: string; status: string }> };
    assert.ok(doc.checks.length >= 8, `Expected >= 8 Doctor checks, got ${doc.checks.length}`);
    assert.ok(doc.checks.some((c) => c.id === 'runtime_dr_and_metrics'));

    // 2. Knowledge Governance Studio APIs (summary + ledger dedupe + pitfall delete)
    await fetch(`${hub.url}/api/ledger`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'Use WAL mode', summary: 'SQLite WAL improves concurrency', category: 'architecture' }),
    });
    await fetch(`${hub.url}/api/ledger`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'use wal mode', summary: 'Duplicate entry', category: 'architecture' }),
    });
    const pitRes = await fetch(`${hub.url}/api/pitfalls`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ workspaceDir: hub.workspaceDir, errorSignature: 'E_STALE_CACHE', symptom: 'Old cache', fixSummary: 'Purge dist' }),
    });
    const pit = (await pitRes.json()) as { id: string };

    const sum1 = (await (await fetch(`${hub.url}/api/knowledge/summary`, { headers: hub.authHeaders })).json()) as {
      counts: { ledger: number; pitfalls: number; compactions: number };
    };
    assert.ok(sum1.counts.ledger >= 2);
    assert.ok(sum1.counts.pitfalls >= 1);

    const dedupeRes = await fetch(`${hub.url}/api/ledger/dedupe`, { method: 'POST', headers: hub.authHeaders, body: '{}' });
    const deduped = (await dedupeRes.json()) as { removedCount: number };
    assert.equal(deduped.removedCount, 1);

    const delPit = await fetch(`${hub.url}/api/pitfalls/${pit.id}`, { method: 'DELETE', headers: hub.authHeaders });
    assert.equal(delPit.status, 200);

    // 3. Static contract assertions for production Dockerfile & docker-compose.yml
    const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('FROM node:22-slim'));
    assert.ok(dockerfile.includes('USER agentbridge'));
    assert.ok(dockerfile.includes('HEALTHCHECK'));
    assert.ok(dockerfile.includes('/healthz'));
    assert.ok(dockerfile.includes('VOLUME ["/app/data"]'));

    const compose = fs.readFileSync(path.resolve('docker-compose.yml'), 'utf8');
    assert.ok(compose.includes('./data:/app/data'));
    assert.ok(compose.includes('3880'));
  });
});

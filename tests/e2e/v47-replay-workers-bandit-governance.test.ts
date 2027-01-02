import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { bindMemorySourceFiles, scanMemoryDrift } from '../../src/server/memory/memory-drift-guard.js';
import { buildDeliveryAttestation } from '../../src/server/orchestrator/delivery-attestation.js';
import { SessionSchema } from '../../src/shared/schemas.js';
import { nowIso, uid } from '../../src/server/utils/ids.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);

describe('v4.7 M36–M40: Deterministic Replay, Remote Workers, Bandit Auto-Router, SDK/Ecosystem & Anti-Rot Governance', () => {
  let hub: IsolatedTestHub;
  let gitRepoDir: string;
  let forbiddenDir: string;

  const api = (urlPath: string, init: RequestInit = {}, tokenOverride?: string) =>
    fetch(`${hub.url}${urlPath}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOverride ?? hub.token}`,
        ...(init.headers || {}),
      },
    });

  before(async () => {
    hub = await createIsolatedTestHub();
    gitRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v47-git-'));
    forbiddenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v47-forbid-'));

    // Initialize a real git repo with two conflicting branches for M40 Merge-Train test
    const git = (args: string[]) => execFileAsync('git', args, { cwd: gitRepoDir, windowsHide: true });
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'test@agentbridge.local']);
    await git(['config', 'user.name', 'AgentBridge Test']);
    fs.writeFileSync(path.join(gitRepoDir, 'shared.ts'), 'export const v = 1;\n', 'utf8');
    await git(['add', '.']);
    await git(['commit', '-m', 'init']);

    await git(['checkout', '-b', 'feat-a']);
    fs.writeFileSync(path.join(gitRepoDir, 'shared.ts'), 'export const v = 2; // A\n', 'utf8');
    await git(['add', '.']);
    await git(['commit', '-m', 'feat-a']);

    await git(['checkout', 'main']);
    await git(['checkout', '-b', 'feat-b']);
    fs.writeFileSync(path.join(gitRepoDir, 'shared.ts'), 'export const v = 3; // B\n', 'utf8');
    await git(['add', '.']);
    await git(['commit', '-m', 'feat-b']);
    await git(['checkout', 'main']);
  });

  after(async () => {
    await hub.close();
    fs.rmSync(gitRepoDir, { recursive: true, force: true });
    fs.rmSync(forbiddenDir, { recursive: true, force: true });
  });

  it('M36: captures DLP-redacted turn snapshot, runs zero-side-effect offline replay, and computes structured diff', async () => {
    const sessId = uid('sess');
    const capRes = await api(`/api/sessions/${sessId}/replay/snapshots`, {
      method: 'POST',
      body: JSON.stringify({
        turnIndex: 1,
        agentId: 'codex',
        modelId: 'gpt-6-luna',
        outputText: 'Fixed bug with token ghp_1234567890abcdef1234567890abcdef1234',
        verifyOk: true,
        estimatedUsd: 0.02,
        durationMs: 1200,
      }),
    });
    assert.equal(capRes.status, 201);
    const capData = (await capRes.json()) as { snapshot: { id: string; outputText: string } };
    assert.ok(!capData.snapshot.outputText.includes('ghp_1234567890'));

    const repRes = await api(`/api/sessions/${sessId}/replay/run`, {
      method: 'POST',
      body: JSON.stringify({
        snapshotId: capData.snapshot.id,
        mode: 'offline_mock',
        overrideModel: 'hy4.1-flash',
      }),
    });
    assert.equal(repRes.status, 201);
    const repData = (await repRes.json()) as {
      sideEffectsBlocked: boolean;
      replayedSnapshot: { id: string; modelId: string };
      diff: { modelChanged: boolean; addedLines: number };
    };
    assert.equal(repData.sideEffectsBlocked, true);
    assert.equal(repData.replayedSnapshot.modelId, 'hy4.1-flash');
    assert.equal(repData.diff.modelChanged, true);
    assert.ok(repData.diff.addedLines >= 1);

    const diffRes = await api(`/api/replay/diff?a=${capData.snapshot.id}&b=${repData.replayedSnapshot.id}`);
    assert.equal(diffRes.status, 200);
  });

  it('M37: registers remote worker, enforces tag matching & Workspace ACL, completes job, and reaps expired leases', async () => {
    // Scoped operator key allowed only in gitRepoDir
    const keyRes = await api('/api/security/api-keys', {
      method: 'POST',
      body: JSON.stringify({
        name: 'worker-linux',
        scope: 'operator',
        role: 'operator',
        allowedRepoDirs: [gitRepoDir],
      }),
    });
    assert.equal(keyRes.status, 201);
    const { plainKey } = (await keyRes.json()) as { plainKey: string };

    const regRes = await api(
      '/api/workers/register',
      { method: 'POST', body: JSON.stringify({ name: 'runner-01', tags: ['linux', 'docker'] }) },
      plainKey
    );
    assert.equal(regRes.status, 201);
    const { worker } = (await regRes.json()) as { worker: { id: string } };

    // Forbidden workspace job is blocked (403) for scoped worker actor
    const forbidJob = await api(
      '/api/workers/jobs',
      { method: 'POST', body: JSON.stringify({ repoDir: forbiddenDir, command: 'echo no', requiredTags: ['linux'] }) },
      plainKey
    );
    assert.equal(forbidJob.status, 403);

    // Enqueue allowed job & claim atomically
    const jobRes = await api(
      '/api/workers/jobs',
      { method: 'POST', body: JSON.stringify({ repoDir: gitRepoDir, command: 'echo ok', requiredTags: ['linux'] }) },
      plainKey
    );
    assert.equal(jobRes.status, 201);
    const { job } = (await jobRes.json()) as { job: { id: string } };

    const claimRes = await api(
      `/api/workers/${worker.id}/claim`,
      { method: 'POST', body: JSON.stringify({ leaseSec: 60 }) },
      plainKey
    );
    assert.equal(claimRes.status, 200);
    const claimed = (await claimRes.json()) as { job: { id: string; status: string } | null };
    assert.equal(claimed.job?.id, job.id);
    assert.equal(claimed.job?.status, 'leased');

    // Second claim returns null (already leased)
    const claim2 = (await (
      await api(`/api/workers/${worker.id}/claim`, { method: 'POST', body: '{}' }, plainKey)
    ).json()) as { job: unknown };
    assert.equal(claim2.job, null);

    // Complete job & verify status
    const compRes = await api(
      `/api/workers/${worker.id}/jobs/${job.id}/complete`,
      { method: 'POST', body: JSON.stringify({ ok: true, exitCode: 0, stdout: 'hello worker', durationMs: 45 }) },
      plainKey
    );
    assert.equal(compRes.status, 200);
    const compData = (await compRes.json()) as { job: { status: string; stdout: string } };
    assert.equal(compData.job.status, 'succeeded');
    assert.equal(compData.job.stdout, 'hello worker');

    // Lease reaping test: enqueue, claim, then reap with future timestamp
    const j2 = (await (
      await api('/api/workers/jobs', {
        method: 'POST',
        body: JSON.stringify({ repoDir: gitRepoDir, command: 'echo lease', requiredTags: ['linux'] }),
      })
    ).json()) as { job: { id: string } };
    await api(`/api/workers/${worker.id}/claim`, { method: 'POST', body: JSON.stringify({ leaseSec: 10 }) }, plainKey);
    const reapRes = await api('/api/workers/reap-leases', {
      method: 'POST',
      body: JSON.stringify({ nowMs: Date.now() + 120_000 }),
    });
    const reapData = (await reapRes.json()) as { requeuedJobs: number; offlinedWorkers: number };
    assert.ok(reapData.requeuedJobs >= 1);
    assert.ok(reapData.offlinedWorkers >= 1);
    assert.equal(hub.instance.ctx.store.workers.getJob(j2.job.id)?.status, 'queued');
  });

  it('M38: converges Thompson Sampling Bandit toward high-reward low-cost arm and injects roiSummary into Delivery Attestation', async () => {
    for (let i = 0; i < 12; i += 1) {
      await api('/api/model-pool/bandit/feedback', {
        method: 'POST',
        body: JSON.stringify({ armId: 'arm-good', taskClass: 'code_fix', reward: 1, costUsd: 0.01, latencyMs: 800 }),
      });
      await api('/api/model-pool/bandit/feedback', {
        method: 'POST',
        body: JSON.stringify({ armId: 'arm-bad', taskClass: 'code_fix', reward: 0, costUsd: 0.15, latencyMs: 4200 }),
      });
    }

    let goodWins = 0;
    for (let i = 0; i < 10; i += 1) {
      const sel = (await (
        await api('/api/model-pool/bandit/select', {
          method: 'POST',
          body: JSON.stringify({
            candidateArmIds: ['arm-good', 'arm-bad'],
            taskClass: 'code_fix',
            explorationFloorPct: 0,
          }),
        })
      ).json()) as { selectedArmId: string };
      if (sel.selectedArmId === 'arm-good') goodWins += 1;
    }
    assert.ok(goodWins >= 9, `expected arm-good to dominate, got ${goodWins}/10`);

    const ts = nowIso();
    const sess = hub.instance.ctx.store.upsertSession(
      SessionSchema.parse({
        id: uid('sess'),
        title: 'Bandit ROI Attestation Session',
        workspaceDir: gitRepoDir,
        participants: ['codex'],
        createdAt: ts,
        updatedAt: ts,
      })
    );
    const att = buildDeliveryAttestation(hub.instance.ctx.store, sess.id);
    assert.ok(att?.payload.roiSummary);
    assert.equal(att?.payload.roiSummary?.banditRecommendedArm, 'arm-good');
    assert.equal(att?.payload.roiSummary?.silentContractTokenSavingPct, 58);
  });

  it('M39: verifies generated TypeScript SDK zero-drift and VS Code / GitHub Action integration manifests', async () => {
    const { stdout } = await execFileAsync('node', ['--import', 'tsx', 'scripts/generate-sdk.mjs', '--check'], {
      cwd: process.cwd(),
      windowsHide: true,
    });
    assert.ok(stdout.includes('SDK_CHECK_PASS'));

    const vscodePkg = JSON.parse(
      fs.readFileSync(path.resolve('integrations/vscode-agentbridge/package.json'), 'utf8')
    ) as { name: string; contributes: { views: Record<string, unknown> } };
    assert.equal(vscodePkg.name, 'agentbridge-vscode');
    assert.ok(vscodePkg.contributes.views.agentbridge);

    const actionYml = fs.readFileSync(path.resolve('integrations/github-action/action.yml'), 'utf8');
    assert.ok(actionYml.includes('/api/control-plane/pr-copilot/comment'));
  });

  it('M40: detects Merge-Train conflict, performs zero-downtime key rotation, creates audit anchor, detects memory drift & reports Doctor #10', async () => {
    // 1. Merge-Train conflict preflight between feat-a & feat-b
    const pfRes = await api('/api/control-plane/delivery-queue/preflight', {
      method: 'POST',
      body: JSON.stringify({ repoDir: gitRepoDir, branches: ['feat-a', 'feat-b'] }),
    });
    assert.equal(pfRes.status, 200);
    const pf = (await pfRes.json()) as { ok: boolean; pairwise: Array<{ clean: boolean }> };
    assert.equal(pf.ok, false);
    assert.equal(pf.pairwise[0]?.clean, false);

    // 2. Zero-downtime dual-active API key rotation
    const k1Res = await api('/api/security/api-keys', {
      method: 'POST',
      body: JSON.stringify({ name: 'ci-rot', scope: 'read_only', role: 'viewer' }),
    });
    const k1 = (await k1Res.json()) as { key: { id: string }; plainKey: string };
    const rotRes = await api(`/api/security/api-keys/${k1.key.id}/rotate`, {
      method: 'POST',
      body: JSON.stringify({ graceHours: 24 }),
    });
    assert.equal(rotRes.status, 201);
    const rot = (await rotRes.json()) as { plainKey: string };
    // Both old key (in grace window) and new key work simultaneously
    assert.equal((await api('/api/sessions', {}, k1.plainKey)).status, 200);
    assert.equal((await api('/api/sessions', {}, rot.plainKey)).status, 200);

    // 3. External audit hash-chain anchor
    const ancRes = await api('/api/security/audit/anchor', {
      method: 'POST',
      body: JSON.stringify({ target: 'json' }),
    });
    assert.equal(ancRes.status, 201);
    const anc = (await ancRes.json()) as { anchor: { seq: number; headHash: string } };
    assert.ok(anc.anchor.headHash.length >= 16);

    // 4. Memory drift detection when bound source file mutates
    const ledger = hub.instance.ctx.store.insertLedgerEntry({
      id: 'led-v47-drift-1',
      title: 'shared.ts contract',
      summary: 'v must stay 1',
      category: 'architecture',
      tags: ['shared'],
      workspaceDir: gitRepoDir,
      workspaceKey: gitRepoDir,
      sourceSessionId: null,
      active: true,
      createdAt: new Date().toISOString(),
    });
    bindMemorySourceFiles(hub.instance.ctx.store.db, ledger.id, gitRepoDir, ['shared.ts']);
    assert.equal(scanMemoryDrift(hub.instance.ctx.store.db, gitRepoDir).staleCount, 0);
    fs.writeFileSync(path.join(gitRepoDir, 'shared.ts'), 'export const v = 999;\n', 'utf8');
    const drift = scanMemoryDrift(hub.instance.ctx.store.db, gitRepoDir);
    assert.equal(drift.staleCount, 1);
    assert.ok(drift.staleIds.includes(ledger.id));

    // 5. Doctor Check #10 memory_and_key_hygiene
    const docRes = await api(`/api/ops/doctor?repoDir=${encodeURIComponent(gitRepoDir)}`);
    assert.equal(docRes.status, 200);
    const doc = (await docRes.json()) as { checks: Array<{ id: string; status: string }> };
    const c10 = doc.checks.find((c) => c.id === 'memory_and_key_hygiene');
    assert.ok(c10);
    assert.equal(c10.status, 'warn');
  });
});

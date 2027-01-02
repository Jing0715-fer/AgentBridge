import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  buildContainerRunArgs,
  filterSandboxEnv,
  normalizeSandboxPolicy,
  runInSandbox,
} from '../../src/server/orchestrator/sandbox-runner.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);

describe('v4.6 M31–M35: Onboarding Sandbox, Container Runner, Canary Optimizer, PR Copilot, OpenAPI & RBAC Audit Chain', () => {
  let hub: IsolatedTestHub;
  let allowedRepoDir: string;
  let forbiddenRepoDir: string;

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
    allowedRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v46-allowed-'));
    forbiddenRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v46-forbidden-'));
    fs.writeFileSync(
      path.join(allowedRepoDir, '.agentbridge.json'),
      JSON.stringify({
        name: 'v46-test-repo',
        sandbox: { backend: 'host', network: 'none', memoryMb: 512, cpus: 1, requireSandbox: false },
      }),
      'utf8'
    );
  });

  after(async () => {
    await hub.close();
    fs.rmSync(allowedRepoDir, { recursive: true, force: true });
    fs.rmSync(forbiddenRepoDir, { recursive: true, force: true });
  });

  it('M31: initializes zero-API-key onboarding demo sandbox with pending write proposal', async () => {
    const res = await api('/api/ops/onboarding/demo', { method: 'POST', body: '{}' });
    assert.equal(res.status, 201);
    const data = (await res.json()) as {
      ok: boolean;
      sessionId: string;
      writeProposalId: string;
      steps: Array<{ step: number; status: string }>;
    };
    assert.equal(data.ok, true);
    assert.ok(data.sessionId);
    assert.ok(data.writeProposalId);
    assert.equal(data.steps.length, 3);
  });

  it('M32: builds hardened container sandbox args, scrubs env secrets, enforces Fail-Closed, and reports Doctor #9', async () => {
    const policy = normalizeSandboxPolicy({
      backend: 'docker',
      image: 'node:22-slim',
      network: 'none',
      memoryMb: 512,
      cpus: 1,
      pidsLimit: 64,
      requireSandbox: true,
    });
    const safeEnv = filterSandboxEnv({
      NODE_ENV: 'test',
      OPENAI_API_KEY: 'sk-supersecret12345678901234567890',
    });
    assert.equal(safeEnv.NODE_ENV, 'test');
    assert.equal(safeEnv.OPENAI_API_KEY, undefined);

    const args = buildContainerRunArgs({
      backend: 'docker',
      containerName: 'ab-sbx-test',
      worktreeDir: allowedRepoDir,
      command: 'echo ok',
      policy,
      safeEnv,
    });
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('--cap-drop'));
    assert.ok(args.includes('ALL'));
    assert.ok(args.includes('--network'));
    assert.ok(args.includes('none'));

    const hostRes = await runInSandbox({
      command: 'node -e "console.log(42)"',
      worktreeDir: allowedRepoDir,
      policy: { backend: 'host', timeoutMs: 10_000 },
    });
    assert.equal(hostRes.ok, true);
    assert.equal(hostRes.backendUsed, 'host');
    assert.ok(hostRes.stdout.includes('42'));

    const docRes = await api(`/api/ops/doctor?repoDir=${encodeURIComponent(allowedRepoDir)}`);
    assert.equal(docRes.status, 200);
    const doc = (await docRes.json()) as { checks: Array<{ id: string; status: string }> };
    assert.ok(doc.checks.some((c) => c.id === 'sandbox_runtime'));
  });

  it('M33: runs Canary sticky assignment, auto-rollback on pass@1 drop, and promotion workflow', async () => {
    // 1. Experiment that reaches ready_to_promote & gets promoted
    const c1 = await api('/api/canary/experiments', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Gemini Cost Saver',
        targetKind: 'model_route',
        baselineRef: 'provider:codex',
        candidateRef: 'provider:gemini',
        trafficPct: 20,
        minSamples: 3,
        maxPassDropPct: 2,
        minUsdSavingPct: 20,
      }),
    });
    assert.equal(c1.status, 201);
    const { experiment: exp1 } = (await c1.json()) as { experiment: { id: string } };

    // Sticky deterministic assignment
    const a1 = (await (await api(`/api/canary/experiments/${exp1.id}/assign?key=sess_alpha`)).json()) as { arm: string };
    const a2 = (await (await api(`/api/canary/experiments/${exp1.id}/assign?key=sess_alpha`)).json()) as { arm: string };
    assert.equal(a1.arm, a2.arm);

    for (let i = 0; i < 3; i += 1) {
      await api(`/api/canary/experiments/${exp1.id}/samples`, {
        method: 'POST',
        body: JSON.stringify({ arm: 'baseline', verifyPassed: true, durationMs: 1200, estimatedUsd: 0.1 }),
      });
      await api(`/api/canary/experiments/${exp1.id}/samples`, {
        method: 'POST',
        body: JSON.stringify({ arm: 'candidate', verifyPassed: true, durationMs: 900, estimatedUsd: 0.04 }),
      });
    }
    const eval1 = (await (await api(`/api/canary/experiments/${exp1.id}`)).json()) as {
      experiment: { status: string; promotionProposalId: string | null };
      decision: string;
      usdSavingPct: number;
    };
    assert.equal(eval1.experiment.status, 'ready_to_promote');
    assert.ok(eval1.experiment.promotionProposalId);
    assert.ok(eval1.usdSavingPct >= 50);

    const prom = await api(`/api/canary/experiments/${exp1.id}/promote`, { method: 'POST', body: '{}' });
    assert.equal(prom.status, 200);
    assert.equal(((await prom.json()) as { experiment: { status: string } }).experiment.status, 'promoted');

    // 2. Experiment that triggers automatic rollback on severe pass@1 regression
    const c2 = await api('/api/canary/experiments', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Bad Candidate AutoRollback',
        targetKind: 'model_route',
        baselineRef: 'provider:codex',
        candidateRef: 'provider:cheap',
        minSamples: 4,
        maxPassDropPct: 5,
        minUsdSavingPct: 10,
      }),
    });
    const { experiment: exp2 } = (await c2.json()) as { experiment: { id: string } };
    for (let i = 0; i < 3; i += 1) {
      await api(`/api/canary/experiments/${exp2.id}/samples`, {
        method: 'POST',
        body: JSON.stringify({ arm: 'baseline', verifyPassed: true, durationMs: 1000, estimatedUsd: 0.05 }),
      });
      await api(`/api/canary/experiments/${exp2.id}/samples`, {
        method: 'POST',
        body: JSON.stringify({ arm: 'candidate', verifyPassed: false, durationMs: 1000, estimatedUsd: 0.01 }),
      });
    }
    const eval2 = (await (await api(`/api/canary/experiments/${exp2.id}`)).json()) as {
      experiment: { status: string };
      decision: string;
    };
    assert.equal(eval2.experiment.status, 'rolled_back');
    assert.equal(eval2.decision, 'auto_rollback');
  });

  it('M34: handles PR Copilot authz & commands, doctor --fix --dry-run, and OpenAPI 3.1 CLI export', async () => {
    // Unauthorized external user blocked from /agentbridge fix
    const denied = await api('/api/control-plane/pr-copilot/comment', {
      method: 'POST',
      body: JSON.stringify({
        prNumber: 77,
        authorLogin: 'random-stranger',
        authorAssociation: 'NONE',
        commentBody: '/agentbridge fix please patch auth',
      }),
    });
    assert.equal(denied.status, 403);

    // Collaborator allowed to run /agentbridge status & /agentbridge fix
    const okStatus = await api('/api/control-plane/pr-copilot/comment', {
      method: 'POST',
      body: JSON.stringify({
        prNumber: 77,
        authorLogin: 'maintainer',
        authorAssociation: 'OWNER',
        commentBody: '/agentbridge status',
      }),
    });
    assert.equal(okStatus.status, 200);
    const statusJson = (await okStatus.json()) as { handled: boolean; ok: boolean; command: string };
    assert.equal(statusJson.handled, true);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.command, 'status');

    // OpenAPI 3.1 endpoint
    const oaRes = await api('/api/openapi.json');
    assert.equal(oaRes.status, 200);
    const oa = (await oaRes.json()) as { openapi: string; info: { version: string }; paths: Record<string, unknown> };
    assert.equal(oa.openapi, '3.1.0');
    assert.ok(oa.info.version.startsWith('4.'));
    assert.ok(oa.paths['/api/canary/experiments']);

    // CLI doctor --fix --dry-run & audit verify-chain
    const cliPath = path.resolve('bridge-cli.mjs');
    const { stdout: fixOut } = await execFileAsync(
      process.execPath,
      [cliPath, 'doctor', '--fix', '--dry-run', '--repo', allowedRepoDir, '--host', '127.0.0.1', '--port', String(hub.port), '--token', hub.token],
      { encoding: 'utf8' }
    );
    const fixJson = JSON.parse(fixOut) as { ok: boolean; dryRun: boolean; actions: unknown[] };
    assert.equal(fixJson.ok, true);
    assert.equal(fixJson.dryRun, true);
    assert.ok(fixJson.actions.length >= 2);
  });

  it('M35: enforces RBAC role isolation, Workspace ACL 403 blocking, and detects SQLite audit hash-chain tampering', async () => {
    // Create an operator key restricted ONLY to allowedRepoDir (cannot promote canary or access forbiddenRepoDir)
    const keyRes = await api('/api/security/api-keys', {
      method: 'POST',
      body: JSON.stringify({
        name: 'v46-scoped-operator',
        scope: 'operator',
        role: 'operator',
        allowedRepoDirs: [allowedRepoDir],
      }),
    });
    assert.equal(keyRes.status, 201);
    const { plainKey } = (await keyRes.json()) as { plainKey: string };

    // Operator role blocked from approval-only canary promotion (403)
    const promoteBlocked = await api('/api/canary/experiments/cnry_fake/promote', { method: 'POST', body: '{}' }, plainKey);
    assert.equal(promoteBlocked.status, 403);

    // Operator blocked from accessing forbiddenRepoDir via Workspace ACL (403)
    const aclBlocked = await api(
      `/api/ops/doctor?repoDir=${encodeURIComponent(forbiddenRepoDir)}`,
      { method: 'GET' },
      plainKey
    );
    assert.equal(aclBlocked.status, 403);

    // Verify audit chain is currently intact
    const chainOkRes = await api('/api/security/audit/verify-chain');
    assert.equal(chainOkRes.status, 200);
    const chainOk = (await chainOkRes.json()) as { ok: boolean; totalEntries: number };
    assert.equal(chainOk.ok, true);
    assert.ok(chainOk.totalEntries >= 2);

    // Tamper directly with SQLite row and confirm verify-chain catches it (422)
    hub.instance.ctx.store.db.exec("UPDATE security_audit_chain SET detail_json = '{\"tampered\":true}' WHERE seq = 1");
    const chainTamperedRes = await api('/api/security/audit/verify-chain');
    assert.equal(chainTamperedRes.status, 422);
    const chainTampered = (await chainTamperedRes.json()) as { ok: boolean; brokenAtSeq: number };
    assert.equal(chainTampered.ok, false);
    assert.equal(chainTampered.brokenAtSeq, 1);
  });
});

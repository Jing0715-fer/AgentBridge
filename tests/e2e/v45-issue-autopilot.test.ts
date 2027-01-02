import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { verifyDeliveryAttestation } from '../../src/server/orchestrator/delivery-attestation.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

describe('E2E v4.5 M28: Safe Semi-Autonomous Issue-to-PR Autopilot', () => {
  let hub: IsolatedTestHub;
  let repoDir: string;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
    repoDir = path.join(hub.workspaceDir, 'autopilot-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    await git(['init'], repoDir);
    await git(['config', 'user.email', 'bot@agentbridge.local'], repoDir);
    await git(['config', 'user.name', 'AgentBridge Test'], repoDir);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Autopilot Repo\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, '.agentbridge.json'),
      JSON.stringify({ name: 'autopilot-repo', defaultVerifyCmd: 'node -e "process.exit(0)"', blastRadius: { maxFilesChanged: 10 } }),
      'utf8'
    );
    await git(['add', '-A'], repoDir);
    await git(['commit', '-m', 'chore: init repo'], repoDir);
  });

  after(async () => {
    await hub.close();
  });

  it('provisions isolated worktree, defaults to Plan Gate, enforces Verify + Blast-Radius + SHA-256 Attestation preview, and handles GitHub issues.labeled webhook', async () => {
    // 1. Launch Issue Autopilot from structured API spec (offline)
    const launchRes = await fetch(`${hub.url}/api/autopilot/issue`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Add health telemetry endpoint',
        body: 'Expose /healthz metrics with unit tests',
        issueNumber: 42,
        repoDir,
        autoStart: false,
      }),
    });
    assert.equal(launchRes.status, 201);
    const launched = (await launchRes.json()) as any;
    assert.equal(launched.worktreeProvisioned, true);
    assert.equal(launched.session.requirePlanApproval, true);
    assert.equal(launched.session.silentContract, true);
    assert.equal(launched.run.stage, 'awaiting_plan');
    assert.ok(launched.session.worktree.branchName.startsWith('agentbridge/'));

    // 2. Finalize BEFORE passing verification must be blocked (400)
    const unverifiedRes = await fetch(`${hub.url}/api/autopilot/runs/${launched.run.id}/finalize`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(unverifiedRes.status, 400);

    // 3. Make a clean code edit in the isolated Worktree & record passing verification run
    fs.writeFileSync(path.join(launched.session.worktree.worktreePath, 'health.ts'), 'export const ok = true;\n', 'utf8');
    hub.instance.ctx.store.addVerificationRun({
      id: 'ver_ap_pass',
      sessionId: launched.session.id,
      command: 'node -e "process.exit(0)"',
      cwd: launched.session.worktree.worktreePath,
      exitCode: 0,
      ok: true,
      durationMs: 25,
      stdout: 'ok',
      stderr: '',
      timedOut: false,
      at: new Date().toISOString(),
    });

    // 4. Finalize read-only preview (confirmPrPush omitted -> NEVER silently pushes)
    const finRes = await fetch(`${hub.url}/api/autopilot/runs/${launched.run.id}/finalize`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ baseBranch: 'master' }),
    });
    assert.equal(finRes.status, 200);
    const finalized = (await finRes.json()) as any;
    assert.equal(finalized.ok, true);
    assert.equal(finalized.pushed, false);
    assert.equal(finalized.run.stage, 'pr_preview_ready');
    assert.equal(finalized.blastRadius.ok, true);
    assert.ok(verifyDeliveryAttestation(finalized.attestation), 'SHA-256 attestation must verify cleanly');
    assert.ok(finalized.prDraft.body.includes('Closes #42'));
    assert.ok(finalized.prDraft.body.includes(finalized.attestation.sha256));

    // 5. Enforce subscriptionSafe.blockUnattendedPush when confirmPrPush: true is requested
    const cfg = hub.instance.ctx.store.getConfig();
    cfg.subscriptionSafe.blockUnattendedPush = true;
    hub.instance.ctx.store.saveConfig(cfg);
    const pushBlocked = await fetch(`${hub.url}/api/autopilot/runs/${launched.run.id}/finalize`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ confirmPrPush: true }),
    });
    assert.equal(pushBlocked.status, 403);

    // 6. Trigger via HMAC-SHA256 signed GitHub Webhook `issues.labeled` (label=agentbridge)
    const ghPayload = JSON.stringify({
      action: 'labeled',
      label: { name: 'agentbridge' },
      repository: { full_name: 'acme/autopilot-repo' },
      issue: {
        number: 77,
        title: 'Fix flaky parser edge case',
        body: 'Handle empty stream cleanly',
        html_url: 'https://github.com/acme/autopilot-repo/issues/77',
        labels: [{ name: 'bug' }, { name: 'agentbridge' }],
      },
    });
    const secret = hub.instance.ctx.auth.controlPlaneToken;
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(ghPayload, 'utf8').digest('hex')}`;
    const whRes = await fetch(
      `${hub.url}/api/control-plane/github-webhook?repoDir=${encodeURIComponent(repoDir)}&autoStart=false`,
      {
        method: 'POST',
        headers: {
          ...hub.authHeaders,
          'x-github-event': 'issues',
          'x-github-delivery': 'deliv-issue-77',
          'x-hub-signature-256': sig,
        },
        body: ghPayload,
      }
    );
    assert.equal(whRes.status, 201);
    const whJson = (await whRes.json()) as any;
    assert.equal(whJson.kind, 'issue_labeled');
    assert.equal(whJson.run.issueNumber, 77);
    assert.equal(whJson.deduplicated, false);

    // Duplicate delivery for same issue must be idempotent
    const whDup = await fetch(
      `${hub.url}/api/control-plane/github-webhook?repoDir=${encodeURIComponent(repoDir)}&autoStart=false`,
      {
        method: 'POST',
        headers: {
          ...hub.authHeaders,
          'x-github-event': 'issues',
          'x-github-delivery': 'deliv-issue-77-dup',
          'x-hub-signature-256': sig,
        },
        body: ghPayload,
      }
    );
    assert.equal(whDup.status, 200);
    const whDupJson = (await whDup.json()) as any;
    assert.equal(whDupJson.deduplicated, true);

    // 7. Verify bridge-cli.mjs autopilot list outputs valid JSON with both runs
    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      ['bridge-cli.mjs', 'autopilot', 'list', '--port', String(hub.port), '--token', hub.token],
      { cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true }
    );
    const cliData = JSON.parse(cliOut) as { count: number; runs: Array<{ issueNumber: number | null }> };
    assert.ok(cliData.count >= 2);
    assert.ok(cliData.runs.some((r) => r.issueNumber === 42));
    assert.ok(cliData.runs.some((r) => r.issueNumber === 77));
  });
});

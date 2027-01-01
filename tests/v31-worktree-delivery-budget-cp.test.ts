import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AutoVerifyController } from '../src/server/orchestrator/auto-verify-controller.js';
import { assertValidTransition, canTransition } from '../src/server/orchestrator/state-machine.js';
import { createDefaultConfig } from '../src/server/storage/db.js';
import { evaluateSessionBudget, recordTurnTelemetry } from '../src/server/telemetry/metrics-budget.js';
import { createIsolatedTestHub, type IsolatedTestHub } from './helpers/test-server.js';

function initTempGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@agentbridge.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'AgentBridge Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const value = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
}

describe('AgentBridge v3.1: Worktree, Delivery, Budget, AutoVerify & Control Plane', () => {
  let hub: IsolatedTestHub;
  let repoDir: string;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
    repoDir = path.join(hub.workspaceDir, 'demo-repo');
    initTempGitRepo(repoDir);
  });

  after(async () => {
    await hub.close();
  });

  it('M1: provisions isolated Git Worktree, updates .git/info/exclude, detects conflicts, and merges safely', async () => {
    // Reject out-of-whitelist repo paths (security boundary)
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-outside-repo-'));
    try {
      initTempGitRepo(outsideDir);
      const badResp = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          title: 'Outside Escape Attempt',
          workspaceDir: outsideDir,
          isolationMode: 'git_worktree',
          participants: ['codex'],
        }),
      });
      assert.equal(badResp.status, 400);
      const badJson = (await badResp.json()) as { error: string };
      assert.match(badJson.error, /白名单/);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    // Create isolated worktree session inside allowed workspace
    const createResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Worktree Feature',
        goal: 'Update app.js safely',
        workspaceDir: repoDir,
        isolationMode: 'git_worktree',
        participants: ['gemini', 'codex'],
      }),
    });
    assert.equal(createResp.status, 201);
    const sess = (await createResp.json()) as any;
    assert.equal(sess.isolationMode, 'git_worktree');
    assert.ok(sess.worktree);
    assert.ok(sess.worktree.branchName.startsWith('agentbridge/'));
    assert.ok(fs.existsSync(sess.worktree.worktreePath));

    // Verify .git/info/exclude has .agentbridge-worktrees/ and base repo status stays clean
    const excludeText = fs.readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
    assert.ok(excludeText.includes('.agentbridge-worktrees/'));
    const baseStatus = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.equal(baseStatus, '');

    // Edit inside worktree only -> main repo stays untouched
    fs.writeFileSync(path.join(sess.worktree.worktreePath, 'app.js'), 'export const value = 42;\n', 'utf8');
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), 'export const value = 1;\n');

    // Diff & zero-pollution merge check
    const diffResp = await fetch(`${hub.url}/api/sessions/${sess.id}/worktree/diff`, { headers: hub.authHeaders });
    assert.equal(diffResp.status, 200);
    const diff = (await diffResp.json()) as any;
    assert.equal(diff.dirtyCount, 1);
    assert.equal(diff.hasConflicts, false);

    // Unconfirmed merge MUST be rejected
    const unconfResp = await fetch(`${hub.url}/api/sessions/${sess.id}/worktree/merge`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ strategy: 'squash', confirmed: false }),
    });
    assert.equal(unconfResp.status, 400);

    // Confirmed squash merge lands cleanly on main repo and removes worktree
    const mergeResp = await fetch(`${hub.url}/api/sessions/${sess.id}/worktree/merge`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ strategy: 'squash', cleanup: true, confirmed: true }),
    });
    assert.equal(mergeResp.status, 200);
    const mergeData = (await mergeResp.json()) as any;
    assert.equal(mergeData.ok, true);
    assert.equal(mergeData.cleanedUp, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8').trim(), 'export const value = 42;');
    assert.equal(fs.existsSync(sess.worktree.worktreePath), false);
  });

  it('M1: Arena creates dual isolated Git Worktrees when isolateWorktrees=true', async () => {
    const srcResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'Arena Git Source', workspaceDir: repoDir, participants: ['gemini', 'codex'] }),
    });
    const src = (await srcResp.json()) as any;

    const arenaResp = await fetch(`${hub.url}/api/sessions/${src.id}/arena`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ labelA: 'RedBlue', labelB: 'Balanced', isolateWorktrees: true }),
    });
    assert.equal(arenaResp.status, 201);
    const { branchA, branchB } = (await arenaResp.json()) as any;
    assert.ok(branchA.worktree && branchB.worktree);
    assert.notEqual(branchA.worktree.worktreePath, branchB.worktree.worktreePath);
    assert.notEqual(branchA.worktree.branchName, branchB.worktree.branchName);

    // Clean up both worktrees via DELETE
    await fetch(`${hub.url}/api/sessions/${branchA.id}/worktree?deleteBranch=true`, {
      method: 'DELETE',
      headers: hub.authHeaders,
    });
    await fetch(`${hub.url}/api/sessions/${branchB.id}/worktree?deleteBranch=true`, {
      method: 'DELETE',
      headers: hub.authHeaders,
    });
  });

  it('M2: DeliveryService enforces verification gate and creates Conventional Commit after verify PASS', async () => {
    const deliverRepo = path.join(hub.workspaceDir, 'deliver-repo');
    initTempGitRepo(deliverRepo);

    const createResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Add health util',
        goal: 'Implement helper and verify',
        workspaceDir: deliverRepo,
        isolationMode: 'git_worktree',
        participants: ['codex'],
      }),
    });
    const sess = (await createResp.json()) as any;
    fs.writeFileSync(path.join(sess.worktree.worktreePath, 'helper.js'), 'export const ok = true;\n', 'utf8');

    // Commit before verification MUST be blocked by default
    const blockedResp = await fetch(`${hub.url}/api/sessions/${sess.id}/deliver/commit`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(blockedResp.status, 400);

    // Run passing verification gate
    const verResp = await fetch(`${hub.url}/api/sessions/${sess.id}/verify`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ command: 'node -e "process.exit(0)"', confirmed: true, postToChat: false }),
    });
    assert.equal(verResp.status, 200);

    // Preview returns verified=true, Conventional Commit & PR body
    const prevResp = await fetch(`${hub.url}/api/sessions/${sess.id}/deliver/preview`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(prevResp.status, 200);
    const preview = (await prevResp.json()) as any;
    assert.equal(preview.verified, true);
    assert.ok(preview.suggestedCommitMessage.includes('Co-Authored-By: AgentBridge'));
    assert.ok(preview.suggestedPrBody.includes('验证门禁证据'));

    // Execute commit
    const ciResp = await fetch(`${hub.url}/api/sessions/${sess.id}/deliver/commit`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ files: ['helper.js'] }),
    });
    assert.equal(ciResp.status, 201);
    const ci = (await ciResp.json()) as any;
    assert.equal(ci.ok, true);
    assert.ok(ci.commitHash.length >= 7);
    assert.deepEqual(ci.filesCommitted, ['helper.js']);
  });

  it('M3 & M4: AutoVerifyController skips unchanged fingerprints and circuit-breaks on 2 identical errors', async () => {
    assert.equal(canTransition('idle', 'running'), true);
    assertValidTransition('running', 'verifying');

    const cfg = createDefaultConfig(hub.workspaceDir);
    let runs = 0;
    const ctrl = new AutoVerifyController({
      getFingerprint: async () => 'fp_same_123',
      runCommand: async () => {
        runs += 1;
        return {
          id: `ver_${runs}`,
          sessionId: 'sess_av',
          command: 'npm test',
          cwd: hub.workspaceDir,
          exitCode: 1,
          ok: false,
          durationMs: 120 + runs,
          stdout: '',
          stderr: 'TypeError: x is not a function at 120ms',
          timedOut: false,
          at: new Date().toISOString(),
        };
      },
    });

    const baseSess = {
      id: 'sess_av',
      autoVerifyCmd: 'npm test',
      workspaceDir: hub.workspaceDir,
      lastAutoVerifyFingerprint: 'fp_same_123',
      requireVerifyBeforeConsensus: true,
    } as any;

    // Same fingerprint & no consensus claimed -> skip!
    const skipped = await ctrl.evaluate({ session: baseSess, config: cfg, consensusClaimed: false });
    assert.equal(skipped.status, 'skipped');
    assert.equal(runs, 0);

    // Different fingerprint -> Run 1 fails and rejects consensus
    baseSess.lastAutoVerifyFingerprint = 'fp_old';
    const fail1 = await ctrl.evaluate({ session: baseSess, config: cfg, consensusClaimed: true });
    assert.equal(fail1.status, 'failed_reject_consensus');
    assert.equal(runs, 1);

    // Second identical failure -> Circuit break!
    const fail2 = await ctrl.evaluate({ session: baseSess, config: cfg, consensusClaimed: true });
    assert.equal(fail2.status, 'circuit_break');
    assert.equal(runs, 2);
  });

  it('M3: Budget hard circuit breaker pauses session when token/duration budget is exceeded and updates metrics', async () => {
    const createResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Budget Guard Test',
        goal: 'Should trip budget',
        participants: ['gemini', 'codex'],
        executionEngine: 'sandbox',
        budgetPolicy: { maxTotalDurationSec: 60, maxEstimatedTokens: 2000, maxConsecutiveFailures: 2 },
      }),
    });
    const sess = (await createResp.json()) as any;

    // Record telemetry exceeding 2000 tokens
    recordTurnTelemetry(hub.instance.ctx.store, {
      sessionId: sess.id,
      agentId: 'gemini',
      providerId: 'gemini-web',
      model: 'Helium',
      debatePreset: sess.debatePreset,
      ok: true,
      durationMs: 1200,
      promptChars: 5000,
      replyChars: 4000,
    });

    const evalRes = evaluateSessionBudget(hub.instance.ctx.store, sess);
    assert.equal(evalRes.ok, false);
    assert.ok(evalRes.exceededReasons.some((r) => r.includes('Token')));

    // Attempting to start session MUST immediately pause via budget_exceeded!
    await fetch(`${hub.url}/api/sessions/${sess.id}/start`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    await new Promise((r) => setTimeout(r, 150));

    const latest = hub.instance.ctx.store.getSession(sess.id)!;
    assert.equal(latest.status, 'paused');
    const transitions = hub.instance.ctx.store.listStateTransitions(sess.id);
    assert.ok(transitions.some((t) => t.reason === 'budget_exceeded'));

    // Enhanced collaboration metrics include byPreset and byProvider
    const metResp = await fetch(`${hub.url}/api/metrics/collaboration`, { headers: hub.authHeaders });
    const met = (await metResp.json()) as any;
    assert.ok(Array.isArray(met.byPreset));
    assert.ok(Array.isArray(met.byProvider));
    assert.ok(met.summary.totalEstimatedTokens > 0);
  });

  it('M5: Control Plane enforces Loop Guard, cooldown, deduplication, and delivers queue items', async () => {
    const cpRepo = path.join(hub.workspaceDir, 'cp-repo');
    initTempGitRepo(cpRepo);

    // 1. Register workspace
    const wsResp = await fetch(`${hub.url}/api/control-plane/workspaces`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'cp-demo',
        repoDir: cpRepo,
        defaultVerifyCmd: 'node -e "process.exit(0)"',
        defaultPreset: 'code_review',
        defaultIsolation: 'git_worktree',
      }),
    });
    assert.equal(wsResp.status, 201);
    const ws = (await wsResp.json()) as any;

    // 2. Preview & install post-commit hook
    const hookResp = await fetch(`${hub.url}/api/control-plane/workspaces/${ws.id}/install-hook`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ hookType: 'post-commit', apply: true }),
    });
    assert.equal(hookResp.status, 200);
    const hookData = (await hookResp.json()) as any;
    assert.equal(hookData.installed, true);
    assert.ok(hookData.script.includes('AGENTBRIDGE_INTERNAL'));

    // 3. Create git_hook trigger rule
    const ruleResp = await fetch(`${hub.url}/api/control-plane/rules`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'Post-commit Review',
        workspaceId: ws.id,
        kind: 'git_hook',
        preset: 'code_review',
        cooldownSec: 600,
        autoStart: false,
      }),
    });
    assert.equal(ruleResp.status, 201);

    // 4. Loop Guard MUST block agentbridge/* branch, Co-Authored-By: AgentBridge, and x-agentbridge-internal header
    for (const badEvent of [
      { kind: 'git_hook', repoDir: cpRepo, branchName: 'agentbridge/s_abc123', commitHash: 'aaa111' },
      {
        kind: 'git_hook',
        repoDir: cpRepo,
        branchName: 'main',
        commitHash: 'bbb222',
        commitMessage: 'feat: auto\n\nCo-Authored-By: AgentBridge <noreply@agentbridge.local>',
      },
      { kind: 'git_hook', repoDir: cpRepo, branchName: 'main', commitHash: 'ccc333', internal: true },
    ]) {
      const r = await fetch(`${hub.url}/api/control-plane/events`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify(badEvent),
      });
      const data = (await r.json()) as any;
      assert.equal(data.triggered, false);
      assert.equal(data.event.status, 'ignored_loop_guard');
    }

    // 5. Genuine human commit triggers isolated Worktree session
    const okResp = await fetch(`${hub.url}/api/control-plane/events`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        kind: 'git_hook',
        repoDir: cpRepo,
        branchName: 'main',
        commitHash: 'ddd444',
        commitMessage: 'feat: human change',
      }),
    });
    assert.equal(okResp.status, 201);
    const okData = (await okResp.json()) as any;
    assert.equal(okData.triggered, true);
    assert.ok(okData.session.worktree);
    assert.ok(okData.session.worktree.branchName.startsWith('agentbridge/'));

    // 6. Duplicate event is blocked by dedupe, different event within cooldown is blocked by cooldown
    const dupResp = await fetch(`${hub.url}/api/control-plane/events`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        kind: 'git_hook',
        repoDir: cpRepo,
        branchName: 'main',
        commitHash: 'ddd444',
        commitMessage: 'feat: human change',
      }),
    });
    const dupData = (await dupResp.json()) as any;
    assert.equal(dupData.triggered, false);
    assert.equal(dupData.event.status, 'ignored_duplicate');

    const cdResp = await fetch(`${hub.url}/api/control-plane/events`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        kind: 'git_hook',
        repoDir: cpRepo,
        branchName: 'main',
        commitHash: 'eee555',
        commitMessage: 'feat: another commit right away',
      }),
    });
    const cdData = (await cdResp.json()) as any;
    assert.equal(cdData.triggered, false);
    assert.equal(cdData.event.status, 'ignored_cooldown');

    // 7. Delivery queue exposes the active worktree session for /mobile approval
    const qResp = await fetch(`${hub.url}/api/control-plane/delivery-queue`, { headers: hub.authHeaders });
    assert.equal(qResp.status, 200);
    const qData = (await qResp.json()) as any;
    assert.ok(qData.queue.some((item: any) => item.sessionId === okData.session.id));
  });
});

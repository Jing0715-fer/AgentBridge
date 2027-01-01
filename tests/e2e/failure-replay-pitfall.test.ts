import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildAgentContextPack } from '../../src/server/context/context-engine.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v32-replay-pitfall-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@agentbridge.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'AgentBridge Test'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export function add(a, b) { return a - b; }\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'calc.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\nassert.equal(add(2, 3), 5);\n",
    'utf8'
  );
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'chore: init calc'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

describe('E2E: v3.2 Failure Snapshot Replay (fork-from-failure) & Repository Pitfall Memory', () => {
  it('captures failure snapshots, forks cleanly into a fresh worktree, extracts pitfalls on FAIL->PASS, and injects them into new sessions', async () => {
    const repoDir = initTempGitRepo();
    const hub = await createIsolatedTestHub({ defaultWriteMode: 'full_access' });

    try {
      // 1. Create a session bound to repoDir
      const createRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Fix calc add bug',
          goal: 'Fix add(2, 3) returning -1 instead of 5',
          workspaceDir: repoDir,
          debatePreset: 'dev_pipeline',
          autoVerifyCmd: 'node --test calc.test.mjs',
          requireVerifyBeforeConsensus: true,
          silentContract: true,
          participants: ['codex'],
        }),
      });
      assert.equal(createRes.status, 201);
      const sess = (await createRes.json()) as any;

      const headHash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

      // 2. Record a FailureSnapshot (simulating verify gate failure)
      const snap = hub.instance.ctx.store.addFailureSnapshot({
        sessionId: sess.id,
        round: 1,
        reason: '验证门禁失败 (exit 1)',
        gitHead: headHash,
        dirtyDiff: 'diff --git a/calc.mjs b/calc.mjs\n- return a - b;\n+ return a * b;',
        verifyRunId: 'ver_test_1',
        errorSignature: 'sig_calc_mismatch_01',
        errorExcerpt: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: -1 !== 5',
      });

      const listRes = await fetch(`${hub.url}/api/sessions/${sess.id}/failure-snapshots`);
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { snapshots: Array<{ id: string; errorSignature: string }> };
      assert.equal(listJson.snapshots.length, 1);
      assert.equal(listJson.snapshots[0]!.id, snap.id);

      // 3. Fork from failure snapshot into a fresh isolated Git Worktree
      const forkRes = await fetch(`${hub.url}/api/sessions/${sess.id}/fork-from-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshotId: snap.id, isolationMode: 'git_worktree' }),
      });
      assert.equal(forkRes.status, 201);
      const forkJson = (await forkRes.json()) as {
        session: any;
        snapshot: { id: string };
        worktreeProvisioned: boolean;
      };
      assert.equal(forkJson.snapshot.id, snap.id);
      assert.equal(forkJson.worktreeProvisioned, true);
      assert.equal(forkJson.session.forkedFromSessionId, sess.id);
      assert.equal(forkJson.session.silentContract, true);
      assert.match(forkJson.session.goal, /sig_calc_mismatch_01/);
      assert.ok(forkJson.session.worktree?.worktreePath && fs.existsSync(forkJson.session.worktree.worktreePath));

      // 4. Upsert a Repository Pitfall via API (and verify deduplication increments hitCount)
      const pitRes1 = await fetch(`${hub.url}/api/pitfalls`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceDir: repoDir,
          sessionId: forkJson.session.id,
          errorSignature: 'sig_calc_mismatch_01',
          command: 'node --test calc.test.mjs',
          symptom: 'calc.mjs add(2, 3) returned -1 instead of 5',
          fixSummary: 'Replaced subtraction operator with addition in calc.mjs',
          files: ['calc.mjs'],
        }),
      });
      assert.equal(pitRes1.status, 201);
      const pit1 = (await pitRes1.json()) as { id: string; hitCount: number };
      assert.equal(pit1.hitCount, 1);

      const pitRes2 = await fetch(`${hub.url}/api/pitfalls`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceDir: repoDir,
          sessionId: forkJson.session.id,
          errorSignature: 'sig_calc_mismatch_01',
          command: 'node --test calc.test.mjs',
          symptom: 'calc.mjs add(2, 3) returned -1 instead of 5',
          fixSummary: 'Replaced subtraction operator with addition in calc.mjs',
          files: ['calc.mjs'],
        }),
      });
      assert.equal(pitRes2.status, 201);
      const pit2 = (await pitRes2.json()) as { id: string; hitCount: number };
      assert.equal(pit2.id, pit1.id);
      assert.equal(pit2.hitCount, 2);

      // 5. Verify Pitfall Memory is automatically injected into ContextEngine for a new session in the same repo
      const ctxPack = await buildAgentContextPack(hub.instance.ctx.store, 'codex', forkJson.session, null, {
        maxBudgetChars: 6000,
      });
      assert.match(ctxPack.contextText, /仓库级历史避坑记忆 \(Pitfall Memory/);
      assert.match(ctxPack.contextText, /Replaced subtraction operator with addition in calc\.mjs/);
      assert.match(ctxPack.contextText, /\(2次\)/);

      // Cleanup worktree cleanly before removing temp repo
      await hub.instance.ctx.worktrees.remove(forkJson.session.id, { deleteBranch: true });
    } finally {
      await hub.close();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

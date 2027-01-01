import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DevPipelineStrategy } from '../../src/server/orchestrator/strategies/dev-pipeline.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v32-resilience-repo-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@agentbridge.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'AgentBridge Test'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# temp repo\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

describe('E2E: v3.2 Control Plane Token Rotation, Orphan Worktree Cleanup, Silent Contract & Benchmarks', () => {
  it('rotates controlPlaneToken, prunes orphan worktrees, persists silentContract, and exposes repair benchmarks', async () => {
    const repoDir = initTempGitRepo();
    const hub = await createIsolatedTestHub({ defaultWriteMode: 'full_access' });

    try {
      // 1. Control Plane Token Rotation: old abcp_ token immediately invalidated, new token works
      const oldToken = hub.instance.ctx.auth.controlPlaneToken;
      assert.ok(oldToken.startsWith('abcp_'));

      const rotRes = await fetch(`${hub.url}/api/control-plane/token/rotate`, { method: 'POST' });
      assert.equal(rotRes.status, 200);
      const rotJson = (await rotRes.json()) as { ok: boolean; rotatedAt: string; tokenPrefix: string };
      assert.equal(rotJson.ok, true);
      assert.ok(rotJson.tokenPrefix.startsWith('abcp_'));

      const newToken = hub.instance.ctx.auth.controlPlaneToken;
      assert.notEqual(newToken, oldToken);

      const oldAttempt = await hub.instance.app.request(
        new Request('http://agentbridge.remote.test/api/control-plane/events', {
          method: 'POST',
          headers: {
            Host: 'agentbridge.remote.test',
            Authorization: `Bearer ${oldToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ kind: 'git_hook', eventName: 'post-commit', summary: 'stale token test' }),
        })
      );
      assert.equal(oldAttempt.status, 401);

      const newAttempt = await hub.instance.app.request(
        new Request('http://agentbridge.remote.test/api/control-plane/events', {
          method: 'POST',
          headers: {
            Host: 'agentbridge.remote.test',
            Authorization: `Bearer ${newToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ kind: 'git_hook', eventName: 'post-commit', summary: 'rotated token ok' }),
        })
      );
      assert.equal(newAttempt.status, 200);

      // 2. Orphan Worktree Scan & Prune
      const orphanDir = path.join(repoDir, '.agentbridge-worktrees', 'stale_orphan_session');
      fs.mkdirSync(orphanDir, { recursive: true });
      fs.writeFileSync(path.join(orphanDir, 'leftover.txt'), 'orphan', 'utf8');

      const scanRes = await fetch(`${hub.url}/api/control-plane/worktrees/orphans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoDir, apply: false }),
      });
      assert.equal(scanRes.status, 200);
      const scanJson = (await scanRes.json()) as {
        scanned: number;
        orphans: Array<{ name: string; removed: boolean }>;
        removedCount: number;
      };
      assert.equal(scanJson.scanned, 1);
      assert.equal(scanJson.orphans.length, 1);
      assert.equal(scanJson.orphans[0]!.name, 'stale_orphan_session');
      assert.equal(scanJson.orphans[0]!.removed, false);
      assert.equal(fs.existsSync(orphanDir), true);

      const pruneRes = await fetch(`${hub.url}/api/control-plane/worktrees/orphans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoDir, apply: true }),
      });
      assert.equal(pruneRes.status, 200);
      const pruneJson = (await pruneRes.json()) as { removedCount: number; orphans: Array<{ removed: boolean }> };
      assert.equal(pruneJson.removedCount, 1);
      assert.equal(pruneJson.orphans[0]!.removed, true);
      assert.equal(fs.existsSync(orphanDir), false);

      // 3. Silent Contract Mode persistence + prompt injection
      const createRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Silent Contract Fix',
          goal: 'Fix lint error with minimal diff',
          workspaceDir: repoDir,
          debatePreset: 'dev_pipeline',
          silentContract: true,
          participants: ['codex'],
        }),
      });
      assert.equal(createRes.status, 201);
      const sess = (await createRes.json()) as any;
      assert.equal(sess.silentContract, true);

      const strategy = new DevPipelineStrategy();
      const decision = strategy.planNextTurn({
        session: sess,
        participants: ['codex'],
        nextRound: 1,
        quorum: 1,
      });
      assert.equal(decision.action, 'dispatch_single');
      assert.match(decision.promptBySpeaker?.codex || '', /静默契约模式 \(Silent Contract\)/);

      // 4. Enhanced Collaboration Metrics v3.2 fields
      const metricsRes = await fetch(`${hub.url}/api/metrics/collaboration`);
      assert.equal(metricsRes.status, 200);
      const metrics = (await metricsRes.json()) as any;
      assert.equal(typeof metrics.summary.greenDeliveriesCount, 'number');
      assert.equal(typeof metrics.summary.circuitBreakerIntercepts, 'number');
      assert.ok(
        metrics.summary.avgTokensPerGreenDelivery === null ||
          typeof metrics.summary.avgTokensPerGreenDelivery === 'number'
      );
    } finally {
      await hub.close();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

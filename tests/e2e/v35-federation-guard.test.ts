import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { recordTurnTelemetry } from '../../src/server/telemetry/metrics-budget.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

function signGitHub(body: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

describe('E2E: v3.5 GitHub Webhook Bridge, Session Replay, Provider Pareto, Multi-Repo Federation & Blast-Radius Guard', () => {
  it('verifies all five v3.5 pillars end-to-end', async () => {
    const hub = await createIsolatedTestHub();
    const repoA = path.join(hub.workspaceDir, 'repo-a');
    const repoB = path.join(hub.workspaceDir, 'repo-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.writeFileSync(
      path.join(repoA, '.agentbridge.json'),
      JSON.stringify({
        name: 'Repo A',
        tags: ['node-ts', 'playwright'],
        defaultVerifyCmd: 'npm test',
        previewCmd: 'npm run dev -- --port {port}',
        maskSelectors: ['.timestamp'],
        allowedGlobs: ['src/**', 'tests/**'],
        maxFilesChanged: 10,
      }),
      'utf8'
    );

    try {
      // Create a session
      const sessRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'v3.5 Federation & Guard E2E',
          goal: 'Verify webhook, replay, pareto, discovery, sync, and blast-radius guard',
          workspaceDir: repoA,
          silentContract: true,
          participants: ['gemini', 'codex'],
          debatePreset: 'dev_pipeline',
        }),
      });
      assert.equal(sessRes.status, 201);
      const sess = (await sessRes.json()) as { id: string };

      // 1. Pillar 1: GitHub Webhook HMAC-SHA256 verification + review comment ingestion
      const secret = hub.instance.ctx.auth.controlPlaneToken;
      const reviewPayload = JSON.stringify({
        action: 'created',
        repository: { full_name: 'Jing0715-fer/AgentBridge' },
        pull_request: { number: 88, head: { ref: 'agentbridge/feat-v35', sha: 'abc1234' } },
        comment: {
          path: 'src/server/routes/ops.ts',
          line: 42,
          body: 'Please add rate limit check here',
          user: { login: 'reviewer1' },
        },
      });

      const badSigRes = await fetch(`${hub.url}/api/control-plane/github-webhook?sessionId=${sess.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-github-event': 'pull_request_review_comment',
          'x-hub-signature-256': 'sha256=deadbeef',
        },
        body: reviewPayload,
      });
      assert.equal(badSigRes.status, 401);

      const goodSigRes = await fetch(`${hub.url}/api/control-plane/github-webhook?sessionId=${sess.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-github-event': 'pull_request_review_comment',
          'x-github-delivery': 'deliv-001',
          'x-hub-signature-256': signGitHub(reviewPayload, secret),
        },
        body: reviewPayload,
      });
      assert.equal(goodSigRes.status, 201);
      const whBody = (await goodSigRes.json()) as { ok: boolean; matched: boolean; sessionId: string };
      assert.equal(whBody.ok, true);
      assert.equal(whBody.matched, true);
      assert.equal(whBody.sessionId, sess.id);

      // 2. Pillar 2: Session Replay JSON & standalone HTML report
      const replayJsonRes = await fetch(`${hub.url}/api/sessions/${sess.id}/replay`);
      assert.equal(replayJsonRes.status, 200);
      const replay = (await replayJsonRes.json()) as { sessionId: string; summary: { totalSteps: number }; steps: unknown[] };
      assert.equal(replay.sessionId, sess.id);
      assert.ok(replay.summary.totalSteps >= 1);

      const replayHtmlRes = await fetch(`${hub.url}/api/sessions/${sess.id}/replay.html`);
      assert.equal(replayHtmlRes.status, 200);
      const html = await replayHtmlRes.text();
      assert.match(html, /<!doctype html>/i);
      assert.match(html, /AgentBridge Replay/);
      assert.match(html, /src\/server\/routes\/ops\.ts:42/);

      // 3. Pillar 3: Provider Pareto Frontier Benchmarks
      recordTurnTelemetry(hub.instance.ctx.store, {
        sessionId: sess.id,
        agentId: 'gemini',
        providerId: 'gemini',
        debatePreset: 'dev_pipeline',
        ok: true,
        durationMs: 1200,
        promptChars: 1800,
        replyChars: 600,
        verifyPassed: true,
      });
      recordTurnTelemetry(hub.instance.ctx.store, {
        sessionId: sess.id,
        agentId: 'slow-dominated',
        providerId: 'slow-dominated',
        debatePreset: 'dev_pipeline',
        ok: true,
        durationMs: 4200,
        promptChars: 6400,
        replyChars: 2400,
        verifyPassed: false,
      });
      const paretoRes = await fetch(`${hub.url}/api/benchmarks/providers`);
      assert.equal(paretoRes.status, 200);
      const pareto = (await paretoRes.json()) as {
        paretoFrontier: string[];
        providers: Array<{ providerId: string; paretoOptimal: boolean; passAt1Rate: number | null }>;
      };
      assert.ok(pareto.paretoFrontier.includes('gemini'));
      assert.ok(!pareto.paretoFrontier.includes('slow-dominated'));

      // 4. Pillar 4: Workspace `.agentbridge.json` discovery & cross-repo Pitfall sync-all
      const discRes = await fetch(`${hub.url}/api/workspaces/discover?repoDir=${encodeURIComponent(repoA)}`);
      assert.equal(discRes.status, 200);
      const disc = (await discRes.json()) as { hasRepoConfig: boolean; config: { defaultVerifyCmd: string; maxFilesChanged: number } };
      assert.equal(disc.hasRepoConfig, true);
      assert.equal(disc.config.defaultVerifyCmd, 'npm test');
      assert.equal(disc.config.maxFilesChanged, 10);

      hub.instance.ctx.store.upsertPitfallEntry({
        workspaceDir: repoA,
        sessionId: sess.id,
        errorSignature: 'ERR_SYNC_TEST',
        command: 'npm test',
        symptom: `Failed at ${path.join(repoA, 'src', 'index.ts')}`,
        fixSummary: 'Use safe path helper',
        files: ['src/index.ts'],
      });
      const syncRes = await fetch(`${hub.url}/api/pitfalls/sync-all`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceWorkspaceDir: repoA, targetWorkspaceDirs: [repoB] }),
      });
      assert.equal(syncRes.status, 200);
      const syncBody = (await syncRes.json()) as { ok: boolean; syncedWorkspaces: number; totalImported: number };
      assert.equal(syncBody.ok, true);
      assert.equal(syncBody.syncedWorkspaces, 1);
      assert.ok(syncBody.totalImported >= 1);

      // 5. Pillar 5: Pre-Commit Blast-Radius & Anti-Tampering Guard
      const tamperDiff = [
        'diff --git a/tests/core.test.ts b/tests/core.test.ts',
        '--- a/tests/core.test.ts',
        '+++ b/tests/core.test.ts',
        '@@ -1,4 +1,3 @@',
        '-assert.equal(result, 42);',
        '+it.skip("broken", () => {});',
      ].join('\n');

      const guardFailRes = await fetch(`${hub.url}/api/sessions/${sess.id}/blast-radius-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          changedFiles: ['tests/core.test.ts', 'package-lock.json', 'outside/secret.txt'],
          diffText: tamperDiff,
          policy: { allowedGlobs: ['src/**', 'tests/**'], maxFilesChanged: 10 },
        }),
      });
      assert.equal(guardFailRes.status, 422);
      const guardFail = (await guardFailRes.json()) as {
        ok: boolean;
        violations: Array<{ code: string }>;
      };
      assert.equal(guardFail.ok, false);
      const codes = new Set(guardFail.violations.map((v) => v.code));
      assert.ok(codes.has('test_tampering'));
      assert.ok(codes.has('disallowed_path'));
      assert.ok(codes.has('sensitive_file_locked'));

      const guardPassRes = await fetch(`${hub.url}/api/sessions/${sess.id}/blast-radius-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          changedFiles: ['src/web/App.tsx'],
          diffText: 'diff --git a/src/web/App.tsx b/src/web/App.tsx\n+++ b/src/web/App.tsx\n+const ok = true;\n',
          policy: { allowedGlobs: ['src/**'], maxFilesChanged: 10 },
        }),
      });
      assert.equal(guardPassRes.status, 200);
      const guardPass = (await guardPassRes.json()) as { ok: boolean; requiresApproval: boolean };
      assert.equal(guardPass.ok, true);
      assert.equal(guardPass.requiresApproval, false);
    } finally {
      await hub.close();
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { classifyDeliveryRisk } from '../../src/server/control-plane/trigger-engine.js';
import { executeVisualVerification } from '../../src/server/orchestrator/verification-gate.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

describe('E2E: v3.3 Golden Baseline Diff, Comparative Benchmarks, Pitfall Export/Import, Port Leases & Risk Tiers', () => {
  it('verifies all v3.3 pillars end-to-end', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-v33-e2e-'));
    const hub = await createIsolatedTestHub({ defaultWorkspace: tempDir });

    try {
      // 1. Risk tier classification
      assert.equal(classifyDeliveryRisk(['src/server/security/auth.ts'], false).riskTier, 'high');
      assert.equal(classifyDeliveryRisk(['src/web/index.css', 'tests/foo.test.ts', 'docs/a.md'], false).riskTier, 'low');
      assert.equal(classifyDeliveryRisk(['src/shared/utils.ts'], false).riskTier, 'medium');
      assert.equal(classifyDeliveryRisk(['docs/a.md'], true).riskTier, 'high');

      // 2. Create session for visual diff & port leases
      const sessRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'v3.3 E2E Session',
          goal: 'Verify baseline diff, benchmarks, pitfalls, and port leases',
          workspaceDir: tempDir,
          silentContract: true,
          participants: ['gemini', 'codex'],
          debatePreset: 'dev_pipeline',
        }),
      });
      assert.equal(sessRes.status, 201);
      const sess = (await sessRes.json()) as { id: string };

      // 3. Golden baseline diff threshold blocking
      const baseShot = path.join(hub.instance.ctx.store.dataDir, 'visual-artifacts', 'base.png');
      fs.mkdirSync(path.dirname(baseShot), { recursive: true });
      fs.writeFileSync(baseShot, TINY_PNG);

      const regressionRun = await executeVisualVerification({
        sessionId: sess.id,
        dataDir: hub.instance.ctx.store.dataDir,
        baselineRunId: 'vver_base',
        baselinePath: baseShot,
        config: {
          url: ['http:', '', '127.0.0.1:4123', ''].join('/'),
          diffThreshold: 0.02,
          compareBaseline: true,
        },
        probeOverride: async ({ outPath }) => {
          fs.writeFileSync(outPath, TINY_PNG);
          return {
            screenshotPath: outPath,
            diffPath: outPath,
            diffRatio: 0.085,
            diffPixels: 1200,
            consoleErrors: [],
            pageErrors: [],
            missingSelectors: [],
            horizontalOverflowPx: 0,
          };
        },
      });
      assert.equal(regressionRun.ok, false);
      assert.equal(regressionRun.baselineRunId, 'vver_base');
      assert.match(regressionRun.summary, /8\.50%/);
      hub.instance.ctx.store.addVisualVerifyRun(regressionRun);

      // 4. Cross-repo sanitized Pitfall export & import
      hub.instance.ctx.store.upsertPitfallEntry({
        workspaceDir: tempDir,
        sessionId: sess.id,
        errorSignature: 'TS2322:type-mismatch',
        command: 'npm run typecheck',
        symptom: `Type error in ${path.join(tempDir, 'src', 'app.ts')}`,
        fixSummary: 'Aligned schema field type in shared definitions',
        files: [path.join(tempDir, 'src', 'shared', 'schemas.ts')],
      });

      const expRes = await fetch(`${hub.url}/api/pitfalls/export?workspaceDir=${encodeURIComponent(tempDir)}`);
      assert.equal(expRes.status, 200);
      const expBody = (await expRes.json()) as {
        schemaVersion: string;
        count: number;
        items: Array<{ errorSignature: string; symptom: string; fixSummary: string; files: string[] }>;
      };
      assert.equal(expBody.schemaVersion, 'agentbridge-pitfalls-v1');
      assert.ok(expBody.count >= 1);
      assert.ok(!expBody.items[0]!.symptom.includes(tempDir), 'Exported symptom must sanitize local absolute paths');

      const otherRepo = path.join(tempDir, 'other-repo');
      const impRes = await fetch(`${hub.url}/api/pitfalls/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetWorkspaceDir: otherRepo, items: expBody.items }),
      });
      assert.equal(impRes.status, 201);
      const impBody = (await impRes.json()) as { ok: boolean; imported: number };
      assert.equal(impBody.ok, true);
      assert.ok(impBody.imported >= 1);

      // 5. Session-level Port Lease Allocator
      const lease1Res = await fetch(`${hub.url}/api/sessions/${sess.id}/ports/lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'vite' }),
      });
      assert.equal(lease1Res.status, 201);
      const lease1 = (await lease1Res.json()) as { port: number; sessionId: string };
      assert.ok(lease1.port >= 4100 && lease1.port <= 4999);

      // Reuse same (session, label) returns identical port
      const leaseReuseRes = await fetch(`${hub.url}/api/sessions/${sess.id}/ports/lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'vite' }),
      });
      assert.equal(leaseReuseRes.status, 201);
      const leaseReuse = (await leaseReuseRes.json()) as { port: number };
      assert.equal(leaseReuse.port, lease1.port);

      const listRes = await fetch(`${hub.url}/api/ops/port-leases?sessionId=${encodeURIComponent(sess.id)}`);
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as { leases: Array<{ port: number }> };
      assert.equal(listBody.leases.length, 1);

      const relRes = await fetch(`${hub.url}/api/sessions/${sess.id}/ports`, { method: 'DELETE' });
      assert.equal(relRes.status, 200);
      const relBody = (await relRes.json()) as { released: number };
      assert.equal(relBody.released, 1);

      // 6. Comparative A/B & ROI Benchmarks in /api/metrics/collaboration
      const metRes = await fetch(`${hub.url}/api/metrics/collaboration`);
      assert.equal(metRes.status, 200);
      const metBody = (await metRes.json()) as {
        comparisons: {
          silentContract: { onSessions: number };
          pitfalls: { entryCount: number; totalHits: number };
          visualVerify: { totalRuns: number; failedRuns: number; diffRegressions: number };
          forkReplay: { forkedSessions: number; standardSessions: number };
        };
      };
      assert.ok(metBody.comparisons);
      assert.ok(metBody.comparisons.silentContract.onSessions >= 1);
      assert.ok(metBody.comparisons.pitfalls.entryCount >= 1);
      assert.ok(metBody.comparisons.visualVerify.diffRegressions >= 1);
    } finally {
      await hub.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultPortLeaseAllocator } from '../../src/server/orchestrator/port-lease.js';
import { startManagedPreviewServer } from '../../src/server/orchestrator/preview-server.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

describe('E2E: v3.4 Managed Preview Server, Pinned Baseline, Batch LOW-Risk Guard & PR-Native Bridge', () => {
  it('manages preview server lifecycle, pins golden baseline, enforces batch-merge safety, and handles PR draft + feedback ingestion', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-v34-e2e-'));
    const hub = await createIsolatedTestHub({ defaultWorkspace: tempDir });

    try {
      // 1. Create session
      const sessRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'v3.4 Automation E2E',
          goal: 'Verify managed preview, pinned baseline, batch merge guard, and PR bridge',
          workspaceDir: tempDir,
          silentContract: true,
          participants: ['gemini', 'codex'],
          debatePreset: 'dev_pipeline',
        }),
      });
      assert.equal(sessRes.status, 201);
      const sess = (await sessRes.json()) as { id: string };

      // 2. Managed preview server auto-leases free port, boots HTTP server, serves 200, and cleans up lease on dispose
      const previewScript = path.join(tempDir, 'mini-preview.mjs');
      fs.writeFileSync(
        previewScript,
        `import http from 'node:http';
const port = Number(process.env.PORT || 0);
http.createServer((_, res) => { res.writeHead(200, {'Content-Type':'text/html'}); res.end('<h1>Preview OK</h1>'); }).listen(port, '127.0.0.1');
`,
        'utf8'
      );
      const handle = await startManagedPreviewServer({
        sessionId: sess.id,
        cwd: tempDir,
        previewCmd: `node "${previewScript}"`,
        urlTemplate: ['http:', '', '127.0.0.1:{port}', ''].join('/'),
        readyTimeoutMs: 8000,
      });
      try {
        assert.ok(handle.lease.port >= 4100 && handle.lease.port <= 4999);
        const resp = await fetch(handle.url);
        assert.equal(resp.status, 200);
        assert.match(await resp.text(), /Preview OK/);
        assert.equal(defaultPortLeaseAllocator.list(sess.id).length, 1);
      } finally {
        await handle.dispose();
      }
      assert.equal(defaultPortLeaseAllocator.list(sess.id).length, 0);

      // 3. Pin a visual verify run as golden baseline
      const shotPath = path.join(hub.instance.ctx.store.dataDir, 'visual-artifacts', 'vver_pin_test.png');
      fs.mkdirSync(path.dirname(shotPath), { recursive: true });
      fs.writeFileSync(shotPath, TINY_PNG);
      hub.instance.ctx.store.addVisualVerifyRun({
        id: 'vver_pin_test',
        sessionId: sess.id,
        url: ['http:', '', '127.0.0.1:4100', ''].join('/'),
        viewport: { width: 1440, height: 900 },
        ok: true,
        durationMs: 120,
        screenshotPath: shotPath,
        baselineRunId: null,
        diffPath: null,
        diffRatio: 0,
        diffPixels: 0,
        consoleErrors: [],
        pageErrors: [],
        missingSelectors: [],
        horizontalOverflowPx: 0,
        summary: 'PASS',
        reviewerPrompt: '',
        at: new Date().toISOString(),
      });

      const pinRes = await fetch(`${hub.url}/api/sessions/${sess.id}/visual-verify/vver_pin_test/baseline`, {
        method: 'POST',
      });
      assert.equal(pinRes.status, 200);
      const pinBody = (await pinRes.json()) as { ok: boolean; pinnedBaselineRunId: string };
      assert.equal(pinBody.ok, true);
      assert.equal(pinBody.pinnedBaselineRunId, 'vver_pin_test');

      // 4. Batch-merge guard rejects unconfirmed calls
      const unconfirmedRes = await fetch(`${hub.url}/api/control-plane/delivery-queue/batch-merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: false }),
      });
      assert.equal(unconfirmedRes.status, 400);

      const confirmedRes = await fetch(`${hub.url}/api/control-plane/delivery-queue/batch-merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true }),
      });
      assert.equal(confirmedRes.status, 200);
      const batchBody = (await confirmedRes.json()) as { ok: boolean; merged: unknown[]; skipped: unknown[] };
      assert.equal(batchBody.ok, true);

      // 5. PR-Native Draft preview & PR review feedback ingestion
      const prDraftRes = await fetch(`${hub.url}/api/sessions/${sess.id}/pr/draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseBranch: 'master', apply: false }),
      });
      assert.equal(prDraftRes.status, 200);
      const prDraft = (await prDraftRes.json()) as {
        ok: boolean;
        applied: boolean;
        draft: { title: string; body: string; command: string };
      };
      assert.equal(prDraft.ok, true);
      assert.equal(prDraft.applied, false);
      assert.match(prDraft.draft.title, /\[AgentBridge\]/);
      assert.match(prDraft.draft.body, /Visual Verify Gate/);
      assert.match(prDraft.draft.command, /gh pr create --draft/);

      const fbRes = await fetch(`${hub.url}/api/sessions/${sess.id}/pr/ingest-feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prNumber: 42,
          source: 'review_comment',
          author: 'reviewer',
          comments: [{ path: 'src/web/App.tsx', line: 12, body: 'Please guard null ref here' }],
        }),
      });
      assert.equal(fbRes.status, 201);
      const fbBody = (await fbRes.json()) as { ok: boolean; messageId: string; prompt: string };
      assert.equal(fbBody.ok, true);
      assert.match(fbBody.prompt, /#42/);
      assert.match(fbBody.prompt, /src\/web\/App\.tsx:12/);
    } finally {
      await hub.close();
      try {
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      } catch {
        // Windows temp dir handle release lag
      }
    }
  });
});

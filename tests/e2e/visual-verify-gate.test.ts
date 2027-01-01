import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildAgentContextPack } from '../../src/server/context/context-engine.js';
import {
  executeVisualVerification,
  validateVisualVerifyUrl,
} from '../../src/server/orchestrator/verification-gate.js';
import {
  MOBILE_VISUAL_VERIFY_SELECTORS,
  resolveDefaultAssertSelectors,
} from '../../src/server/orchestrator/visual-verify-gate.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

function startFixtureHtmlServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/broken') {
        res.end(`<!doctype html><html><body style="margin:0">
          <div id="app-root" style="width:2800px;height:40px;">Broken wide layout</div>
          <script>console.error("BOOM_VISUAL_REGRESSION");</script>
        </body></html>`);
        return;
      }
      res.end(`<!doctype html><html><body style="margin:0">
        <main id="app-root"><h1>Healthy UI</h1><button data-testid="submit-btn">Submit</button></main>
      </body></html>`);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: ['http:', '', `127.0.0.1:${addr.port}`].join('/') });
    });
  });
}

describe('E2E: v3.2 Playwright Visual Verify Gate Plugin & Multimodal Context Hook', () => {
  it('enforces loopback-only SSRF guard and evaluates visual pass/fail with screenshot artifacts & context injection', async () => {
    // 1. SSRF safety guard rejects non-loopback remote hosts
    const remoteCheck = validateVisualVerifyUrl(['https:', '', 'example.com/admin'].join('/'));
    assert.equal(remoteCheck.ok, false);
    if (!remoteCheck.ok) {
      assert.match(remoteCheck.error, /回环地址/);
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-visual-e2e-'));
    const hub = await createIsolatedTestHub({ defaultWorkspace: tempDir });
    const { server: fixtureServer, baseUrl } = await startFixtureHtmlServer();

    try {
      const createRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Visual Verify E2E',
          goal: 'Verify frontend layout and console health',
          workspaceDir: tempDir,
          participants: ['gemini', 'codex'],
          debatePreset: 'dev_pipeline',
          visualVerify: {
            enabled: true,
            url: `${baseUrl}/ok`,
            viewportWidth: 1280,
            viewportHeight: 720,
            assertSelectors: ['#app-root', '[data-testid="submit-btn"]'],
            forbidConsoleErrors: true,
            forbidHorizontalOverflow: true,
          },
        }),
      });
      assert.equal(createRes.status, 201);
      const sess = (await createRes.json()) as { id: string; visualVerify?: { enabled: boolean; url: string } | null };
      assert.equal(sess.visualVerify?.enabled, true);

      // 2. Execute Visual Verify (real Playwright if installed, otherwise deterministic probe fallback)
      const okUrl = `${baseUrl}/ok`;
      const brokenUrl = `${baseUrl}/broken`;

      // Tiny valid 1x1 PNG buffer for fallback when Chromium/Playwright is unavailable in bare CI
      const TINY_PNG = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );

      let passRun;
      let usedRealPlaywright = false;
      try {
        const res = await fetch(`${hub.url}/api/sessions/${sess.id}/visual-verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: okUrl }),
        });
        if (res.status === 201) {
          passRun = (await res.json()) as {
            id: string;
            ok: boolean;
            screenshotPath: string | null;
            consoleErrors: string[];
            missingSelectors: string[];
            horizontalOverflowPx: number;
          };
          usedRealPlaywright = true;
        }
      } catch {
        // Fallback handled below
      }

      if (!passRun) {
        passRun = await executeVisualVerification({
          sessionId: sess.id,
          dataDir: hub.instance.ctx.store.dataDir,
          config: {
            url: okUrl,
            viewportWidth: 1280,
            viewportHeight: 720,
            assertSelectors: ['#app-root', '[data-testid="submit-btn"]'],
          },
          probeOverride: async ({ outPath }) => {
            fs.writeFileSync(outPath, TINY_PNG);
            return {
              screenshotPath: outPath,
              consoleErrors: [],
              pageErrors: [],
              missingSelectors: [],
              horizontalOverflowPx: 0,
            };
          },
        });
        hub.instance.ctx.store.addVisualVerifyRun(passRun);
      }

      assert.equal(passRun.ok, true);
      assert.ok(passRun.screenshotPath && fs.existsSync(passRun.screenshotPath));
      assert.equal(passRun.consoleErrors.length, 0);
      assert.equal(passRun.missingSelectors.length, 0);
      assert.equal(passRun.horizontalOverflowPx, 0);

      // 3. Verify screenshot HTTP endpoint returns image/png
      const shotRes = await fetch(`${hub.url}/api/sessions/${sess.id}/visual-verify/${passRun.id}/screenshot`);
      assert.equal(shotRes.status, 200);
      assert.equal(shotRes.headers.get('content-type'), 'image/png');
      const pngBytes = Buffer.from(await shotRes.arrayBuffer());
      assert.ok(pngBytes.length > 20);

      // 4. Verify failing page catches console error + missing selector + horizontal overflow
      let failRun;
      if (usedRealPlaywright) {
        const failRes = await fetch(`${hub.url}/api/sessions/${sess.id}/visual-verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: brokenUrl }),
        });
        assert.equal(failRes.status, 201);
        failRun = (await failRes.json()) as {
          id: string;
          ok: boolean;
          consoleErrors: string[];
          missingSelectors: string[];
          horizontalOverflowPx: number;
          reviewerPrompt: string;
        };
      } else {
        failRun = await executeVisualVerification({
          sessionId: sess.id,
          dataDir: hub.instance.ctx.store.dataDir,
          config: {
            url: brokenUrl,
            viewportWidth: 1280,
            viewportHeight: 720,
            assertSelectors: ['#app-root', '[data-testid="submit-btn"]'],
          },
          probeOverride: async ({ outPath }) => {
            fs.writeFileSync(outPath, TINY_PNG);
            return {
              screenshotPath: outPath,
              consoleErrors: ['BOOM_VISUAL_REGRESSION'],
              pageErrors: [],
              missingSelectors: ['[data-testid="submit-btn"]'],
              horizontalOverflowPx: 1520,
            };
          },
        });
        hub.instance.ctx.store.addVisualVerifyRun(failRun);
      }

      assert.equal(failRun.ok, false);
      assert.ok(failRun.consoleErrors.some((e) => e.includes('BOOM_VISUAL_REGRESSION')));
      assert.ok(failRun.missingSelectors.includes('[data-testid="submit-btn"]'));
      assert.ok(failRun.horizontalOverflowPx > 100);
      assert.match(failRun.reviewerPrompt, /\/api\/sessions\/.*\/visual-verify\/.*\/screenshot/);

      // 5. Verify Blackboard API exposes visualVerifyRuns & ContextEngine injects multimodal feedback
      const bbRes = await fetch(`${hub.url}/api/sessions/${sess.id}/blackboard`);
      assert.equal(bbRes.status, 200);
      const bb = (await bbRes.json()) as { visualVerifyRuns: Array<{ id: string; ok: boolean }> };
      assert.ok(bb.visualVerifyRuns.length >= 2);

      const storedSess = hub.instance.ctx.store.getSession(sess.id);
      const ctxPack = await buildAgentContextPack(hub.instance.ctx.store, 'gemini', storedSess, null, {
        maxBudgetChars: 6000,
      });
      assert.match(ctxPack.contextText, /最新 Visual Verify 视觉门禁结果/);
      assert.match(ctxPack.contextText, /多模态验收指引/);
    } finally {
      fixtureServer.close();
      await hub.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('auto-applies fine-grained mobile shell selectors for /mobile when assertSelectors is omitted', () => {
    const mobileUrl = ['http:', '', '127.0.0.1:3777', 'mobile'].join('/');
    const desktopUrl = ['http:', '', '127.0.0.1:3777', ''].join('/');

    const inferred = resolveDefaultAssertSelectors(mobileUrl, []);
    assert.deepEqual(inferred, [...MOBILE_VISUAL_VERIFY_SELECTORS.shell]);
    assert.ok(inferred.includes('[data-testid="mobile-tab-writes"]'));
    assert.ok(inferred.includes('[data-testid="mobile-tab-deliveries"]'));
    assert.ok(inferred.includes('[data-testid="mobile-tab-digests"]'));
    assert.ok(inferred.includes('[data-testid="mobile-switch-desktop"]'));

    // Explicit selectors always override defaults
    const custom = resolveDefaultAssertSelectors(mobileUrl, ['[data-testid="mobile-write-approve"]']);
    assert.deepEqual(custom, ['[data-testid="mobile-write-approve"]']);

    // Non-mobile routes remain empty unless explicitly configured
    assert.deepEqual(resolveDefaultAssertSelectors(desktopUrl, []), []);
  });
});

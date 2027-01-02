import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', '..', 'bridge-cli.mjs');

function startMockOtlpCollector(): Promise<{
  url: string;
  payloads: any[];
  close: () => Promise<void>;
}> {
  const payloads: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        payloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"partialSuccess":{}}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1/traces`,
        payloads,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('E2E v4.4 M25: Session Trace Waterfall, Zero-Dep OTLP Exporter & CLI init/bundle', () => {
  let hub: IsolatedTestHub;
  let collector: Awaited<ReturnType<typeof startMockOtlpCollector>>;
  let tempReposRoot: string;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
    collector = await startMockOtlpCollector();
    tempReposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v44-bundle-'));
    const cfg = hub.instance.ctx.store.getConfig();
    cfg.writePolicy.allowedDirs.push(tempReposRoot);
    hub.instance.ctx.store.saveConfig(cfg);
  });

  after(async () => {
    await collector.close();
    await hub.close();
    try {
      fs.rmSync(tempReposRoot, { recursive: true, force: true });
    } catch {}
  });

  it('records waterfall spans, exports DLP-clean OTLP/HTTP JSON payloads, and runs CLI init/bundle/approvals', async () => {
    // 1. Configure OTLP collector and test probe
    const patchOtlp = await fetch(`${hub.url}/api/ops/otlp`, {
      method: 'PATCH',
      headers: hub.authHeaders,
      body: JSON.stringify({ enabled: true, endpoint: collector.url, serviceName: 'agentbridge-e2e' }),
    });
    assert.equal(patchOtlp.status, 200);

    const testProbe = await fetch(`${hub.url}/api/ops/otlp/test`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(testProbe.status, 200);
    assert.ok(collector.payloads.length >= 1);
    assert.ok(Array.isArray(collector.payloads[0].resourceSpans));

    // 2. Run a verification command on a session and inspect waterfall + OTLP export
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'Waterfall Session', workspaceDir: hub.workspaceDir, participants: ['gemini'] }),
    });
    const sess = (await sessRes.json()) as { id: string };
    fs.writeFileSync(path.join(hub.workspaceDir, 'ok.mjs'), "console.log('wf_ok');\n", 'utf8');

    const verRes = await fetch(`${hub.url}/api/sessions/${sess.id}/verify`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ command: 'node ok.mjs', confirmed: true, postToChat: false }),
    });
    assert.equal(verRes.status, 200);

    const wfRes = await fetch(`${hub.url}/api/sessions/${sess.id}/waterfall`, { headers: hub.authHeaders });
    assert.equal(wfRes.status, 200);
    const wf = (await wfRes.json()) as { spanCount: number; spans: Array<{ kind: string; name: string; status: string }> };
    assert.ok(wf.spanCount >= 1);
    assert.ok(wf.spans.some((s) => s.kind === 'verify_gate' && s.status === 'ok'));

    // Wait briefly for async verify_gate span export to collector
    for (let i = 0; i < 25; i += 1) {
      const hasVerify = collector.payloads.some((p) => JSON.stringify(p).includes('verify_gate'));
      if (hasVerify) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(
      collector.payloads.some((p) => JSON.stringify(p).includes('verify_gate')),
      'Mock OTLP collector must receive verify_gate OpenTelemetry JSON span'
    );

    // 3. CLI `init` scaffolds a Node/TS repo locally
    const repoA = path.join(tempReposRoot, 'repo-a');
    const repoB = path.join(tempReposRoot, 'repo-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.writeFileSync(
      path.join(repoA, 'package.json'),
      JSON.stringify({ name: 'demo-service', scripts: { typecheck: 'tsc --noEmit', test: 'node --test' } }),
      'utf8'
    );

    const initOut = await execFileAsync(process.execPath, [CLI_PATH, 'init', '--repo', repoA], { windowsHide: true });
    const initJson = JSON.parse(initOut.stdout) as { ok: boolean; detectedStack: string; verifyCmd: string; created: string[] };
    assert.equal(initJson.ok, true);
    assert.equal(initJson.detectedStack, 'node-typescript');
    assert.equal(initJson.verifyCmd, 'npm run typecheck && npm test');
    assert.ok(fs.existsSync(path.join(repoA, '.agentbridge.json')));
    assert.ok(fs.existsSync(path.join(repoA, '.agentbridge', 'skills', 'repo-conventions', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(repoA, '.agentbridge', 'evals', 'smoke-eval.json')));

    // 4. Register a model pool endpoint & export sanitized bundle -> import into repoB
    await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        id: 'bundle-ep',
        name: 'Bundle Endpoint',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        defaultModel: 'claude-sonnet-4',
        capabilities: ['coding'],
      }),
    });

    const bundleFile = path.join(tempReposRoot, 'team-bundle.json');
    const connFlags = ['--host', '127.0.0.1', '--port', String(hub.port), '--token', hub.token];

    const expOut = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'bundle', 'export', '--repo', repoA, '--out', bundleFile, ...connFlags],
      { windowsHide: true }
    );
    const expJson = JSON.parse(expOut.stdout) as { ok: boolean; skills: number; evals: number };
    assert.equal(expJson.ok, true);
    assert.ok(expJson.skills >= 1);
    assert.ok(expJson.evals >= 1);

    const bundleRaw = fs.readFileSync(bundleFile, 'utf8');
    assert.ok(bundleRaw.includes('agentbridge-bundle/v1'));
    assert.ok(bundleRaw.includes('ANTHROPIC_API_KEY'));
    assert.ok(!bundleRaw.includes(hub.token), 'Exported bundle must NEVER leak hub auth token');

    const impOut = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'bundle', 'import', bundleFile, '--repo', repoB, ...connFlags],
      { windowsHide: true }
    );
    const impJson = JSON.parse(impOut.stdout) as { ok: boolean; written: string[] };
    assert.equal(impJson.ok, true);
    assert.ok(fs.existsSync(path.join(repoB, '.agentbridge', 'skills', 'repo-conventions', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(repoB, '.agentbridge', 'evals', 'smoke-eval.json')));

    // 5. CLI `approvals` returns pending counts JSON
    const appOut = await execFileAsync(process.execPath, [CLI_PATH, 'approvals', ...connFlags], { windowsHide: true });
    const appJson = JSON.parse(appOut.stdout) as { counts: { total: number } };
    assert.equal(typeof appJson.counts.total, 'number');
  });
});

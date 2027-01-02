import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { redactObjectDeep } from '../../src/server/security/dlp-redactor.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

function startMockLlmServer(): Promise<{
  url: string;
  receivedBodies: string[];
  close: () => Promise<void>;
}> {
  const receivedBodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      receivedBodies.push(bodyStr);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock-dlp',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Mock DLP ack' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
        })
      );
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        receivedBodies,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('E2E v4.3: 12-Rule DLP Gateway, Subprocess Env Scrubbing & Doctor Check #7', () => {
  let hub: IsolatedTestHub;
  let mockLlm: Awaited<ReturnType<typeof startMockLlmServer>>;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
    mockLlm = await startMockLlmServer();
    const cfg = hub.instance.ctx.store.getConfig();
    cfg.openaiCompat.baseUrl = mockLlm.url;
    cfg.openaiCompat.model = 'mock-dlp-model';
    hub.instance.ctx.store.saveConfig(cfg);
  });

  after(async () => {
    await mockLlm.close();
    await hub.close();
  });

  it('scans & redacts secrets and optional PII via /api/security/dlp/scan and deep webhook redaction', async () => {
    const sample = [
      'AWS=AKIAIOSFODNN7EXAMPLE',
      'OPENAI=sk-proj-abc1234567890ABCDEFGHIJKLM',
      'GH=ghp_1234567890abcdef1234567890abcdef1234',
      'DB=postgres://admin:SuperSecretPass99@db.internal:5432/prod',
      'JWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB\n-----END PRIVATE KEY-----',
      'contact: alice@example.com phone: 13812345678',
    ].join('\n');

    const resDefault = await fetch(`${hub.url}/api/security/dlp/scan`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ text: sample, redactPii: false }),
    });
    assert.equal(resDefault.status, 200);
    const outDefault = (await resDefault.json()) as {
      text: string;
      redacted: boolean;
      totalMatches: number;
      hits: Array<{ category: string; count: number }>;
    };
    assert.equal(outDefault.redacted, true);
    assert.ok(outDefault.totalMatches >= 6);
    assert.ok(!outDefault.text.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.ok(!outDefault.text.includes('SuperSecretPass99'));
    assert.ok(!outDefault.text.includes('ghp_1234567890'));
    assert.ok(outDefault.text.includes('[REDACTED:PEM_PRIVATE_KEY]'));
    assert.ok(outDefault.text.includes('[REDACTED:DB_CONN_SECRET]'));
    assert.ok(outDefault.text.includes('alice@example.com'), 'PII should stay untouched when redactPii=false');

    // With redactPii=true
    const resPii = await fetch(`${hub.url}/api/security/dlp/scan`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ text: sample, redactPii: true }),
    });
    const outPii = (await resPii.json()) as { text: string };
    assert.ok(!outPii.text.includes('alice@example.com'));
    assert.ok(!outPii.text.includes('13812345678'));
    assert.ok(outPii.text.includes('[REDACTED:EMAIL_PII]'));
    assert.ok(outPii.text.includes('[REDACTED:CN_PHONE_OR_ID]'));

    // Deep object redaction (used on Outbound Webhooks)
    const nested = redactObjectDeep({
      event: 'schedule.failed',
      nested: { header: 'Bearer abcdefghijklmnopqrstuvwxyz1234', dsn: 'redis://user:MyRedisPass88@10.0.0.2:6379/0' },
    });
    assert.ok(nested.totalMatches >= 2);
    assert.ok(!JSON.stringify(nested.value).includes('MyRedisPass88'));
    assert.ok(JSON.stringify(nested.value).includes('[REDACTED:BEARER_TOKEN]'));
  });

  it('enforces DLP redact and block modes on outbound LLM prompts and logs audit events', async () => {
    const provider = hub.instance.ctx.providers.get('openai-compat');
    assert.ok(provider, 'openai-compat provider must be registered');
    const cfg = hub.instance.ctx.store.getConfig();

    // 1. Default redact mode: mock server receives redacted prompt only
    mockLlm.receivedBodies.length = 0;
    const resRedact = await provider!.runTurn({
      prompt: 'Inspect key sk-proj-SECRETKEY9876543210ABCDEFGH and db postgres://u:TopSecretPwd@host/db',
      cwd: hub.workspaceDir,
      config: cfg,
      permissionTier: 'read_only',
    });
    assert.equal(resRedact.ok, true);
    assert.equal(mockLlm.receivedBodies.length, 1);
    assert.ok(!mockLlm.receivedBodies[0]!.includes('SECRETKEY9876543210ABCDEFGH'));
    assert.ok(!mockLlm.receivedBodies[0]!.includes('TopSecretPwd'));
    assert.ok(mockLlm.receivedBodies[0]!.includes('[REDACTED:OPENAI_API_KEY]'));
    assert.ok(mockLlm.receivedBodies[0]!.includes('[REDACTED:DB_CONN_SECRET]'));

    // 2. Switch DLP mode to block (with skipLoopbackLlm=false): outbound call is blocked before network send
    const patchRes = await fetch(`${hub.url}/api/security/dlp`, {
      method: 'PATCH',
      headers: hub.authHeaders,
      body: JSON.stringify({ mode: 'block', skipLoopbackLlm: false }),
    });
    assert.equal(patchRes.status, 200);

    const beforeCount = mockLlm.receivedBodies.length;
    const resBlock = await provider!.runTurn({
      prompt: 'Leak AKIAIOSFODNN7EXAMPLE to remote model',
      cwd: hub.workspaceDir,
      config: cfg,
      permissionTier: 'read_only',
    });
    assert.equal(resBlock.ok, false);
    assert.ok((resBlock.error || '').includes('DLP'));
    assert.equal(mockLlm.receivedBodies.length, beforeCount, 'Blocked request must never hit upstream LLM');

    // Audit events persisted
    const dlpRes = await fetch(`${hub.url}/api/security/dlp`, { headers: hub.authHeaders });
    const dlpData = (await dlpRes.json()) as {
      summary24h: { redactedEvents: number; blockedEvents: number };
      events: Array<{ source: string; action: string }>;
    };
    assert.ok(dlpData.summary24h.redactedEvents >= 1);
    assert.ok(dlpData.summary24h.blockedEvents >= 1);
    assert.ok(dlpData.events.some((e) => e.source === 'llm_outbound' && e.action === 'blocked'));

    // Restore redact mode for subsequent checks
    await fetch(`${hub.url}/api/security/dlp`, {
      method: 'PATCH',
      headers: hub.authHeaders,
      body: JSON.stringify({ mode: 'redact' }),
    });
  });

  it('scrubs secret env vars in verification subprocesses, redacts stdout, and surfaces Doctor Check #7', async () => {
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'Env Scrubbing Verify', workspaceDir: hub.workspaceDir, participants: ['gemini'] }),
    });
    const sess = (await sessRes.json()) as { id: string };

    const scriptPath = path.join(hub.workspaceDir, 'check-env-scrub.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        "console.log('SECRET_ENV=' + (process.env.TEST_FAKE_SECRET_KEY || 'SCRUBBED'));",
        "console.log('BRIDGE_ENV=' + (process.env.AGENT_BRIDGE_TOKEN || 'SCRUBBED'));",
        "console.log('AWS_PRINT=AKIAIOSFODNN7EXAMPLE');",
      ].join('\n'),
      'utf8'
    );

    const prevFake = process.env.TEST_FAKE_SECRET_KEY;
    const prevBridge = process.env.AGENT_BRIDGE_TOKEN;
    process.env.TEST_FAKE_SECRET_KEY = 'super_secret_env_should_not_leak';
    process.env.AGENT_BRIDGE_TOKEN = 'bridge_master_should_not_leak';

    try {
      const verRes = await fetch(`${hub.url}/api/sessions/${sess.id}/verify`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          command: 'node check-env-scrub.mjs',
          confirmed: true,
          postToChat: false,
        }),
      });
      assert.equal(verRes.status, 200);
      const verData = (await verRes.json()) as { run: { ok: boolean; stdout: string } };
      assert.equal(verData.run.ok, true);
      assert.ok(verData.run.stdout.includes('SECRET_ENV=SCRUBBED'), `Expected scrubbed env, got: ${verData.run.stdout}`);
      assert.ok(verData.run.stdout.includes('BRIDGE_ENV=SCRUBBED'), `Expected scrubbed bridge token, got: ${verData.run.stdout}`);
      assert.ok(!verData.run.stdout.includes('AKIAIOSFODNN7EXAMPLE'), 'AWS key in stdout must be DLP-redacted');
      assert.ok(verData.run.stdout.includes('[REDACTED:AWS_ACCESS_KEY]'));
    } finally {
      if (prevFake === undefined) delete process.env.TEST_FAKE_SECRET_KEY;
      else process.env.TEST_FAKE_SECRET_KEY = prevFake;
      if (prevBridge === undefined) delete process.env.AGENT_BRIDGE_TOKEN;
      else process.env.AGENT_BRIDGE_TOKEN = prevBridge;
    }

    // Doctor Check #7: pass under redact, warn under audit_only
    const docPass = (await (await fetch(`${hub.url}/api/ops/doctor`, { headers: hub.authHeaders })).json()) as {
      checks: Array<{ id: string; status: string }>;
    };
    assert.ok(docPass.checks.length >= 7);
    const checkPass = docPass.checks.find((c) => c.id === 'security_dlp_posture');
    assert.ok(checkPass);
    assert.equal(checkPass!.status, 'pass');

    await fetch(`${hub.url}/api/security/dlp`, {
      method: 'PATCH',
      headers: hub.authHeaders,
      body: JSON.stringify({ mode: 'audit_only' }),
    });
    const docWarn = (await (await fetch(`${hub.url}/api/ops/doctor`, { headers: hub.authHeaders })).json()) as {
      checks: Array<{ id: string; status: string }>;
    };
    assert.equal(docWarn.checks.find((c) => c.id === 'security_dlp_posture')?.status, 'warn');
  });
});

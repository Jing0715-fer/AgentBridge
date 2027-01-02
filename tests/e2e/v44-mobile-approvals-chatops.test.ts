import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { addOutboundWebhook } from '../../src/server/control-plane/outbound-webhook.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

function startWebhookReceiver(): Promise<{
  url: string;
  events: Array<{ event: string; payload: any }>;
  close: () => Promise<void>;
}> {
  const events: Array<{ event: string; payload: any }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      events.push({ event: String(body.event || ''), payload: body.payload });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/hook`,
        events,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('E2E v4.4 M23: Unified Approvals Hub & One-Time HMAC ChatOps Callbacks', () => {
  let hub: IsolatedTestHub;
  let hookSrv: Awaited<ReturnType<typeof startWebhookReceiver>>;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
    hookSrv = await startWebhookReceiver();
    addOutboundWebhook(hub.instance.ctx.store, {
      url: hookSrv.url,
      events: ['approval.required', 'chatops.executed'],
      secret: 'test_chatops_hook_secret',
    });
  });

  after(async () => {
    await hookSrv.close();
    await hub.close();
  });

  it('aggregates writes + plan gates + workflow gates and enforces single-use HMAC ChatOps tokens', async () => {
    // 1. Create a session in awaiting_approval state (Plan Gate)
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'ChatOps Plan Session',
        goal: 'Ship feature safely',
        workspaceDir: hub.workspaceDir,
        participants: ['gemini', 'codex'],
        requirePlanApproval: true,
      }),
    });
    const sess = (await sessRes.json()) as { id: string };
    const storedSess = hub.instance.ctx.store.getSession(sess.id)!;
    storedSess.status = 'awaiting_approval';
    storedSess.pendingPlan = {
      summary: 'Two-step plan',
      tasks: [{ id: 't1', title: 'Write code', ownerAgent: 'codex', dependsOn: [], files: ['a.ts'], description: '' }],
      proposedBy: 'gemini',
      proposedAt: new Date().toISOString(),
      sourceMessageId: null,
    };
    hub.instance.ctx.store.upsertSession(storedSess);

    // 2. Propose a file write (lands in pending & fires approval.required webhook with signed actionTokens)
    const targetFile = path.join(hub.workspaceDir, 'chatops-note.txt');
    const propRes = await fetch(`${hub.url}/api/writes/propose`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        targetPath: targetFile,
        content: 'Approved remotely via ChatOps!',
        mode: 'overwrite',
        reason: 'ChatOps test',
        requestedBy: 'codex',
        sessionId: sess.id,
      }),
    });
    assert.equal(propRes.status, 201);
    const prop = (await propRes.json()) as { id: string; status: string };
    assert.equal(prop.status, 'pending');

    // Wait briefly for async approval.required webhook delivery
    for (let i = 0; i < 30; i += 1) {
      if (hookSrv.events.some((e) => e.event === 'approval.required' && e.payload?.targetId === prop.id)) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const approvalEv = hookSrv.events.find((e) => e.event === 'approval.required' && e.payload?.targetId === prop.id);
    assert.ok(approvalEv, 'approval.required outbound webhook must be delivered');
    const approveToken = String(approvalEv!.payload.actionTokens.approve);
    assert.ok(approveToken.startsWith('abact_'));

    // 3. Verify GET /api/approvals/pending aggregates writes + planGates
    const pendingRes = await fetch(`${hub.url}/api/approvals/pending`, { headers: hub.authHeaders });
    assert.equal(pendingRes.status, 200);
    const pending = (await pendingRes.json()) as {
      counts: { writes: number; planGates: number; total: number };
    };
    assert.equal(pending.counts.writes, 1);
    assert.equal(pending.counts.planGates, 1);
    assert.ok(pending.counts.total >= 2);

    // 4. Execute ChatOps approval using ONLY the one-time token (no Bearer header, simulate non-loopback Host check via token path)
    const execRes = await fetch(`${hub.url}/api/control-plane/chatops/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionToken: approveToken, note: 'LGTM from Feishu' }),
    });
    assert.equal(execRes.status, 200);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'Approved remotely via ChatOps!');

    // 5. Replaying the exact same token MUST fail with 409 (replay protection)
    const replayRes = await fetch(`${hub.url}/api/control-plane/chatops/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionToken: approveToken }),
    });
    assert.equal(replayRes.status, 409);

    // 6. Tampered signature MUST fail with 401
    const tampered = `${approveToken.slice(0, -4)}0000`;
    const tamperRes = await fetch(`${hub.url}/api/control-plane/chatops/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionToken: tampered }),
    });
    assert.equal(tamperRes.status, 401);

    // 7. Issue one-time steer_session token and execute it cleanly
    const steerTokRes = await fetch(`${hub.url}/api/control-plane/chatops/tokens`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ action: 'steer_session', targetId: sess.id, ttlSec: 300 }),
    });
    assert.equal(steerTokRes.status, 201);
    const steerTok = (await steerTokRes.json()) as { token: string };

    const steerExec = await fetch(`${hub.url}/api/control-plane/chatops/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionToken: steerTok.token, instruction: '优先补齐单测覆盖率' }),
    });
    assert.equal(steerExec.status, 200);

    const steerQueue = (await (
      await fetch(`${hub.url}/api/sessions/${sess.id}/steer`, { headers: hub.authHeaders })
    ).json()) as { pending: Array<{ instruction: string }> };
    assert.ok(steerQueue.pending.some((p) => p.instruction.includes('补齐单测')));
  });
});

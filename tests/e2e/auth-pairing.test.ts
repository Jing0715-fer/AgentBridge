import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

describe('E2E: Local Loopback Boundary & Remote 6-Digit One-Time Pairing Auth', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub();
  });

  after(async () => {
    await hub.close();
  });

  it('allows loopback bootstrap, blocks unauthenticated remote requests, and enforces single-use pairing codes', async () => {
    // 1. Loopback client can auto-bootstrap session cookie
    const bootResp = await fetch(`${hub.url}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { Origin: hub.url },
    });
    assert.equal(bootResp.status, 200);
    const boot = (await bootResp.json()) as { ok: boolean; loopback: boolean; csrfToken: string };
    assert.equal(boot.ok, true);
    assert.equal(boot.loopback, true);
    assert.ok(boot.csrfToken.length >= 16);

    // Confirm /api/auth/status reports authenticated=true with bootstrapped cookie
    const bootCookie = bootResp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const statusResp = await fetch(`${hub.url}/api/auth/status`, {
      headers: { Cookie: bootCookie },
    });
    assert.equal(statusResp.status, 200);
    const statusJson = (await statusResp.json()) as { authenticated: boolean; loopback: boolean };
    assert.equal(statusJson.authenticated, true);
    assert.equal(statusJson.loopback, true);

    // 2. Simulated non-loopback request (external Host header without auth cookie or Bearer token) MUST return 401
    const unauthRemote = await hub.instance.app.request('http://lan.example.local:3880/api/state', {
      method: 'GET',
      headers: { Host: 'lan.example.local:3880' },
    });
    assert.equal(unauthRemote.status, 401);

    // 3. Desktop issues a 6-digit one-time pairing code
    const codeResp = await fetch(`${hub.url}/api/auth/pairing-code`, {
      method: 'POST',
      headers: hub.authHeaders,
    });
    assert.equal(codeResp.status, 200);
    const { code } = (await codeResp.json()) as { code: string; ttlSec: number };
    assert.match(code, /^\d{6}$/);

    // 4. Remote client redeems code via /api/auth/pair and receives HttpOnly session cookie + CSRF token
    const pairResp = await hub.instance.app.request('http://lan.example.local:3880/api/auth/pair', {
      method: 'POST',
      headers: {
        Host: 'lan.example.local:3880',
        Origin: 'http://lan.example.local:3880',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code }),
    });
    assert.equal(pairResp.status, 200);
    const pairData = (await pairResp.json()) as { ok: boolean; csrfToken: string };
    assert.equal(pairData.ok, true);
    assert.ok(pairData.csrfToken);

    const setCookies = pairResp.headers.getSetCookie();
    const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');
    assert.ok(cookieHeader.includes('ab_session='));

    // 5. Paired remote client can access protected GET and CSRF-protected POST endpoints
    const stateResp = await hub.instance.app.request('http://lan.example.local:3880/api/sessions', {
      method: 'GET',
      headers: { Host: 'lan.example.local:3880', Cookie: cookieHeader },
    });
    assert.equal(stateResp.status, 200);

    // 6. Replaying the same 6-digit pairing code MUST fail (strictly single-use!)
    const replayResp = await hub.instance.app.request('http://lan.example.local:3880/api/auth/pair', {
      method: 'POST',
      headers: {
        Host: 'lan.example.local:3880',
        Origin: 'http://lan.example.local:3880',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code }),
    });
    assert.equal(replayResp.status, 401);
  });

  it('enforces least-privilege controlPlaneToken strictly scoped to POST /api/control-plane/events', async () => {
    const cpToken = hub.instance.ctx.auth.controlPlaneToken;
    assert.ok(cpToken.startsWith('abcp_'));
    assert.notEqual(cpToken, hub.instance.ctx.auth.masterToken);

    // Must be REJECTED on admin / state endpoints
    const blockedState = await hub.instance.app.request('http://lan.example.local:3880/api/state', {
      method: 'GET',
      headers: {
        Host: 'lan.example.local:3880',
        Authorization: `Bearer ${cpToken}`,
      },
    });
    assert.equal(blockedState.status, 401);

    const blockedSessions = await hub.instance.app.request('http://lan.example.local:3880/api/sessions', {
      method: 'POST',
      headers: {
        Host: 'lan.example.local:3880',
        Authorization: `Bearer ${cpToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'should-fail' }),
    });
    assert.equal(blockedSessions.status, 401);

    // Must be ALLOWED on POST /api/control-plane/events
    const allowedIngest = await hub.instance.app.request('http://lan.example.local:3880/api/control-plane/events', {
      method: 'POST',
      headers: {
        Host: 'lan.example.local:3880',
        Authorization: `Bearer ${cpToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'git_hook',
        eventName: 'post-commit',
        branchName: 'agentbridge/self-loop-test',
        internal: true,
      }),
    });
    assert.equal(allowedIngest.status, 200);
  });
});

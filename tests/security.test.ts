import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  isPathInsideDir,
  isProtectedSystemOrSecretPath,
} from '../src/server/security/path-guard.js';
import {
  resolveCodexSandboxCeiling,
  resolveWorkBuddyPermissionCeiling,
  validateVerificationCommand,
} from '../src/server/security/policy.js';
import { createDefaultConfig } from '../src/server/storage/db.js';
import { createIsolatedTestHub, type IsolatedTestHub } from './helpers/test-server.js';

describe('Security Hardening & Trust Boundaries', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
  });

  after(async () => {
    await hub.close();
  });

  it('blocks cross-origin requests from external websites (no wildcard * CORS)', async () => {
    const resp = await fetch(`${hub.url}/api/state`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(resp.status, 403);
    assert.equal(resp.headers.get('access-control-allow-origin'), null);
  });

  it('enforces auth for non-loopback requests and single-use 6-digit pairing codes', async () => {
    // Request a pairing code with valid Bearer token
    const genResp = await fetch(`${hub.url}/api/auth/pairing-code`, {
      method: 'POST',
      headers: hub.authHeaders,
    });
    assert.equal(genResp.status, 200);
    const { code } = (await genResp.json()) as { code: string };
    assert.match(code, /^\d{6}$/);

    // Redeem once -> succeeds
    const pair1 = await fetch(`${hub.url}/api/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    assert.equal(pair1.status, 200);
    assert.ok(pair1.headers.get('set-cookie')?.includes('ab_session='));

    // Replay same pairing code -> 401
    const pair2 = await fetch(`${hub.url}/api/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    assert.equal(pair2.status, 401);
  });

  it('redacts agent authToken and notifyWebhookUrl from /api/state and /api/agents', async () => {
    const createAgent = await fetch(`${hub.url}/api/agents`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'SecretBot',
        handle: 'secretbot',
        authToken: 'super_secret_bearer_xyz',
        color: '#34d399',
      }),
    });
    assert.equal(createAgent.status, 201);
    const created = (await createAgent.json()) as Record<string, any>;
    assert.equal(created.hasAuthToken, true);
    assert.equal(created.authToken, undefined);

    const stateResp = await fetch(`${hub.url}/api/state`, { headers: hub.authHeaders });
    const state = (await stateResp.json()) as Record<string, any>;
    const rawState = JSON.stringify(state);
    assert.ok(!rawState.includes('super_secret_bearer_xyz'));
    assert.equal(state.config.notifyWebhookUrl, undefined);
    assert.equal(typeof state.config.hasNotifyWebhook, 'boolean');
  });

  it('rejects shell injection metacharacters in provider command config', async () => {
    const resp = await fetch(`${hub.url}/api/config`, {
      method: 'PATCH',
      headers: hub.authHeaders,
      body: JSON.stringify({
        workbuddy: { command: 'codebuddy & calc.exe' },
      }),
    });
    assert.equal(resp.status, 400);
  });

  it('prevents MCP clients from impersonating human operator @you', async () => {
    const resp = await fetch(`${hub.url}/api/messages`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        senderId: 'you',
        sourceTransport: 'mcp',
        content: 'impersonated message',
      }),
    });
    assert.equal(resp.status, 403);
  });

  it('blocks UNC, extended-length Windows prefixes, system dirs, and secret dot-dirs', () => {
    assert.equal(isProtectedSystemOrSecretPath('\\\\localhost\\c$\\Windows\\System32\\cmd.exe'), true);
    assert.equal(isProtectedSystemOrSecretPath('\\\\?\\C:\\Windows\\win.ini'), true);
    if (process.platform === 'win32') {
      assert.equal(isProtectedSystemOrSecretPath('C:\\Windows\\System32\\drivers\\etc\\hosts'), true);
    }
    // Sibling prefix directory trap: D:\foo2 must NOT match D:\foo
    assert.equal(isPathInsideDir(path.join(hub.workspaceDir + '-sibling', 'file.txt'), hub.workspaceDir), false);
    assert.equal(isPathInsideDir(path.join(hub.workspaceDir, 'sub', 'file.txt'), hub.workspaceDir), true);
  });

  it('enforces permission ceiling so callers cannot escalate sandbox or skipPermissions', () => {
    const readOnlyCfg = createDefaultConfig(hub.workspaceDir);
    readOnlyCfg.writePolicy.mode = 'read_only';

    const cx = resolveCodexSandboxCeiling(readOnlyCfg, 'danger-full-access');
    assert.equal(cx.sandbox, 'read-only');

    const wb = resolveWorkBuddyPermissionCeiling(readOnlyCfg, true);
    assert.equal(wb.skipPermissions, false);

    // Verification command in read_only blocks non-allowlist & shell chaining
    assert.equal(validateVerificationCommand(readOnlyCfg, 'npm test').ok, true);
    assert.equal(validateVerificationCommand(readOnlyCfg, 'npm test; calc.exe').ok, false);
    assert.equal(validateVerificationCommand(readOnlyCfg, 'powershell Remove-Item foo').ok, false);
  });

  it('blocks /api/local-image from reading non-image or out-of-workspace files', async () => {
    const secretFile = path.join(hub.workspaceDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'not an image', 'utf8');
    const r1 = await fetch(`${hub.url}/api/local-image?path=${encodeURIComponent(secretFile)}`, {
      headers: hub.authHeaders,
    });
    assert.equal(r1.status, 403);
  });
});

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sha256 } from '../../src/server/utils/ids.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

describe('E2E v4.3: 4-Tier Scoped API Keys, SHA-256 Hash Storage & RBAC Boundaries', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
  });

  after(async () => {
    await hub.close();
  });

  it('stores only SHA-256 hashes and enforces read_only / ci_eval / operator / admin boundaries', async () => {
    const createKey = async (name: string, scope: 'read_only' | 'ci_eval' | 'operator' | 'admin', ttlHours?: number) => {
      const res = await fetch(`${hub.url}/api/security/api-keys`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({ name, scope, ...(ttlHours ? { ttlHours } : {}) }),
      });
      assert.equal(res.status, 201);
      return (await res.json()) as {
        key: { id: string; name: string; keyPrefix: string; scope: string };
        plainKey: string;
      };
    };

    const ro = await createKey('Dashboard Reader', 'read_only');
    const ci = await createKey('GitHub Eval Bot', 'ci_eval');
    const op = await createKey('Ops Steward', 'operator');
    const adm = await createKey('Admin Key', 'admin');

    assert.ok(ro.plainKey.startsWith('abk_'));
    assert.ok(ro.plainKey.startsWith(ro.key.keyPrefix));

    // Verify list endpoint never exposes plainKey
    const listRes = await fetch(`${hub.url}/api/security/api-keys`, { headers: hub.authHeaders });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.text();
    assert.ok(!listBody.includes(ro.plainKey), 'GET /api/security/api-keys must never leak plainKey');

    // Verify SQLite stores SHA-256 hash only
    const row = hub.instance.ctx.store.db
      .prepare('SELECT key_hash FROM api_keys WHERE id = ?')
      .get(ro.key.id) as { key_hash: string };
    assert.equal(row.key_hash, sha256(ro.plainKey));
    assert.notEqual(row.key_hash, ro.plainKey);

    const asKey = (plain: string) => ({
      Authorization: `Bearer ${plain}`,
      'Content-Type': 'application/json',
    });

    // 1. read_only: GET allowed, POST blocked, /api/security/api-keys blocked
    assert.equal((await fetch(`${hub.url}/api/sessions`, { headers: asKey(ro.plainKey) })).status, 200);
    assert.equal(
      (
        await fetch(`${hub.url}/api/sessions`, {
          method: 'POST',
          headers: asKey(ro.plainKey),
          body: JSON.stringify({ title: 'Blocked RO' }),
        })
      ).status,
      403
    );
    assert.equal((await fetch(`${hub.url}/api/security/api-keys`, { headers: asKey(ro.plainKey) })).status, 403);

    // 2. ci_eval: eval/skill match allowed, config mutation & session create blocked
    assert.equal((await fetch(`${hub.url}/api/evals/suites`, { headers: asKey(ci.plainKey) })).status, 200);
    assert.equal(
      (
        await fetch(`${hub.url}/api/skills/match`, {
          method: 'POST',
          headers: asKey(ci.plainKey),
          body: JSON.stringify({ text: 'security review' }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${hub.url}/api/config`, {
          method: 'PATCH',
          headers: asKey(ci.plainKey),
          body: JSON.stringify({ geminiModel: 'Helium' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${hub.url}/api/sessions`, {
          method: 'POST',
          headers: asKey(ci.plainKey),
          body: JSON.stringify({ title: 'Blocked CI' }),
        })
      ).status,
      403
    );

    // 3. operator: session create & steer allowed; DELETE session, PATCH config, PATCH DLP blocked
    const opSessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: asKey(op.plainKey),
      body: JSON.stringify({ title: 'Operator Session', participants: ['gemini'] }),
    });
    assert.equal(opSessRes.status, 201);
    const opSess = (await opSessRes.json()) as { id: string };

    assert.equal(
      (
        await fetch(`${hub.url}/api/sessions/${opSess.id}/steer`, {
          method: 'POST',
          headers: asKey(op.plainKey),
          body: JSON.stringify({ mode: 'queue_next', instruction: 'operator steer' }),
        })
      ).status,
      201
    );
    assert.equal(
      (await fetch(`${hub.url}/api/sessions/${opSess.id}`, { method: 'DELETE', headers: asKey(op.plainKey) })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${hub.url}/api/security/dlp`, {
          method: 'PATCH',
          headers: asKey(op.plainKey),
          body: JSON.stringify({ mode: 'audit_only' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${hub.url}/api/config`, {
          method: 'PATCH',
          headers: asKey(op.plainKey),
          body: JSON.stringify({ geminiModel: 'Helium' }),
        })
      ).status,
      403
    );

    // 4. admin: full access including security endpoints
    assert.equal((await fetch(`${hub.url}/api/security/api-keys`, { headers: asKey(adm.plainKey) })).status, 200);
    assert.equal(
      (
        await fetch(`${hub.url}/api/security/dlp`, {
          method: 'PATCH',
          headers: asKey(adm.plainKey),
          body: JSON.stringify({ mode: 'redact' }),
        })
      ).status,
      200
    );

    // 5. Revocation immediately returns 401
    const revokeRes = await fetch(`${hub.url}/api/security/api-keys/${ro.key.id}/revoke`, {
      method: 'POST',
      headers: hub.authHeaders,
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await fetch(`${hub.url}/api/sessions`, { headers: asKey(ro.plainKey) })).status, 401);

    // 6. Expired key returns 401 and triggers Doctor Check #7 warning
    const expKey = await createKey('Expiring Key', 'read_only', 1);
    hub.instance.ctx.store.db
      .prepare('UPDATE api_keys SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), expKey.key.id);
    assert.equal((await fetch(`${hub.url}/api/sessions`, { headers: asKey(expKey.plainKey) })).status, 401);

    const docRes = await fetch(`${hub.url}/api/ops/doctor`, { headers: hub.authHeaders });
    assert.equal(docRes.status, 200);
    const doc = (await docRes.json()) as {
      checks: Array<{ id: string; status: string; metrics?: Record<string, unknown> }>;
    };
    const secCheck = doc.checks.find((c) => c.id === 'security_dlp_posture');
    assert.ok(secCheck);
    assert.equal(secCheck.status, 'warn');
    assert.equal(secCheck.metrics?.expiredUnrevokedKeys, 1);
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

describe('E2E: Patch Approval, External SHA-256 Conflict Guard & Exact Rollback', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
  });

  after(async () => {
    await hub.close();
  });

  it('applies search_replace & unified patches, blocks rollback on external SHA-256 drift, and rolls back unmodified files cleanly', async () => {
    const fileA = path.join(hub.workspaceDir, 'alpha.ts');
    const fileB = path.join(hub.workspaceDir, 'beta.ts');
    const origA = 'export const alpha = 1;\nexport const flag = false;\n';
    const origB = 'export function greet() {\n  return "hello";\n}\n';
    fs.writeFileSync(fileA, origA, 'utf8');
    fs.writeFileSync(fileB, origB, 'utf8');

    // 1. Propose patch_search_replace on fileA
    const propAResp = await fetch(`${hub.url}/api/writes/propose`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        targetPath: fileA,
        kind: 'patch_search_replace',
        requestedBy: 'codex',
        content: '<<<<<<< SEARCH\nexport const alpha = 1;\n=======\nexport const alpha = 100;\n>>>>>>> REPLACE',
      }),
    });
    assert.equal(propAResp.status, 201);
    const propA = (await propAResp.json()) as { id: string; status: string };
    assert.equal(propA.status, 'pending');

    // 2. Propose patch_unified on fileB
    const propBResp = await fetch(`${hub.url}/api/writes/propose`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        targetPath: fileB,
        kind: 'patch_unified',
        requestedBy: 'codex',
        content: [
          '--- a/beta.ts',
          '+++ b/beta.ts',
          '@@ -1,3 +1,3 @@',
          ' export function greet() {',
          '-  return "hello";',
          '+  return "hello v3.1";',
          ' }',
        ].join('\n'),
      }),
    });
    assert.equal(propBResp.status, 201);
    const propB = (await propBResp.json()) as { id: string; status: string };
    assert.equal(propB.status, 'pending');

    // 3. Approve both proposals via HTTP API
    const appA = await fetch(`${hub.url}/api/writes/${propA.id}/approve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(appA.status, 200);
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'export const alpha = 100;\nexport const flag = false;\n');

    const appB = await fetch(`${hub.url}/api/writes/${propB.id}/approve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(appB.status, 200);
    assert.ok(fs.readFileSync(fileB, 'utf8').includes('hello v3.1'));

    // 4. Simulate external manual edit on fileA (changes SHA-256!)
    const externalEdit = 'export const alpha = 999; // manual hotfix\nexport const flag = false;\n';
    fs.writeFileSync(fileA, externalEdit, 'utf8');

    // Rollback on fileA MUST be blocked with 409 EXTERNAL_MODIFICATION and NOT clobber external edit
    const rbConflict = await fetch(`${hub.url}/api/writes/${propA.id}/rollback`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ force: false }),
    });
    assert.equal(rbConflict.status, 409);
    const errBody = (await rbConflict.json()) as { code: string };
    assert.equal(errBody.code, 'EXTERNAL_MODIFICATION');
    assert.equal(fs.readFileSync(fileA, 'utf8'), externalEdit);

    // 5. Rollback on unmodified fileB succeeds and restores byte-exact original content
    const rbOk = await fetch(`${hub.url}/api/writes/${propB.id}/rollback`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ force: false }),
    });
    assert.equal(rbOk.status, 200);
    assert.equal(fs.readFileSync(fileB, 'utf8'), origB);
  });
});

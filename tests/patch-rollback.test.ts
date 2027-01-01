import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  applySearchReplacePatch,
  applyUnifiedDiffPatch,
  parseStructuredWriteBlocks,
} from '../src/server/policy/patch-engine.js';
import { createIsolatedTestHub, type IsolatedTestHub } from './helpers/test-server.js';

describe('Surgical Patch Engine, Atomic Write & Conflict-Checked Rollback', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
  });

  after(async () => {
    await hub.close();
  });

  it('parses explicit [WRITE-FILE] & [PATCH-FILE] (including nested backticks) and ignores Tier 3 prose heuristics', () => {
    // 1. Prose mentioning a Windows file path + "保存" + big code block MUST NOT trigger a write proposal!
    const dangerousReviewProse = [
      '建议将以下示例保存到 `D:\\AI-web-app\\multi-agent\\server.js` 并导出此函数：',
      '```js',
      'export function tinySnippet() { return "do not overwrite entire 4000-line file!"; }',
      '```',
    ].join('\n');
    assert.equal(parseStructuredWriteBlocks(dangerousReviewProse).length, 0);

    // 2. Explicit 4-backtick fenced WRITE-FILE containing nested triple backticks parses intact
    const nestedMd = [
      '[WRITE-FILE path="D:\\demo\\doc.md" mode="overwrite"]',
      '````markdown',
      '# Title',
      '```ts',
      'const x = 1;',
      '```',
      '````',
    ].join('\n');
    const parsedMd = parseStructuredWriteBlocks(nestedMd);
    assert.equal(parsedMd.length, 1);
    assert.equal(parsedMd[0]!.kind, 'overwrite');
    assert.ok(parsedMd[0]!.content.includes('const x = 1;'));

    // 3. Explicit PATCH-FILE search_replace parses accurately
    const patchReply = [
      '[PATCH-FILE path="D:\\demo\\app.ts" mode="search_replace"]',
      '```text',
      '<<<<<<< SEARCH',
      'const a = 1;',
      '=======',
      'const a = 2;',
      '>>>>>>> REPLACE',
      '```',
    ].join('\n');
    const parsedPatch = parseStructuredWriteBlocks(patchReply);
    assert.equal(parsedPatch.length, 1);
    assert.equal(parsedPatch[0]!.kind, 'patch_search_replace');
  });

  it('applies SEARCH/REPLACE and Unified Diff patches accurately and rejects ambiguous matches', () => {
    const src = 'line1\nconst port = 3880;\nline3\n';
    const patched = applySearchReplacePatch(
      src,
      '<<<<<<< SEARCH\nconst port = 3880;\n=======\nconst port = 4000;\n>>>>>>> REPLACE'
    );
    assert.equal(patched, 'line1\nconst port = 4000;\nline3\n');

    assert.throws(
      () => applySearchReplacePatch('dup\ndup\n', '<<<<<<< SEARCH\ndup\n=======\nnew\n>>>>>>> REPLACE'),
      /匹配到多处/
    );

    const unified = applyUnifiedDiffPatch(
      'alpha\nbeta\ngamma\n',
      '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma'
    );
    assert.equal(unified, 'alpha\nBETA\ngamma\n');
  });

  it('approves a search_replace proposal, detects external edit conflict on rollback, and allows forced rollback', async () => {
    const targetFile = path.join(hub.workspaceDir, 'sample.ts');
    fs.writeFileSync(targetFile, 'export const version = "v2";\nexport const ok = true;\n', 'utf8');

    const proposeResp = await fetch(`${hub.url}/api/writes/propose`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        targetPath: targetFile,
        mode: 'search_replace',
        content: '<<<<<<< SEARCH\nexport const version = "v2";\n=======\nexport const version = "v3";\n>>>>>>> REPLACE',
        requestedBy: 'codex',
        reason: 'Upgrade version constant',
      }),
    });
    assert.equal(proposeResp.status, 201);
    const prop = (await proposeResp.json()) as any;
    assert.equal(prop.status, 'pending');
    assert.equal(prop.kind, 'patch_search_replace');
    assert.ok(prop.sizeBytes > 0);
    assert.ok(prop.diff.diffText.includes('+export const version = "v3";'));

    // Approve
    const appResp = await fetch(`${hub.url}/api/writes/${prop.id}/approve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(appResp.status, 200);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'export const version = "v3";\nexport const ok = true;\n');

    // Simulate external manual modification
    fs.writeFileSync(targetFile, 'export const version = "v3-manual-hotfix";\nexport const ok = true;\n', 'utf8');

    // Rollback without force -> 409 EXTERNAL_MODIFICATION conflict
    const rbConflict = await fetch(`${hub.url}/api/writes/${prop.id}/rollback`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ force: false }),
    });
    assert.equal(rbConflict.status, 409);
    const conflictJson = (await rbConflict.json()) as any;
    assert.equal(conflictJson.code, 'EXTERNAL_MODIFICATION');

    // Rollback with force: true -> restores v2 snapshot cleanly
    const rbForce = await fetch(`${hub.url}/api/writes/${prop.id}/rollback`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ force: true }),
    });
    assert.equal(rbForce.status, 200);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'export const version = "v2";\nexport const ok = true;\n');
  });
});

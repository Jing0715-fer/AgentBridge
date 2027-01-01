import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { AgentProvider, ProviderTurnContext, ProviderTurnResult } from '../../src/server/providers/types.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

describe('E2E: Worktree dev_pipeline Full Loop (Bug -> Verify FAIL -> Fix -> Verify PASS -> Merge)', () => {
  let hub: IsolatedTestHub;
  let repoDir: string;
  let mockTurnCount = 0;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
    repoDir = path.join(hub.workspaceDir, 'pipeline-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'e2e@agentbridge.local'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'E2E Runner'], { cwd: repoDir, stdio: 'ignore' });

    fs.writeFileSync(path.join(repoDir, 'math.cjs'), 'module.exports.add = (a, b) => a - b;\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'test.cjs'),
      'const { add } = require("./math.cjs"); if (add(2, 3) !== 5) { console.error("Expected 5, got", add(2, 3)); process.exit(1); } console.log("TEST_OK");\n',
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: initial buggy math'], { cwd: repoDir, stdio: 'ignore' });

    // 2-round stateful Mock Provider:
    // Round 1: writes wrong formula (a * b) and prematurely claims [CONSENSUS] -> auto-verify MUST FAIL and reject!
    // Round 2: patches to correct formula (a + b) and claims [CONSENSUS] -> auto-verify PASSES and finalizes!
    const pipelineMockProvider: AgentProvider = {
      id: 'mock-dev-agent',
      displayName: 'Mock Dev Pipeline Agent',
      capabilities: {
        statefulResume: false,
        streaming: false,
        sandboxModes: false,
        efforts: false,
        localFiles: true,
        imageGen: false,
      },
      checkHealth: async () => ({
        providerId: 'mock-dev-agent',
        installed: true,
        online: true,
        version: '1.0.0',
        error: null,
      }),
      listModels: async () => [{ id: 'mock-dev', label: 'Mock Dev', source: 'builtin' }],
      runTurn: async (ctx: ProviderTurnContext): Promise<ProviderTurnResult> => {
        mockTurnCount += 1;
        const targetFile = path.join(ctx.cwd, 'math.cjs');
        const text =
          mockTurnCount === 1
            ? [
                '尝试第一版修复：',
                `[WRITE-FILE path="${targetFile}" mode="overwrite"]`,
                '```javascript',
                'module.exports.add = (a, b) => a * b;',
                '```',
                '[CONSENSUS]',
              ].join('\n')
            : [
                '根据单测报错已修正为加法：',
                `[PATCH-FILE path="${targetFile}" mode="search_replace"]`,
                '```text',
                '<<<<<<< SEARCH',
                'module.exports.add = (a, b) => a * b;',
                '=======',
                'module.exports.add = (a, b) => a + b;',
                '>>>>>>> REPLACE',
                '```',
                '[CONSENSUS]',
              ].join('\n');

        return {
          ok: true,
          providerId: 'mock-dev-agent',
          transport: 'mock-dev',
          text,
          stderr: '',
          exitCode: 0,
          durationMs: 45,
          cwd: ctx.cwd,
          model: 'mock-dev',
          error: null,
        };
      },
    };

    hub.instance.ctx.providers.register(pipelineMockProvider);
    const ag = hub.instance.ctx.store.getAgent('codex')!;
    ag.providerId = 'mock-dev-agent';
    hub.instance.ctx.store.upsertAgent(ag);
  });

  after(async () => {
    await hub.close();
  });

  it('intercepts premature [CONSENSUS] on Round 1 FAIL, passes on Round 2 fix, previews delivery, and merges back to main', async () => {
    // 1. Create dev_pipeline + git_worktree session
    const createResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Fix add() function',
        goal: 'Make node test.cjs pass in isolated worktree',
        workspaceDir: repoDir,
        isolationMode: 'git_worktree',
        debatePreset: 'dev_pipeline',
        executionEngine: 'autonomous',
        participants: ['codex'],
        autoVerifyCmd: 'node test.cjs',
        requireVerifyBeforeConsensus: true,
        maxRounds: 4,
        cooldownSec: 1,
      }),
    });
    assert.equal(createResp.status, 201);
    const sess = (await createResp.json()) as any;
    assert.ok(sess.worktree);
    assert.notEqual(sess.workspaceDir, repoDir);

    // 2. Start autonomous pipeline
    const startResp = await fetch(`${hub.url}/api/sessions/${sess.id}/start`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(startResp.status, 200);

    // 3. Wait for 2 rounds + verification loop to complete
    const deadline = Date.now() + 15_000;
    let finalSess = hub.instance.ctx.store.getSession(sess.id)!;
    while (finalSess.status !== 'completed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      finalSess = hub.instance.ctx.store.getSession(sess.id)!;
    }

    assert.equal(finalSess.status, 'completed', `Expected completed, got ${finalSess.status}`);
    assert.equal(mockTurnCount, 2, 'Round 1 FAIL should force Round 2 fix before closing');

    const verRuns = hub.instance.ctx.store.listVerificationRuns(sess.id, 10);
    assert.equal(verRuns.length, 2);
    assert.equal(verRuns[0]!.ok, false);
    assert.equal(verRuns[1]!.ok, true);

    // Main repo MUST STILL have original buggy code before merge!
    assert.ok(fs.readFileSync(path.join(repoDir, 'math.cjs'), 'utf8').includes('a - b'));

    // 4. Preview green-light delivery
    const prevResp = await fetch(`${hub.url}/api/sessions/${sess.id}/deliver/preview`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(prevResp.status, 200);
    const preview = (await prevResp.json()) as any;
    assert.equal(preview.verified, true);

    // 5. Diff & conflict pre-check, then merge back to main branch
    const diffResp = await fetch(`${hub.url}/api/sessions/${sess.id}/worktree/diff`, { headers: hub.authHeaders });
    const diff = (await diffResp.json()) as any;
    assert.equal(diff.hasConflicts, false);

    const mergeResp = await fetch(`${hub.url}/api/sessions/${sess.id}/worktree/merge`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ strategy: 'squash', cleanup: true, confirmed: true }),
    });
    assert.equal(mergeResp.status, 200);

    // 6. Main repo now has the fixed code and passes `node test.cjs`!
    const mainTestOut = execFileSync(process.execPath, ['test.cjs'], { cwd: repoDir, encoding: 'utf8' });
    assert.ok(mainTestOut.includes('TEST_OK'));
  });
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { getWorkspaceChangeFingerprint } from '../src/server/git/git-context.js';
import { extractMentions, parseOrchestrationDirectives } from '../src/server/orchestrator/orchestrator.js';
import { executeVerificationCommand } from '../src/server/orchestrator/verification-gate.js';
import { createDefaultConfig } from '../src/server/storage/db.js';
import { createIsolatedTestHub, type IsolatedTestHub } from './helpers/test-server.js';

describe('Orchestrator v3, Verification Gate, Arena Isolation & Git Fingerprint', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
  });

  after(async () => {
    await hub.close();
  });

  it('extractMentions excludes email addresses and code blocks', () => {
    const handles = new Set(['gemini', 'codex', 'workbuddy']);
    const text = 'Contact alice@codex.io or ```js\n@workbuddy\n``` then ask @gemini to review.';
    const mentions = extractMentions(text, handles);
    assert.deepEqual(mentions, ['gemini']);
  });

  it('parses dynamic_router nextSpeaker & structured consensus scores', () => {
    const dir = parseOrchestrationDirectives(
      'Review done.\n```route-json\n{"nextSpeaker":"workbuddy","consensusScore":0.92}\n```',
      ['gemini', 'codex', 'workbuddy']
    );
    assert.equal(dir.nextSpeaker, 'workbuddy');
    assert.equal(dir.consensusScore, 0.92);
    assert.equal(dir.votedConsensus, true);
  });

  it('executes single-step cleanly and pauses after exactly 1 sandbox turn', async () => {
    const createResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Single Step Test',
        goal: 'Verify strict single-step behavior',
        participants: ['gemini', 'codex'],
        executionEngine: 'sandbox',
        maxRounds: 6,
      }),
    });
    assert.equal(createResp.status, 201);
    const sess = (await createResp.json()) as any;

    const stepResp = await fetch(`${hub.url}/api/sessions/${sess.id}/step`, {
      method: 'POST',
      headers: hub.authHeaders,
    });
    assert.equal(stepResp.status, 200);

    // Wait briefly for async handler
    await new Promise((r) => setTimeout(r, 250));
    const sessionsList = (await (await fetch(`${hub.url}/api/sessions`, { headers: hub.authHeaders })).json()) as any;
    const latest = sessionsList.sessions.find((s: any) => s.id === sess.id);
    assert.equal(latest.currentRound, 1);
    assert.equal(latest.status, 'paused');
  });

  it('isolates providerThreads on Arena & Fork and populates non-empty ADR participants', async () => {
    const createResp = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Thread Isolation Source',
        goal: 'Compare approaches',
        participants: ['gemini', 'codex'],
        workspaceDir: hub.workspaceDir,
      }),
    });
    const src = (await createResp.json()) as any;

    // Propose ADR on 0-message session -> must still list @gemini、@codex (fixes empty array bug!)
    const adrResp = await fetch(`${hub.url}/api/sessions/${src.id}/propose-adr`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(adrResp.status, 201);
    const adr = (await adrResp.json()) as any;
    const adrDiskText = fs.readFileSync(adr.targetPath, 'utf8');
    assert.ok(adrDiskText.includes('@gemini'));
    assert.ok(adrDiskText.includes('@codex'));

    // Create A/B Arena -> both branches have clean empty providerThreads
    const arenaResp = await fetch(`${hub.url}/api/sessions/${src.id}/arena`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ labelA: 'A', presetA: 'red_blue', labelB: 'B', presetB: 'balanced' }),
    });
    assert.equal(arenaResp.status, 201);
    const arenaData = (await arenaResp.json()) as any;
    assert.deepEqual(arenaData.branchA.providerThreads, {});
    assert.deepEqual(arenaData.branchB.providerThreads, {});
    assert.notEqual(arenaData.branchA.id, arenaData.branchB.id);
  });

  it('Verification Gate detects PowerShell cmdlet errors (no false PASS)', async () => {
    const cfg = createDefaultConfig(hub.workspaceDir);
    cfg.writePolicy.mode = 'auto_allow_workspace';

    const failCmd =
      process.platform === 'win32'
        ? 'Get-Item __definitely_nonexistent_file_xyz__'
        : 'ls __definitely_nonexistent_file_xyz__';

    const failRes = await executeVerificationCommand({
      sessionId: 'sess_test',
      command: failCmd,
      cwd: hub.workspaceDir,
      config: cfg,
      confirmed: true,
    });
    assert.equal(failRes.ok, false);
    assert.notEqual(failRes.exitCode, 0);

    const passRes = await executeVerificationCommand({
      sessionId: 'sess_test',
      command: 'node -e "console.log(42)"',
      cwd: hub.workspaceDir,
      config: cfg,
      confirmed: true,
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.stdout.trim(), '42');
  });

  it('getWorkspaceChangeFingerprint changes on same-line-count edits', async () => {
    const repo = path.join(hub.workspaceDir, 'git-fp-repo');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    const f = path.join(repo, 'index.js');
    fs.writeFileSync(f, 'const x = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    fs.writeFileSync(f, 'const x = 2;\n', 'utf8');
    const fp1 = await getWorkspaceChangeFingerprint(repo);

    // Same 1-line deletion + 1-line addition, different content -> MUST produce different hash!
    fs.writeFileSync(f, 'const x = 3;\n', 'utf8');
    const fp2 = await getWorkspaceChangeFingerprint(repo);

    assert.ok(fp1 && fp2);
    assert.notEqual(fp1, fp2);
  });
});

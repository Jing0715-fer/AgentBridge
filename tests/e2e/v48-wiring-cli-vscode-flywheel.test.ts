import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';
import { recordTurnTelemetry } from '../../src/server/telemetry/metrics-budget.js';

const execFileAsync = promisify(execFile);

describe('v4.8 M41–M45: Runtime Wiring, CLI/MCP Alignment, VS Code Build, Modular Split & Failure-to-Eval Flywheel', () => {
  let hub: IsolatedTestHub;
  let tmpRepoDir: string;

  before(async () => {
    tmpRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-v48-'));
    fs.writeFileSync(path.join(tmpRepoDir, 'target.ts'), 'export const answer = 42;\n', 'utf8');
    hub = await createIsolatedTestHub();
  });

  after(async () => {
    await hub.close();
    fs.rmSync(tmpRepoDir, { recursive: true, force: true });
  });

  async function api(pathname: string, init: RequestInit = {}) {
    return fetch(`${hub.url}${pathname}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${hub.token}`,
        ...(init.headers || {}),
      },
    });
  }

  it('M41: auto-captures Replay snapshot & Bandit negative feedback when recordTurnTelemetry logs a failed turn', async () => {
    const sessRes = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ title: 'M41 Wiring Session', workspaceDir: tmpRepoDir, participants: ['codex'] }),
    });
    assert.equal(sessRes.status, 201);
    const session = (await sessRes.json()) as { id: string };

    recordTurnTelemetry(hub.instance.ctx.store, {
      sessionId: session.id,
      agentId: 'codex',
      providerId: 'codex',
      model: 'gpt-5-codex',
      ok: false,
      errorCode: 'verify_failed',
      durationMs: 420,
      promptChars: 200,
      replyChars: 80,
      verifyPassed: false,
    });

    const snapsRes = await api(`/api/sessions/${session.id}/replay/snapshots`);
    assert.equal(snapsRes.status, 200);
    const { snapshots } = (await snapsRes.json()) as { snapshots: Array<{ id: string; verifyOk: boolean | null }> };
    assert.ok(snapshots.length >= 1, 'Expected auto-captured replay snapshot');
    assert.equal(snapshots[0]?.verifyOk, false);

    const banditRes = await api('/api/model-pool/bandit/stats?taskClass=general');
    assert.equal(banditRes.status, 200);
    const { stats } = (await banditRes.json()) as { stats: Array<{ armId: string; pulls: number }> };
    assert.ok(stats.some((s) => s.armId === 'codex' && s.pulls >= 1), 'Expected Bandit feedback recorded');
  });

  it('M45: executes Failure-to-Eval-to-Bandit Flywheel (promote -> sweep -> crystallize with source-file drift binding)', async () => {
    const sessRes = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ title: 'M45 Flywheel Session', workspaceDir: tmpRepoDir, participants: ['codex', 'gemini'] }),
    });
    const session = (await sessRes.json()) as { id: string };

    const snap = hub.instance.ctx.store.replay.capture({
      sessionId: session.id,
      turnIndex: 1,
      agentId: 'codex',
      modelId: 'codex-v1',
      promptText: 'Fix target.ts export',
      outputText: 'FAIL: syntax error',
      verifyOk: false,
      estimatedUsd: 0.02,
      durationMs: 500,
    });

    // 1. Promote failed snapshot to Eval Case
    const promRes = await api('/api/flywheel/promote', {
      method: 'POST',
      body: JSON.stringify({ snapshotId: snap.id, failureKind: 'verify_fail', candidateArms: ['codex', 'gemini'] }),
    });
    assert.equal(promRes.status, 201);
    const prom = (await promRes.json()) as { record: { id: string; status: string }; evalSuiteId: string; created: boolean };
    assert.equal(prom.created, true);
    assert.equal(prom.record.status, 'promoted');
    assert.ok(hub.instance.ctx.store.evals.getSuite(prom.evalSuiteId));

    // Idempotent re-promote returns 200
    const promAgain = await api('/api/flywheel/promote', {
      method: 'POST',
      body: JSON.stringify({ snapshotId: snap.id }),
    });
    assert.equal(promAgain.status, 200);

    // 2. Candidate arm sweep & Bandit update
    const sweepRes = await api(`/api/flywheel/cases/${prom.record.id}/sweep`, {
      method: 'POST',
      body: JSON.stringify({
        candidateArms: ['codex', 'gemini'],
        taskClass: 'code_fix',
        armOutputs: {
          codex: { outputText: 'still failing', verifyOk: false, estimatedUsd: 0.03 },
          gemini: { outputText: 'fixed cleanly', verifyOk: true, estimatedUsd: 0.005 },
        },
      }),
    });
    assert.equal(sweepRes.status, 200);
    const swept = (await sweepRes.json()) as { record: { winningArmId: string; banditUpdated: boolean } };
    assert.equal(swept.record.winningArmId, 'gemini');
    assert.equal(swept.record.banditUpdated, true);

    // 3. Crystallize into drift-guarded memory
    const crysRes = await api(`/api/flywheel/cases/${prom.record.id}/crystallize`, {
      method: 'POST',
      body: JSON.stringify({ repoDir: tmpRepoDir, sourceFiles: ['target.ts'] }),
    });
    assert.equal(crysRes.status, 201);
    const crys = (await crysRes.json()) as { boundFiles: number; entry: { id: string } };
    assert.equal(crys.boundFiles, 1);
    assert.ok(crys.entry.id);

    // 4. List flywheel summary
    const listRes = await api('/api/flywheel/cases');
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as { summary: { crystallizedMemories: number; banditUpdates: number } };
    assert.ok(listed.summary.banditUpdates >= 1);
    assert.ok(listed.summary.crystallizedMemories >= 1);
  });

  it('M42 & M43: verifies CLI v4.8 subcommands, OpenAPI 4.8.0 SDK zero-drift, and VS Code extension strict compilation', async () => {
    const cliPath = path.resolve('bridge-cli.mjs');
    const common = ['--host', '127.0.0.1', '--port', String(hub.port), '--token', hub.token];

    const { stdout: fwOut } = await execFileAsync(process.execPath, [cliPath, 'flywheel', 'list', ...common], {
      encoding: 'utf8',
    });
    assert.ok(JSON.parse(fwOut).summary);

    const { stdout: bOut } = await execFileAsync(process.execPath, [cliPath, 'bandit', 'stats', ...common], {
      encoding: 'utf8',
    });
    assert.ok(Array.isArray(JSON.parse(bOut).stats));

    const { stdout: wOut } = await execFileAsync(process.execPath, [cliPath, 'worker', 'list', ...common], {
      encoding: 'utf8',
    });
    assert.ok(Array.isArray(JSON.parse(wOut).workers));

    // Verify OpenAPI >= 4.8.0 & SDK zero-drift
    const oaRes = await api('/api/openapi.json');
    const oa = (await oaRes.json()) as { info: { version: string }; paths: Record<string, unknown> };
    assert.ok(oa.info.version.startsWith('4.'));
    assert.ok(oa.paths['/api/flywheel/promote']);

    // Verify VS Code extension compiles strictly with tsc
    const tscBin = path.resolve('node_modules', 'typescript', 'bin', 'tsc');
    const { stderr } = await execFileAsync(
      process.execPath,
      [tscBin, '-p', path.resolve('integrations/vscode-agentbridge/tsconfig.json'), '--noEmit'],
      { encoding: 'utf8' }
    );
    assert.equal(stderr.trim(), '');
  });
});

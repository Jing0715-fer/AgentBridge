import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

describe('E2E v4.5 M27: Desktop Unified Approvals Center & Real-Time Badge Lifecycle', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
    // Register a deterministic mock provider so Workflow stages finish immediately offline
    hub.instance.ctx.providers.register({
      id: 'codex',
      displayName: 'Mock Codex',
      capabilities: { statefulResume: false, streaming: false, localWorkspace: true },
      async probe() {
        return { providerId: 'codex', installed: true, authenticated: true, available: true, detail: 'mock' };
      },
      async runTurn() {
        return {
          ok: true,
          text: 'Stage completed cleanly in offline test.',
          durationMs: 12,
          providerThreadId: null,
          exitCode: 0,
        };
      },
    });
  });

  after(async () => {
    await hub.close();
  });

  it('aggregates Write, Plan Gate, and Workflow Gate approvals and drains counts to 0 after desktop actions', async () => {
    // 1. Seed a workspace Workflow with a human_gate stage
    const wfDir = path.join(hub.workspaceDir, '.agentbridge', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(
      path.join(wfDir, 'release-gate.json'),
      JSON.stringify({
        id: 'release-gate',
        name: 'Desktop Release Gate Workflow',
        description: 'Tests desktop unified approval center',
        stages: [
          { id: 'draft', name: '草拟发布说明', agentId: 'codex', promptTemplate: 'Prepare release notes for {{input}}', gate: 'manual_confirm' },
          { id: 'finish', name: '收尾归档', agentId: 'codex', promptTemplate: 'Finalize release based on {{prevOutput}}', gate: 'none' },
        ],
      }),
      'utf8'
    );

    // 2. Create a session paused at Plan Approval Gate
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Desktop Plan Gate Session',
        goal: 'Verify unified desktop approvals',
        workspaceDir: hub.workspaceDir,
        participants: ['codex'],
        requirePlanApproval: true,
      }),
    });
    assert.equal(sessRes.status, 201);
    const sess = (await sessRes.json()) as { id: string };
    const storedSess = hub.instance.ctx.store.getSession(sess.id)!;
    storedSess.status = 'awaiting_approval';
    storedSess.pendingPlan = {
      summary: 'Execute desktop approvals verification plan',
      tasks: [{ id: 't1', title: 'Update component', ownerAgent: 'codex', dependsOn: [], files: ['a.ts'], description: '' }],
      proposedBy: 'codex',
      proposedAt: new Date().toISOString(),
      sourceMessageId: null,
    };
    hub.instance.ctx.store.upsertSession(storedSess);

    // 3. Create a pending Write Proposal
    const targetFile = path.join(hub.workspaceDir, 'desktop-approval-check.txt');
    const writeRes = await fetch(`${hub.url}/api/writes/propose`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        targetPath: targetFile,
        content: 'Desktop unified approval verified\n',
        mode: 'overwrite',
        reason: 'Desktop approval test',
        requestedBy: 'codex',
        sessionId: sess.id,
      }),
    });
    assert.equal(writeRes.status, 201);
    const writeProp = (await writeRes.json()) as { id: string; status: string };
    assert.equal(writeProp.status, 'pending');

    // 4. Start the Workflow synchronously until it pauses at human_gate
    const wfStart = await fetch(`${hub.url}/api/workflows/release-gate/run`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ input: 'v4.5.0 release', repoDir: hub.workspaceDir, sync: true }),
    });
    assert.equal(wfStart.status, 201);
    const wfDetail = (await wfStart.json()) as { run: { id: string; status: string } };
    assert.equal(wfDetail.run.status, 'awaiting_gate');

    // 5. Verify unified /api/approvals/pending reports all 3 pending gates
    const pending1 = (await (await fetch(`${hub.url}/api/approvals/pending`, { headers: hub.authHeaders })).json()) as {
      counts: { writes: number; planGates: number; workflowGates: number; deliveries: number; total: number };
    };
    assert.equal(pending1.counts.writes, 1);
    assert.equal(pending1.counts.planGates, 1);
    assert.equal(pending1.counts.workflowGates, 1);
    assert.equal(pending1.counts.total, 3);

    // 6. Execute Desktop Approvals Center actions across all 3 tabs
    const appWrite = await fetch(`${hub.url}/api/writes/${writeProp.id}/approve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: '{}',
    });
    assert.equal(appWrite.status, 200);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'Desktop unified approval verified\n');

    const appPlan = await fetch(`${hub.url}/api/sessions/${sess.id}/plan/approve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ note: 'Desktop Approvals Center LGTM' }),
    });
    assert.equal(appPlan.status, 200);

    const appWf = await fetch(`${hub.url}/api/workflows/runs/${wfDetail.run.id}/approve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ note: 'Desktop Workflow Gate Approved', sync: true }),
    });
    assert.equal(appWf.status, 200);
    const wfAfter = (await appWf.json()) as { run: { status: string } };
    assert.equal(wfAfter.run.status, 'completed');

    // 7. Verify unified approval badge count cleanly drains to 0
    const pending2 = (await (await fetch(`${hub.url}/api/approvals/pending`, { headers: hub.authHeaders })).json()) as {
      counts: { writes: number; planGates: number; workflowGates: number; deliveries: number; total: number };
    };
    assert.equal(pending2.counts.writes, 0);
    assert.equal(pending2.counts.planGates, 0);
    assert.equal(pending2.counts.workflowGates, 0);
    assert.equal(pending2.counts.total, 0);
  });
});

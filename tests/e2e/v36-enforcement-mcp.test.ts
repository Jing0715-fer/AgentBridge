import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { recordTurnTelemetry } from '../../src/server/telemetry/metrics-budget.js';
import { createIsolatedTestHub } from '../helpers/test-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SHIM = path.resolve(__dirname, '..', '..', 'mcp-server.mjs');

describe('E2E: v3.6 Pareto Auto-Router, Session Checkpoint Resume, USD Cost Ledger & Control-Plane MCP Tools', () => {
  it('verifies v3.6 checkpoint state machine, Pareto provider recommendation, USD cost ledger, and MCP control-plane tools', async () => {
    const hub = await createIsolatedTestHub();
    try {
      // 1. Create session
      const sessRes = await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'v3.6 Checkpoint & MCP E2E',
          goal: 'Verify checkpoints, pareto auto-router, USD cost ledger, and MCP tools',
          workspaceDir: hub.workspaceDir,
          silentContract: true,
          participants: ['gemini', 'codex'],
          debatePreset: 'dev_pipeline',
          autoVerifyCmd: 'npm test',
        }),
      });
      assert.equal(sessRes.status, 201);
      const sess = (await sessRes.json()) as { id: string };

      // 2. Pillar 1 & 3: Record multi-provider telemetry and verify Pareto Auto-Router + USD cost ledger
      recordTurnTelemetry(hub.instance.ctx.store, {
        sessionId: sess.id,
        agentId: 'gemini',
        providerId: 'gemini',
        debatePreset: 'dev_pipeline',
        ok: true,
        durationMs: 1100,
        promptChars: 2000,
        replyChars: 600,
        verifyPassed: true,
      });
      recordTurnTelemetry(hub.instance.ctx.store, {
        sessionId: sess.id,
        agentId: 'codex',
        providerId: 'codex',
        debatePreset: 'dev_pipeline',
        ok: true,
        durationMs: 3200,
        promptChars: 6000,
        replyChars: 2000,
        verifyPassed: false,
      });

      const recRes = await fetch(`${hub.url}/api/orchestrator/recommend-provider?candidates=gemini,codex`);
      assert.equal(recRes.status, 200);
      const rec = (await recRes.json()) as { recommendedProviderId: string; reason: string };
      assert.equal(rec.recommendedProviderId, 'gemini');
      assert.match(rec.reason, /Pareto/);

      const paretoRes = await fetch(`${hub.url}/api/benchmarks/providers`);
      assert.equal(paretoRes.status, 200);
      const pareto = (await paretoRes.json()) as { summary: { totalEstimatedUsd: number } };
      assert.ok(pareto.summary.totalEstimatedUsd > 0);

      // 3. Pillar 2: Session Checkpoint create, list, and deterministic resume
      const cpRes = await fetch(`${hub.url}/api/sessions/${sess.id}/checkpoint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Before refactor step 2' }),
      });
      assert.equal(cpRes.status, 201);
      const cp = (await cpRes.json()) as { id: string; label: string; sessionId: string };
      assert.equal(cp.sessionId, sess.id);

      const listRes = await fetch(`${hub.url}/api/sessions/${sess.id}/checkpoints`);
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as { checkpoints: Array<{ id: string }> };
      assert.ok(listBody.checkpoints.some((c) => c.id === cp.id));

      const resumeRes = await fetch(`${hub.url}/api/sessions/${sess.id}/resume-checkpoint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checkpointId: cp.id }),
      });
      assert.equal(resumeRes.status, 200);
      const resumed = (await resumeRes.json()) as { ok: boolean; session: { status: string } };
      assert.equal(resumed.ok, true);
      assert.equal(resumed.session.status, 'idle');

      // 4. Pillar 5: Control-Plane MCP Tools round-trip under --profile full
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          MCP_SHIM,
          '--agent',
          'codex',
          '--host',
          '127.0.0.1',
          '--port',
          String(hub.port),
          '--profile',
          'full',
          '--token',
          hub.token,
        ],
      });
      const client = new Client({ name: 'v36-e2e-mcp', version: '1.0.0' }, { capabilities: {} });
      await client.connect(transport);
      try {
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name);
        assert.ok(names.includes('bridge_session_replay'));
        assert.ok(names.includes('bridge_provider_pareto'));
        assert.ok(names.includes('bridge_blast_radius_check'));
        assert.ok(names.includes('bridge_pitfalls_sync_all'));

        const paretoTool = await client.callTool({ name: 'bridge_provider_pareto', arguments: {} });
        assert.notEqual(paretoTool.isError, true);

        const replayTool = await client.callTool({
          name: 'bridge_session_replay',
          arguments: { sessionId: sess.id },
        });
        assert.notEqual(replayTool.isError, true);
      } finally {
        await client.close();
      }
    } finally {
      await hub.close();
    }
  });
});

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SHIM = path.resolve(__dirname, '..', '..', 'mcp-server.mjs');

describe('E2E v4.5 M29: Controlled Sub-Sessions, Fan-Out Guardrails, DLP Harvest & MCP', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
  });

  after(async () => {
    await hub.close();
  });

  it('enforces maxDepth=1, maxChildren=5, <=40% budget quota, allowAutoSpawn policy, DLP auto-harvest & MCP spawn', async () => {
    // 1. Create root parent session with explicit budget
    const parentRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Root Swarm Coordinator',
        goal: 'Decompose fullstack task safely',
        workspaceDir: hub.workspaceDir,
        participants: ['gemini', 'codex'],
        budgetPolicy: {
          maxTotalDurationSec: 600,
          maxEstimatedTokens: 100_000,
          maxEstimatedUsd: 4.0,
          maxConsecutiveFailures: 3,
        },
      }),
    });
    assert.equal(parentRes.status, 201);
    const parent = (await parentRes.json()) as { id: string; depth: number };
    assert.equal(parent.depth ?? 0, 0);

    // 2. Spawn 1 child requesting oversized budget & maxRounds -> must be clamped to <=40% and <=4 rounds
    const spawn1Res = await fetch(`${hub.url}/api/sessions/${parent.id}/spawn-subsession`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Subtask A · API Schema',
        goal: 'Design REST schema',
        maxRounds: 10,
        budgetPolicy: { maxEstimatedUsd: 99, maxEstimatedTokens: 500_000, maxTotalDurationSec: 3600 },
      }),
    });
    assert.equal(spawn1Res.status, 201);
    const spawn1 = (await spawn1Res.json()) as any;
    assert.equal(spawn1.child.parentSessionId, parent.id);
    assert.equal(spawn1.child.depth, 1);
    assert.ok(spawn1.child.maxRounds <= 4, `maxRounds=${spawn1.child.maxRounds} must be <= 4`);
    assert.ok(spawn1.child.budgetPolicy.maxEstimatedUsd <= 1.6, `child USD ${spawn1.child.budgetPolicy.maxEstimatedUsd} must be <= 40% of 4.0`);
    assert.ok(spawn1.child.budgetPolicy.maxEstimatedTokens <= 40_000);
    assert.ok(spawn1.child.budgetPolicy.maxTotalDurationSec <= 240);

    // 3. Hard Anti-Recursion Guard: spawning grandchild from depth=1 child MUST return 400
    const grandchildRes = await fetch(`${hub.url}/api/sessions/${spawn1.child.id}/spawn-subsession`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'Illegal Grandchild' }),
    });
    assert.equal(grandchildRes.status, 400);
    const gcErr = (await grandchildRes.json()) as { error: string };
    assert.ok(gcErr.error.includes('maxDepth'));

    // 4. Fan-out 2 children (total=3), then reject overflowing fan-out of 3 more (3+3=6 > 5) atomically
    const fanOk = await fetch(`${hub.url}/api/sessions/${parent.id}/fan-out`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        specs: [
          { title: 'Subtask B · Frontend UI', goal: 'Build UI view' },
          { title: 'Subtask C · E2E Tests', goal: 'Add regression tests' },
        ],
      }),
    });
    assert.equal(fanOk.status, 201);
    assert.equal(((await fanOk.json()) as any).count, 2);

    const fanOver = await fetch(`${hub.url}/api/sessions/${parent.id}/fan-out`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        specs: [{ title: 'Over 1' }, { title: 'Over 2' }, { title: 'Over 3' }],
      }),
    });
    assert.equal(fanOver.status, 400);

    const childrenList = (await (await fetch(`${hub.url}/api/sessions/${parent.id}/children`, { headers: hub.authHeaders })).json()) as {
      count: number;
    };
    assert.equal(childrenList.count, 3, 'Atomic overflow check must not spawn partial children');

    // 5. Enforce allowAutoSpawnSubsessions=false for tool-triggered spawns
    const lockedParentRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'Locked Parent',
        workspaceDir: hub.workspaceDir,
        participants: ['codex'],
        allowAutoSpawnSubsessions: false,
      }),
    });
    const lockedParent = (await lockedParentRes.json()) as { id: string };
    const blockedToolSpawn = await fetch(`${hub.url}/api/sessions/${lockedParent.id}/spawn-subsession`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ title: 'Auto Tool Subtask', triggeredByTool: true }),
    });
    assert.equal(blockedToolSpawn.status, 400);

    // 6. Child completion/harvest auto-injects DLP-redacted summary back into Parent blackboard & messages
    const syntheticSecret = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890';
    hub.instance.ctx.store.insertMessage({
      id: 'msg_sub_secret',
      channelId: 'general-hub',
      sessionId: spawn1.child.id,
      senderId: 'codex',
      content: `共识结论：完成 Schema 设计，禁止泄露测试密钥 ${syntheticSecret}`,
      mentions: [],
      replyTo: null,
      threadId: spawn1.child.id,
      hopCount: 0,
      roundNumber: 1,
      sourceTransport: 'mock',
      payload: null,
      createdAt: new Date().toISOString(),
      deliveries: [],
    });

    const harvestRes = await fetch(`${hub.url}/api/sessions/${spawn1.child.id}/harvest`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: '{}',
    });
    assert.equal(harvestRes.status, 200);
    const harvestData = (await harvestRes.json()) as any;
    assert.equal(harvestData.harvested.parentId, parent.id);
    assert.equal(harvestData.harvested.dlpRedacted, true);
    assert.ok(!harvestData.harvested.redactedSummary.includes(syntheticSecret), 'Raw secret must be DLP-redacted before entering parent blackboard');

    const parentPins = hub.instance.ctx.store.listBlackboardPins(parent.id);
    assert.ok(parentPins.some((p) => p.by === 'subsession-harvest' && p.text.includes(spawn1.child.id)));
    assert.ok(parentPins.every((p) => !p.text.includes(syntheticSecret)));

    const parentMsgs = hub.instance.ctx.store.listMessages({ sessionId: parent.id, limit: 20 });
    assert.ok(parentMsgs.some((m) => m.content.includes('子会话结论回注') && !m.content.includes(syntheticSecret)));

    // 7. MCP `bridge_spawn_subsession` under --profile collab_only
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MCP_SHIM, '--agent', 'codex', '--host', '127.0.0.1', '--port', String(hub.port), '--profile', 'collab_only', '--token', hub.token],
    });
    const client = new Client({ name: 'v45-swarm-test', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === 'bridge_spawn_subsession'));
      const mcpSpawn = await client.callTool({
        name: 'bridge_spawn_subsession',
        arguments: { parentSessionId: parent.id, title: 'Subtask D · via MCP', goal: 'Verify MCP spawn' },
      });
      assert.notEqual(mcpSpawn.isError, true);
      const parsed = JSON.parse((mcpSpawn.content as Array<{ text: string }>)[0]!.text);
      assert.equal(parsed.child.parentSessionId, parent.id);
      assert.equal(parsed.child.depth, 1);
    } finally {
      await client.close();
    }
  });
});

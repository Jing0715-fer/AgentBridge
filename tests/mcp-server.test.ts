import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createIsolatedTestHub, type IsolatedTestHub } from './helpers/test-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SHIM = path.resolve(__dirname, '..', 'mcp-server.mjs');

async function connectMcpClient(hub: IsolatedTestHub, profile: 'read_only' | 'collab_only' | 'full') {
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
      profile,
      '--token',
      hub.token,
    ],
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
    },
  };
}

describe('Official MCP SDK v2 Server & --profile Security Enforcement', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'approval_required' });
  });

  after(async () => {
    await hub.close();
  });

  it('enforces --profile read_only (only 17 read tools, blocks writes/sends/merges)', async () => {
    const conn = await connectMcpClient(hub, 'read_only');
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name);
      assert.equal(names.length, 17);
      assert.ok(names.includes('bridge_get_status'));
      assert.ok(names.includes('bridge_get_session_budget'));
      assert.ok(names.includes('bridge_get_worktree_diff'));
      assert.ok(names.includes('bridge_get_repo_map'));
      assert.ok(names.includes('bridge_search_memory'));
      assert.ok(names.includes('bridge_list_session_tasks'));
      assert.ok(names.includes('bridge_list_control_plane_workspaces'));
      assert.ok(names.includes('bridge_list_model_pool'));
      assert.ok(names.includes('bridge_resolve_model_route'));
      assert.ok(names.includes('bridge_list_skills'));
      assert.ok(names.includes('bridge_match_skills'));
      assert.ok(names.includes('bridge_list_schedules'));
      assert.ok(names.includes('bridge_list_eval_suites'));
      assert.ok(!names.includes('bridge_send_message'));
      assert.ok(!names.includes('bridge_steer_session'));
      assert.ok(!names.includes('bridge_update_task_status'));
      assert.ok(!names.includes('bridge_propose_file_write'));
      assert.ok(!names.includes('bridge_provision_worktree'));
      assert.ok(!names.includes('bridge_run_workflow'));
      assert.ok(!names.includes('bridge_run_eval_suite'));
      assert.ok(!names.includes('run_codex_task'));

      const blocked = await conn.client.callTool({
        name: 'bridge_send_message',
        arguments: { content: 'should be blocked' },
      });
      assert.equal(blocked.isError, true);

      // Verify new read-only tool works live
      const mapRes = await conn.client.callTool({
        name: 'bridge_get_repo_map',
        arguments: { maxChars: 1200 },
      });
      assert.notEqual(mapRes.isError, true);
    } finally {
      await conn.close();
    }
  });

  it('enforces --profile collab_only (blocks local writes and runners)', async () => {
    const conn = await connectMcpClient(hub, 'collab_only');
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name);
      assert.ok(names.includes('bridge_send_message'));
      assert.ok(names.includes('bridge_pin_blackboard'));
      assert.ok(!names.includes('bridge_propose_file_write'));
      assert.ok(!names.includes('bridge_propose_patch'));
      assert.ok(!names.includes('run_codex_task'));
      assert.ok(!names.includes('run_workbuddy_task'));
    } finally {
      await conn.close();
    }
  });

  it('supports --profile full tools, resources, prompts, and live Hub round-trip', async () => {
    const conn = await connectMcpClient(hub, 'full');
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name);
      assert.ok(names.includes('bridge_propose_patch'));
      assert.ok(names.includes('bridge_create_session'));
      assert.ok(names.includes('bridge_abort_turn'));
      assert.ok(names.includes('bridge_provision_worktree'));
      assert.ok(names.includes('bridge_preview_delivery'));
      assert.ok(names.includes('bridge_update_task_status'));
      assert.ok(names.includes('bridge_distill_memory'));
      assert.ok(names.includes('bridge_steer_session'));
      assert.ok(names.includes('bridge_distill_skill_preview'));
      assert.ok(names.includes('bridge_run_workflow'));
      assert.ok(names.includes('bridge_run_eval_suite'));
      // Hard security boundary: MCP must NEVER expose irreversible merge/push/commit/pr-draft/approve/security-admin tools
      for (const forbidden of [
        'bridge_merge_worktree',
        'bridge_worktree_merge',
        'bridge_git_push',
        'bridge_deliver_commit',
        'bridge_deliver_pr_draft',
        'bridge_approve_plan',
        'bridge_create_api_key',
        'bridge_revoke_api_key',
        'bridge_modify_dlp',
      ]) {
        assert.ok(!names.includes(forbidden), `Forbidden tool ${forbidden} must never be exposed via MCP`);
      }

      // Create session via MCP tool
      const created = await conn.client.callTool({
        name: 'bridge_create_session',
        arguments: { title: 'MCP Created Session', goal: 'Test MCP v2', participants: ['gemini', 'codex'] },
      });
      assert.notEqual(created.isError, true);
      const sessJson = JSON.parse((created.content as Array<{ text: string }>)[0]!.text);
      assert.equal(sessJson.title, 'MCP Created Session');

      // Read MCP Resources (including v4.1 & v4.3 resources)
      const resList = await conn.client.listResources();
      assert.ok(resList.resources.some((r) => r.uri === 'agentbridge://workspace/ledger'));
      assert.ok(resList.resources.some((r) => r.uri === 'agentbridge://control-plane/workspaces'));
      assert.ok(resList.resources.some((r) => r.uri === 'agentbridge://deliveries/recent'));
      assert.ok(resList.resources.some((r) => r.uri === 'agentbridge://model-pool'));
      assert.ok(resList.resources.some((r) => r.uri === 'agentbridge://skills'));
      assert.ok(resList.resources.some((r) => r.uri === 'agentbridge://schedules'));
      const metricsRes = await conn.client.readResource({ uri: 'agentbridge://metrics/collaboration' });
      assert.ok(metricsRes.contents[0]?.text?.includes('summary'));
      const wsRes = await conn.client.readResource({ uri: 'agentbridge://control-plane/workspaces' });
      assert.ok(wsRes.contents[0]?.text?.includes('workspaces'));

      // List & Get MCP Prompt
      const prompts = await conn.client.listPrompts();
      assert.ok(prompts.prompts.some((p) => p.name === 'preset_red_blue'));
      const pRes = await conn.client.getPrompt({ name: 'preset_red_blue', arguments: { topic: 'Security Audit' } });
      assert.ok(pRes.messages.length > 0);
    } finally {
      await conn.close();
    }
  });
});

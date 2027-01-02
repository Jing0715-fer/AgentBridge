import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SHIM = path.resolve(__dirname, '..', '..', 'mcp-server.mjs');

async function connectMcp(hub: IsolatedTestHub, profile: 'read_only' | 'collab_only' | 'full') {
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
  const client = new Client({ name: 'v43-e2e-mcp', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

describe('E2E v4.3: MCP v4.2 Tool/Resource Parity & Self-Improving Skill Distillation', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });
  });

  after(async () => {
    await hub.close();
  });

  it('exposes and executes v4.2/v4.3 MCP tools & resources and distills reusable SKILL.md with hot reload', async () => {
    // Seed a session with consensus pin + pitfall (including a fake secret to verify DLP scrub during distillation)
    const sessRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        title: 'SQLite WAL Tuning',
        goal: 'Keep WAL checkpoints fast and verify migrations',
        workspaceDir: hub.workspaceDir,
        participants: ['gemini', 'codex'],
      }),
    });
    assert.equal(sessRes.status, 201);
    const sess = (await sessRes.json()) as { id: string };

    await fetch(`${hub.url}/api/sessions/${sess.id}/blackboard`, {
      method: 'PATCH',
      headers: hub.authHeaders,
      body: JSON.stringify({
        action: 'add',
        kind: 'consensus',
        text: 'Always run PRAGMA wal_checkpoint(TRUNCATE) before hot backup (never log AKIAIOSFODNN7EXAMPLE)',
        by: 'codex',
      }),
    });

    hub.instance.ctx.store.addVerificationRun({
      id: 'ver_seed_1',
      sessionId: sess.id,
      command: 'npm run typecheck',
      cwd: hub.workspaceDir,
      ok: true,
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      durationMs: 420,
      timedOut: false,
      at: new Date().toISOString(),
    });

    // 1. Live MCP round-trip over stdio
    const conn = await connectMcp(hub, 'full');
    try {
      const poolRes = await conn.client.callTool({ name: 'bridge_list_model_pool', arguments: {} });
      assert.notEqual(poolRes.isError, true);

      const skillsRes = await conn.client.callTool({
        name: 'bridge_list_skills',
        arguments: { repoDir: hub.workspaceDir },
      });
      assert.notEqual(skillsRes.isError, true);

      const schedRes = await conn.client.callTool({ name: 'bridge_list_schedules', arguments: {} });
      assert.notEqual(schedRes.isError, true);

      const evalRes = await conn.client.callTool({ name: 'bridge_list_eval_suites', arguments: {} });
      assert.notEqual(evalRes.isError, true);

      // Steer session via MCP
      const steerRes = await conn.client.callTool({
        name: 'bridge_steer_session',
        arguments: {
          sessionId: sess.id,
          mode: 'queue_next',
          instruction: 'MCP steered instruction',
        },
      });
      assert.notEqual(steerRes.isError, true);

      // Preview distilled skill via MCP
      const previewTool = await conn.client.callTool({
        name: 'bridge_distill_skill_preview',
        arguments: { sessionId: sess.id, repoDir: hub.workspaceDir, skillId: 'sqlite-wal-ops' },
      });
      assert.notEqual(previewTool.isError, true);
      const previewObj = JSON.parse((previewTool.content as Array<{ text: string }>)[0]!.text) as {
        skillId: string;
        markdown: string;
      };
      assert.equal(previewObj.skillId, 'sqlite-wal-ops');
      assert.ok(previewObj.markdown.includes('wal_checkpoint(TRUNCATE)'));
      assert.ok(previewObj.markdown.includes('npm run typecheck'));
      assert.ok(!previewObj.markdown.includes('AKIAIOSFODNN7EXAMPLE'), 'Distilled skill must scrub secrets via DLP');
      assert.ok(previewObj.markdown.includes('[REDACTED:AWS_ACCESS_KEY]'));

      // Read v4.3 MCP resources
      const rPool = await conn.client.readResource({ uri: 'agentbridge://model-pool' });
      assert.ok(rPool.contents[0]?.text?.includes('endpoints'));
      const rSkills = await conn.client.readResource({ uri: 'agentbridge://skills' });
      assert.ok(rSkills.contents[0]?.text?.includes('skills'));
      const rSched = await conn.client.readResource({ uri: 'agentbridge://schedules' });
      assert.ok(rSched.contents[0]?.text?.includes('schedules'));
    } finally {
      await conn.close();
    }

    // 2. HTTP Skill Distill Preview + Propose -> WriteService -> Hot Reload into GET /api/skills
    const prevHttp = await fetch(`${hub.url}/api/skills/distill/preview`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ sessionId: sess.id, repoDir: hub.workspaceDir, skillId: 'sqlite-wal-ops' }),
    });
    assert.equal(prevHttp.status, 200);
    const draft = (await prevHttp.json()) as { skillId: string; markdown: string };

    const propHttp = await fetch(`${hub.url}/api/skills/distill/propose`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        skillId: draft.skillId,
        markdown: draft.markdown,
        repoDir: hub.workspaceDir,
        sessionId: sess.id,
      }),
    });
    assert.equal(propHttp.status, 201);
    const propOut = (await propHttp.json()) as { proposal: { status: string }; targetPath: string };
    assert.equal(propOut.proposal.status, 'auto_approved');
    assert.ok(fs.existsSync(propOut.targetPath), 'SKILL.md must be written to workspace .agentbridge/skills/');

    // Verify immediate hot-reload via GET /api/skills
    const skillsAfter = (await (
      await fetch(`${hub.url}/api/skills?repoDir=${encodeURIComponent(hub.workspaceDir)}`, {
        headers: hub.authHeaders,
      })
    ).json()) as { skills: Array<{ id: string; source: string }> };
    const found = skillsAfter.skills.find((s) => s.id === 'sqlite-wal-ops');
    assert.ok(found, 'Distilled skill must immediately appear in GET /api/skills after cache invalidation');
    assert.equal(found!.source, 'workspace');
  });
});

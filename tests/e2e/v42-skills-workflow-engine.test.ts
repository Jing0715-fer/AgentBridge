import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { createIsolatedTestHub } from '../helpers/test-server.js';

async function startWorkflowMockServer() {
  const receivedPrompts: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const prompt = String(body?.messages?.[0]?.content || '');
      receivedPrompts.push(prompt);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `STAGE_OUTPUT_${receivedPrompts.length}` } }],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    receivedPrompts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('E2E v4.2 M14: workspace SKILL.md discovery/match, staged Workflow gates & scheduled workflow.run', async () => {
  const mock = await startWorkflowMockServer();
  const hub = await createIsolatedTestHub({
    defaultWriteMode: 'auto_allow_workspace',
    seedDataFn: (_dataDir, workspaceDir) => {
      const skillDir = path.join(workspaceDir, '.agentbridge', 'skills', 'custom-lint');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        [
          '---',
          'name: Custom Lint Guard',
          'description: 校验自定义代码规范与空值防御',
          'triggers: [空指针, lint-guard]',
          'globs: [src/custom/**]',
          'capabilityTag: coding',
          '---',
          'MUST_CHECK_NULL_SAFETY_RULE_42',
        ].join('\n'),
        'utf8'
      );

      const wfDir = path.join(workspaceDir, '.agentbridge', 'workflows');
      fs.mkdirSync(wfDir, { recursive: true });
      fs.writeFileSync(
        path.join(wfDir, 'two-stage.json'),
        JSON.stringify(
          {
            id: 'two-stage-demo',
            name: '两阶段门禁演示流水线',
            description: '阶段1人工门禁，阶段2命令验绿',
            isolateWorktree: false,
            stages: [
              {
                id: 'plan',
                name: '方案拆解',
                capabilityTag: 'coding',
                skillIds: ['custom-lint'],
                promptTemplate: '请分析需求：{{input}}',
                gate: 'manual_confirm',
              },
              {
                id: 'verify',
                name: '实现与验绿',
                capabilityTag: 'coding',
                skillIds: [],
                promptTemplate: '依据方案落地：{{prevOutput}}',
                gate: 'verify_green',
                verifyCommand: 'node -e "process.exit(0)"',
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );
    },
  });

  try {
    // Allow node -e verifyCommand in workspace allowlist
    const cfg = hub.instance.ctx.store.getConfig();
    cfg.writePolicy.verifyCommandAllowlist.push('node -e');
    hub.instance.ctx.store.saveConfig(cfg);

    // Register model pool endpoint
    await fetch(`${hub.url}/api/model-pool/endpoints`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        id: 'ep-wf',
        name: 'Workflow Mock',
        baseUrl: `${mock.baseUrl}/v1`,
        defaultModel: 'mock-wf-model',
        capabilities: ['coding', 'reasoning', 'fast'],
        supportsTools: false,
      }),
    });

    // 1. Verify workspace SKILL.md discovery & explicit/glob matching
    const skResp = await fetch(`${hub.url}/api/skills`, { headers: hub.authHeaders });
    const skData = (await skResp.json()) as { skills: Array<{ id: string; source: string }> };
    assert.ok(skData.skills.some((s) => s.id === 'custom-lint' && s.source === 'workspace'));

    const matchResp = await fetch(`${hub.url}/api/skills/match`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        text: '请用 /custom-lint 检查一下变更',
        changedFiles: ['src/custom/foo.ts'],
      }),
    });
    const matchData = (await matchResp.json()) as { matched: Array<{ id: string; reason: string }>; promptBlock: string };
    assert.equal(matchData.matched[0]?.id, 'custom-lint');
    assert.equal(matchData.matched[0]?.reason, 'explicit');
    assert.match(matchData.promptBlock, /MUST_CHECK_NULL_SAFETY_RULE_42/);

    // 2. Run 2-stage workflow -> Stage 1 injects custom-lint skill & pauses at manual_confirm
    const runResp = await fetch(`${hub.url}/api/workflows/two-stage-demo/run`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ input: '修复导出函数空指针', sync: true }),
    });
    assert.equal(runResp.status, 201);
    const run1 = (await runResp.json()) as { run: { id: string; status: string }; stages: Array<{ status: string }> };
    assert.equal(run1.run.status, 'awaiting_gate');
    assert.equal(run1.stages[0]?.status, 'awaiting_gate');
    assert.match(mock.receivedPrompts[0]!, /MUST_CHECK_NULL_SAFETY_RULE_42/);

    // 3. Approve manual gate -> Stage 2 runs with prevOutput + note and passes verify_green
    const approveResp = await fetch(`${hub.url}/api/workflows/runs/${run1.run.id}/approve`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ note: '同时补充边界单测', sync: true }),
    });
    assert.equal(approveResp.status, 200);
    const run2 = (await approveResp.json()) as { run: { status: string }; stages: Array<{ status: string }> };
    assert.equal(run2.run.status, 'completed');
    assert.equal(run2.stages[0]?.status, 'passed');
    assert.equal(run2.stages[1]?.status, 'passed');
    assert.match(mock.receivedPrompts[1]!, /STAGE_OUTPUT_1/);
    assert.match(mock.receivedPrompts[1]!, /同时补充边界单测/);

    // 4. Verify v4.1 Scheduler can trigger a workflow.run job
    const schedResp = await fetch(`${hub.url}/api/control-plane/schedules`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({
        name: 'Nightly Release Preflight',
        jobType: 'workflow.run',
        cronExpr: '0 6 * * *',
        payload: { workflowId: 'release-preflight', input: '检查 v4.2 发布项' },
      }),
    });
    assert.equal(schedResp.status, 201);
    const job = (await schedResp.json()) as { id: string };

    const trigResp = await fetch(`${hub.url}/api/control-plane/schedules/${job.id}/run`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: '{}',
    });
    assert.equal(trigResp.status, 200);
    const trigData = (await trigResp.json()) as { run: { status: string } };
    assert.equal(trigData.run.status, 'succeeded');
  } finally {
    await hub.close();
    await mock.close();
  }
});

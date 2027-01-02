import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createIsolatedTestHub } from '../helpers/test-server.js';

const execFileAsync = promisify(execFile);

async function startEvalMockServer() {
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const prompt = String(body?.messages?.[0]?.content || '');

      let content = '';
      if (url.startsWith('/judge/')) {
        const isGood = prompt.includes('INDEX_OPTIMIZED_OK');
        content = JSON.stringify({
          dimensions: [
            { id: 'accuracy', score: isGood ? 5 : 2, reason: isGood ? '结构完整准确' : '缺少关键步骤' },
          ],
          overallReason: isGood ? '候选方案优秀' : '候选方案不达标',
        });
      } else if (url.startsWith('/good/')) {
        content = JSON.stringify({ summary: 'INDEX_OPTIMIZED_OK', steps: ['CREATE INDEX', 'ANALYZE'] });
      } else {
        content = 'incomplete plain text answer without json';
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 60, completion_tokens: 25 },
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('E2E v4.2 M15: Repo Eval sync, deterministic + LLM-as-a-Judge Pareto matrix, Arena Auto-Judge & CLI eval gate', async () => {
  const mock = await startEvalMockServer();
  const hub = await createIsolatedTestHub({
    seedDataFn: (_dataDir, workspaceDir) => {
      const evalsDir = path.join(workspaceDir, '.agentbridge', 'evals');
      fs.mkdirSync(evalsDir, { recursive: true });
      fs.writeFileSync(
        path.join(evalsDir, 'sqlite-bench.json'),
        JSON.stringify(
          {
            id: 'suite-sqlite-bench',
            name: 'SQLite 优化横评套件',
            description: '验证 JSON 契约 + 正则 + 命令 + Rubric 裁判',
            cases: [
              {
                id: 'c1',
                name: '索引建议契约',
                prompt: '请返回包含 summary 与 steps 的 JSON',
                assertions: {
                  regexMatch: ['INDEX_OPTIMIZED_OK'],
                  jsonKeys: ['summary', 'steps'],
                  verifyCommand: 'node -e "process.exit(0)"',
                  maxLatencyMs: 30000,
                },
              },
            ],
            candidates: [
              { id: 'cand-good', label: 'Good Model', providerId: 'pool:ep-good', model: 'good-v1' },
              { id: 'cand-weak', label: 'Weak Model', providerId: 'pool:ep-weak', model: 'weak-v1' },
            ],
            rubric: [
              { id: 'accuracy', name: '准确性', weight: 1, criteria: '回答精准、包含可执行 SQL 索引步骤' },
            ],
            judgeProviderId: 'pool:ep-judge',
          },
          null,
          2
        ),
        'utf8'
      );
    },
  });

  try {
    const cfg = hub.instance.ctx.store.getConfig();
    cfg.writePolicy.verifyCommandAllowlist.push('node -e');
    hub.instance.ctx.store.saveConfig(cfg);

    // Register good, weak, and judge endpoints
    for (const [id, route, cost] of [
      ['ep-good', 'good', 0.1],
      ['ep-weak', 'weak', 5.0],
      ['ep-judge', 'judge', 0.2],
    ] as const) {
      await fetch(`${hub.url}/api/model-pool/endpoints`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({
          id,
          name: id,
          baseUrl: `${mock.baseUrl}/${route}/v1`,
          defaultModel: `${id}-model`,
          capabilities: id === 'ep-judge' ? ['reasoning'] : ['coding'],
          costInputPer1m: cost,
          costOutputPer1m: cost,
          supportsTools: false,
        }),
      });
    }

    // 1. Sync .agentbridge/evals/*.json
    const syncResp = await fetch(`${hub.url}/api/evals/suites/sync-repo`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(syncResp.status, 200);
    const syncData = (await syncResp.json()) as { count: number; suites: Array<{ id: string }> };
    assert.equal(syncData.count, 1);
    assert.equal(syncData.suites[0]?.id, 'suite-sqlite-bench');

    // 2. Run Eval suite synchronously -> check deterministic + judge scores + Pareto frontier
    const runResp = await fetch(`${hub.url}/api/evals/suites/suite-sqlite-bench/run?sync=true`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ sync: true }),
    });
    assert.equal(runResp.status, 201);
    const runData = (await runResp.json()) as {
      run: {
        id: string;
        status: string;
        summary: {
          overallPassRatePct: number;
          paretoFrontier: string[];
          candidates: Array<{
            candidateId: string;
            passRatePct: number;
            avgDeterministicScore: number;
            avgJudgeScore: number | null;
            avgFinalScore: number;
          }>;
        };
      };
    };

    assert.equal(runData.run.status, 'completed');
    assert.equal(runData.run.summary.overallPassRatePct, 50);
    const good = runData.run.summary.candidates.find((c) => c.candidateId === 'cand-good')!;
    const weak = runData.run.summary.candidates.find((c) => c.candidateId === 'cand-weak')!;
    assert.equal(good.passRatePct, 100);
    assert.equal(good.avgDeterministicScore, 100);
    assert.equal(good.avgJudgeScore, 100);
    assert.equal(weak.passRatePct, 0);
    assert.ok(runData.run.summary.paretoFrontier.includes('cand-good'));
    assert.ok(!runData.run.summary.paretoFrontier.includes('cand-weak'));

    // 3. Test Arena Auto-Judge
    const srcSess = await (
      await fetch(`${hub.url}/api/sessions`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({ title: 'Arena Source', goal: 'Compare SQLite optimization' }),
      })
    ).json() as { id: string };

    const createdArena = (await (
      await fetch(`${hub.url}/api/sessions/${srcSess.id}/arena`, {
        method: 'POST',
        headers: hub.authHeaders,
        body: JSON.stringify({ labelA: 'Plan A', presetA: 'red_blue', labelB: 'Plan B', presetB: 'balanced', isolateWorktrees: false }),
      })
    ).json()) as { arena: { id: string; branchASessionId: string; branchBSessionId: string } };
    const arena = createdArena.arena;

    // Seed Branch A with green verify + good reply, Branch B with failed verify
    hub.instance.ctx.store.addVerificationRun({
      id: 'ver_a_ok',
      sessionId: arena.branchASessionId,
      command: 'npm test',
      cwd: hub.workspaceDir,
      ok: true,
      exitCode: 0,
      durationMs: 120,
      stdout: 'PASS',
      stderr: '',
      at: new Date().toISOString(),
    });
    hub.instance.ctx.store.insertMessage({
      id: 'msg_a_good',
      channelId: 'general-hub',
      sessionId: arena.branchASessionId,
      senderId: 'codex',
      content: 'INDEX_OPTIMIZED_OK',
      mentions: [],
      replyTo: null,
      threadId: null,
      hopCount: 0,
      roundNumber: 1,
      sourceTransport: 'test',
      payload: null,
      createdAt: new Date().toISOString(),
    });
    hub.instance.ctx.store.addVerificationRun({
      id: 'ver_b_fail',
      sessionId: arena.branchBSessionId,
      command: 'npm test',
      cwd: hub.workspaceDir,
      ok: false,
      exitCode: 1,
      durationMs: 300,
      stdout: '',
      stderr: 'FAIL',
      at: new Date().toISOString(),
    });

    const judgeResp = await fetch(`${hub.url}/api/arenas/${arena.id}/auto-judge`, {
      method: 'POST',
      headers: hub.authHeaders,
      body: JSON.stringify({ applyWinner: true, judgeProviderId: 'pool:ep-judge' }),
    });
    assert.equal(judgeResp.status, 200);
    const verdict = (await judgeResp.json()) as { recommendedWinner: string; scoreA: number; scoreB: number };
    assert.equal(verdict.recommendedWinner, 'A');
    assert.ok(verdict.scoreA > verdict.scoreB);

    // 4. Test bridge-cli.mjs eval list & eval run CI pass-rate exit gate
    const cliPath = path.resolve('bridge-cli.mjs');
    const listOut = await execFileAsync(process.execPath, [
      cliPath,
      'eval',
      'list',
      '--host',
      '127.0.0.1',
      '--port',
      String(hub.port),
      '--token',
      hub.token,
    ]);
    assert.match(listOut.stdout, /suite-sqlite-bench/);

    const passOut = await execFileAsync(process.execPath, [
      cliPath,
      'eval',
      'run',
      'suite-sqlite-bench',
      '--min-pass-rate',
      '40',
      '--host',
      '127.0.0.1',
      '--port',
      String(hub.port),
      '--token',
      hub.token,
    ]);
    assert.match(passOut.stdout, /overallPassRatePct/);

    let failedGateExit = false;
    try {
      await execFileAsync(process.execPath, [
        cliPath,
        'eval',
        'run',
        'suite-sqlite-bench',
        '--min-pass-rate',
        '95',
        '--host',
        '127.0.0.1',
        '--port',
        String(hub.port),
        '--token',
        hub.token,
      ]);
    } catch (err: any) {
      failedGateExit = err?.code === 1;
    }
    assert.equal(failedGateExit, true, 'CLI eval run must exit(1) when pass rate is below --min-pass-rate');
  } finally {
    await hub.close();
    await mock.close();
  }
});

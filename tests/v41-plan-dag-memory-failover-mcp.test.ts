import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { buildWorkspaceRepoMap, clearRepoMapCache, extractFileSymbols } from '../src/server/context/repo-map.js';
import { isReadOnlyMcpToolName } from '../src/server/mcp/external-mcp-registry.js';
import { parsePlanAndTasksBlock, sanitizeTaskDag } from '../src/server/orchestrator/directive-parser.js';
import { selectConflictFreeTaskWave } from '../src/server/orchestrator/turn-runner.js';
import { ProviderRegistry } from '../src/server/providers/registry.js';
import {
  isFailoverEligibleResult,
  ProviderResilienceManager,
} from '../src/server/providers/resilience.js';
import type { AgentProvider } from '../src/server/providers/types.js';
import { createDefaultConfig } from '../src/server/storage/db.js';
import { createIsolatedTestHub, type IsolatedTestHub } from './helpers/test-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SHIM = path.resolve(__dirname, '..', 'mcp-server.mjs');

describe('v4.1 M6: Plan Parser, Cycle-Safe DAG & Conflict-Free Wave Scheduler', () => {
  it('parses fenced plan-json and breaks dependency cycles deterministically', () => {
    const reply = `
这是第 1 轮拆分方案：
\`\`\`plan-json
{
  "summary": "并行实现 API 与前端卡片，最后联合测试",
  "tasks": [
    {"id": "t1", "title": "后端 API", "ownerAgent": "codex", "dependsOn": ["t2"], "files": ["src/api.ts"]},
    {"id": "t2", "title": "前端视图", "ownerAgent": "workbuddy", "dependsOn": ["t1"], "files": ["src/ui.tsx"]},
    {"id": "t3", "title": "未知负责人任务", "ownerAgent": "ghost", "dependsOn": ["t1", "missing"], "files": ["tests/a.test.ts"]}
  ]
}
\`\`\`
`;
    const parsed = parsePlanAndTasksBlock(reply, ['gemini', 'codex', 'workbuddy']);
    assert.equal(parsed.summary, '并行实现 API 与前端卡片，最后联合测试');
    assert.equal(parsed.tasks.length, 3);

    // Cycle t1 <-> t2 must be broken (no bidirectional edge)
    const t1 = parsed.tasks.find((t) => t.id === 't1')!;
    const t2 = parsed.tasks.find((t) => t.id === 't2')!;
    assert.ok(!(t1.dependsOn.includes('t2') && t2.dependsOn.includes('t1')));

    // Unknown owner falls back to valid participant, unknown dep dropped
    const t3 = parsed.tasks.find((t) => t.id === 't3')!;
    assert.ok(['gemini', 'codex', 'workbuddy'].includes(t3.ownerAgent));
    assert.deepEqual(t3.dependsOn, ['t1']);
  });

  it('falls back to markdown checklist extraction when plan-json is omitted', () => {
    const reply = `总体设计摘要：拆分为两个模块\n\n1. 修复认证拦截器 @codex (\`src/auth.ts\`)\n2. 补充单元测试 @workbuddy (\`tests/auth.test.ts\`)`;
    const parsed = parsePlanAndTasksBlock(reply, ['codex', 'workbuddy']);
    assert.equal(parsed.tasks.length, 2);
    assert.equal(parsed.tasks[0]!.ownerAgent, 'codex');
    assert.deepEqual(parsed.tasks[0]!.files, ['src/auth.ts']);
    assert.equal(parsed.tasks[1]!.ownerAgent, 'workbuddy');
  });

  it('selects conflict-free parallel wave while serializing overlapping files or dependencies', () => {
    const base = { sessionId: 's1', description: '', resultSummary: '', createdAt: '', updatedAt: '' };
    const tasks = [
      { ...base, id: 't1', title: 'A', ownerAgent: 'codex', dependsOn: [], files: ['src/shared.ts'], status: 'pending' as const },
      { ...base, id: 't2', title: 'B', ownerAgent: 'workbuddy', dependsOn: [], files: ['src/shared.ts'], status: 'pending' as const },
      { ...base, id: 't3', title: 'C', ownerAgent: 'gemini', dependsOn: [], files: ['src/other.ts'], status: 'pending' as const },
      { ...base, id: 't4', title: 'D', ownerAgent: 'claude', dependsOn: ['t1'], files: ['src/final.ts'], status: 'pending' as const },
    ];
    const wave = selectConflictFreeTaskWave(tasks, ['codex', 'workbuddy', 'gemini', 'claude']);
    // t1 & t3 are disjoint owners and disjoint files -> picked in parallel; t2 overlaps src/shared.ts -> skipped; t4 depends on t1 -> skipped
    assert.deepEqual(
      wave.map((t) => t.id),
      ['t1', 't3']
    );

    // sanitizeTaskDag preserves acyclic graph
    const clean = sanitizeTaskDag(
      [
        { id: 'a', title: 'A', description: '', ownerAgent: 'codex', dependsOn: ['a'], files: [] },
        { id: 'b', title: 'B', description: '', ownerAgent: 'workbuddy', dependsOn: ['a'], files: [] },
      ],
      ['codex', 'workbuddy']
    );
    assert.deepEqual(clean[0]!.dependsOn, []);
    assert.deepEqual(clean[1]!.dependsOn, ['a']);
  });
});

describe('v4.1 M7: Zero-Dependency Repo Map & SQLite FTS5 Cross-Session Memory', () => {
  let tmpRepo: string;
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub({
      seedDataFn: (_dataDir, workspaceDir) => {
        fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(workspaceDir, 'node_modules', 'ignored-pkg'), { recursive: true });
        fs.writeFileSync(
          path.join(workspaceDir, 'src', 'auth-service.ts'),
          `export interface AuthToken { token: string; }\nexport class AuthService {\n  verify() {}\n}\nexport function verifyBearer() {}\napp.post('/api/auth/login', () => {});\n`,
          'utf8'
        );
        fs.writeFileSync(
          path.join(workspaceDir, 'src', 'helper.py'),
          `class BillingCalculator:\n    pass\n\ndef compute_invoice(amount):\n    return amount\n`,
          'utf8'
        );
        fs.writeFileSync(
          path.join(workspaceDir, 'node_modules', 'ignored-pkg', 'index.js'),
          'export function nope() {}',
          'utf8'
        );
      },
    });
    tmpRepo = hub.workspaceDir;
  });

  after(async () => {
    await hub.close();
  });

  it('extracts TS/Python symbols, ignores node_modules, boosts query matches, and caches for 30s', () => {
    clearRepoMapCache();
    const syms = extractFileSymbols('export async function runPipeline() {}\nexport type Plan = {};', '.ts');
    assert.ok(syms.includes('fn runPipeline'));
    assert.ok(syms.includes('type Plan'));

    const map1 = buildWorkspaceRepoMap(tmpRepo, { query: 'auth login bearer', maxChars: 1500 });
    assert.equal(map1.cached, false);
    assert.ok(map1.text.includes('src/auth-service.ts'));
    assert.ok(map1.text.includes('class AuthService'));
    assert.ok(map1.text.includes('POST /api/auth/login'));
    assert.ok(!map1.text.includes('ignored-pkg'));
    assert.equal(map1.entries[0]!.relPath, 'src/auth-service.ts');

    const map2 = buildWorkspaceRepoMap(tmpRepo, { query: 'BillingCalculator invoice', maxChars: 1500 });
    assert.equal(map2.cached, true);
    assert.equal(map2.entries[0]!.relPath, 'src/helper.py');
    assert.ok(map2.text.includes('def compute_invoice'));
  });

  it('indexes and recalls decision ledger entries via SQLite FTS5 + CJK fallback + category filter', async () => {
    const authHeader = { Authorization: `Bearer ${hub.token}`, 'Content-Type': 'application/json' };
    const r1 = await fetch(`${hub.url}/api/ledger`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        title: 'JWT Session Rotation Strategy',
        summary: 'Always rotate refresh tokens with constant-time SHA-256 verification.',
        category: 'architecture',
        tags: ['auth', 'security'],
        workspaceDir: tmpRepo,
      }),
    });
    assert.equal(r1.status, 201);

    const r2 = await fetch(`${hub.url}/api/ledger`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        title: '前端颜色令牌规范',
        summary: '禁止使用硬编码色值，所有组件统一采用语义 CSS 变量。',
        category: 'convention',
        tags: ['ui', 'css'],
        workspaceDir: tmpRepo,
      }),
    });
    assert.equal(r2.status, 201);

    // English FTS5 recall
    const enRes = await fetch(
      `${hub.url}/api/ledger/search?q=refresh+rotation&category=architecture&workspaceDir=${encodeURIComponent(tmpRepo)}`,
      { headers: authHeader }
    );
    assert.equal(enRes.status, 200);
    const enData = (await enRes.json()) as { ledger: Array<{ title: string; category: string }> };
    assert.equal(enData.ledger.length, 1);
    assert.equal(enData.ledger[0]!.title, 'JWT Session Rotation Strategy');
    assert.equal(enData.ledger[0]!.category, 'architecture');

    // Chinese CJK fallback recall
    const zhRes = await fetch(
      `${hub.url}/api/ledger/search?q=${encodeURIComponent('语义 变量')}&workspaceDir=${encodeURIComponent(tmpRepo)}`,
      { headers: authHeader }
    );
    assert.equal(zhRes.status, 200);
    const zhData = (await zhRes.json()) as { ledger: Array<{ title: string }> };
    assert.ok(zhData.ledger.some((e) => e.title === '前端颜色令牌规范'));

    // Repo map endpoint works safely
    const rmRes = await fetch(
      `${hub.url}/api/workspace/repo-map?workspaceDir=${encodeURIComponent(tmpRepo)}&query=AuthService`,
      { headers: authHeader }
    );
    assert.equal(rmRes.status, 200);
    const rmData = (await rmRes.json()) as { text: string };
    assert.ok(rmData.text.includes('src/auth-service.ts'));
  });
});

describe('v4.1 M8: Provider Circuit Breaker & Failover Chain', () => {
  it('transitions closed -> open -> half_open -> closed and ignores user aborts', () => {
    const mgr = new ProviderResilienceManager();
    const cfg = createDefaultConfig();
    cfg.claudeCode.enabled = true;
    cfg.failover = {
      enabled: true,
      failureThreshold: 2,
      cooldownSec: 60,
      chains: { codex: ['claude-code', 'workbuddy'] },
    };

    assert.equal(isFailoverEligibleResult({ ok: false, aborted: true, error: 'aborted', exitCode: 130 }), false);
    assert.equal(isFailoverEligibleResult({ ok: false, error: '策略拦截: path_guard', exitCode: 1 }), false);
    assert.equal(isFailoverEligibleResult({ ok: false, error: 'HTTP 429 rate limit exceeded', exitCode: 1 }), true);

    const t0 = 1_000_000;
    const f1 = mgr.recordFailure('codex', 'HTTP 429', cfg.failover, t0);
    assert.equal(f1.tripped, false);
    assert.equal(f1.status.state, 'closed');

    const f2 = mgr.recordFailure('codex', 'HTTP 429', cfg.failover, t0 + 1000);
    assert.equal(f2.tripped, true);
    assert.equal(f2.status.state, 'open');
    assert.equal(mgr.isCircuitOpen('codex', t0 + 10_000), true);

    // Cooldown elapses -> transitions to half_open
    assert.equal(mgr.getStatus('codex', t0 + 65_000).state, 'half_open');
    assert.equal(mgr.isCircuitOpen('codex', t0 + 65_000), false);

    // Probe succeeds -> back to closed
    const ok = mgr.recordSuccess('codex');
    assert.equal(ok.state, 'closed');
    assert.equal(ok.consecutiveFailures, 0);

    // Failover chain skips disabled or open providers
    const reg = new ProviderRegistry();
    const stub = (id: string): AgentProvider => ({
      id,
      displayName: id,
      capabilities: {
        statefulResume: false,
        streaming: false,
        sandboxModes: false,
        efforts: false,
        localFiles: false,
        imageGen: false,
      },
      checkHealth: async () => ({ providerId: id, installed: true, online: true, version: '1', error: null }),
      listModels: async () => [],
      runTurn: async () => ({
        ok: true,
        providerId: id,
        transport: 'stub',
        text: 'ok',
        stderr: '',
        exitCode: 0,
        durationMs: 1,
        cwd: '.',
        model: 'm',
        error: null,
      }),
    });
    reg.register(stub('codex'));
    reg.register(stub('claude-code'));
    reg.register(stub('workbuddy'));

    assert.equal(mgr.pickFallbackProvider('codex', cfg, reg, t0), 'claude-code');
    // Disable claude-code -> falls through to workbuddy
    cfg.claudeCode.enabled = false;
    assert.equal(mgr.pickFallbackProvider('codex', cfg, reg, t0), 'workbuddy');
  });
});

describe('v4.1 M9: External MCP Registry, Live Probe & Read-Only Guardrail', () => {
  let hub: IsolatedTestHub;

  before(async () => {
    hub = await createIsolatedTestHub();
  });

  after(async () => {
    await hub.close();
  });

  it('validates read-only tool classifier, probes a live stdio MCP server, and blocks destructive calls', async () => {
    assert.equal(isReadOnlyMcpToolName('bridge_get_status'), true);
    assert.equal(isReadOnlyMcpToolName('bridge_list_sessions'), true);
    assert.equal(isReadOnlyMcpToolName('delete_user'), false);
    assert.equal(isReadOnlyMcpToolName('run_shell_cmd'), false);
    assert.equal(isReadOnlyMcpToolName('git_push'), false);

    const authHeader = { Authorization: `Bearer ${hub.token}`, 'Content-Type': 'application/json' };

    // Reject shell injection in stdio command
    const badCmd = await fetch(`${hub.url}/api/mcp/external`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        name: 'Bad Server',
        transport: 'stdio',
        command: 'node; rm -rf /',
      }),
    });
    assert.equal(badCmd.status, 400);

    // Register AgentBridge's own read_only MCP server as an external stdio MCP server!
    const createdRes = await fetch(`${hub.url}/api/mcp/external`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        name: 'Self ReadOnly MCP',
        transport: 'stdio',
        command: process.execPath,
        args: [MCP_SHIM, '--agent', 'codex', '--host', '127.0.0.1', '--port', String(hub.port), '--profile', 'read_only', '--token', hub.token],
        readOnly: true,
      }),
    });
    assert.equal(createdRes.status, 201);
    const srv = (await createdRes.json()) as { id: string };

    // Live probe discovers all 17 read-only tools (11 core + 6 v4.2/v4.3)
    const probeRes = await fetch(`${hub.url}/api/mcp/external/${srv.id}/probe`, {
      method: 'POST',
      headers: authHeader,
    });
    assert.equal(probeRes.status, 200);
    const probed = (await probeRes.json()) as { lastStatus: string; cachedTools: Array<{ name: string }> };
    assert.equal(probed.lastStatus, 'online');
    assert.equal(probed.cachedTools.length, 20);

    // Safe read-only tool invocation succeeds
    const callOk = await fetch(`${hub.url}/api/mcp/external/${srv.id}/call`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ toolName: 'bridge_get_status', arguments: {} }),
    });
    assert.equal(callOk.status, 200);
    const callData = (await callOk.json()) as { ok: boolean; text: string };
    assert.equal(callData.ok, true);
    assert.ok(callData.text.includes('read_only'));

    // Destructive tool name blocked with 403 by readOnly guardrail BEFORE connecting
    const callBlocked = await fetch(`${hub.url}/api/mcp/external/${srv.id}/call`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ toolName: 'delete_all_records', arguments: {} }),
    });
    assert.equal(callBlocked.status, 403);
  });
});

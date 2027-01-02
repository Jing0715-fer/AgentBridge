import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AgentProvider } from '../../src/server/providers/types.js';
import { createIsolatedTestHub, type IsolatedTestHub } from '../helpers/test-server.js';

async function waitFor(fn: () => boolean, timeoutMs = 8000, intervalMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('E2E v4.1: Plan Approval Gate + Task DAG Fan-Out + Cross-Provider Failover + Digest Distillation', () => {
  let hub: IsolatedTestHub;
  let codexShouldFail = false;
  let claudeCalls = 0;

  before(async () => {
    hub = await createIsolatedTestHub({ defaultWriteMode: 'auto_allow_workspace' });

    const makeMockProvider = (
      id: string,
      handler: (prompt: string) => { ok: boolean; text?: string; error?: string }
    ): AgentProvider => ({
      id,
      displayName: `Mock ${id}`,
      capabilities: {
        statefulResume: false,
        streaming: false,
        sandboxModes: false,
        efforts: false,
        localFiles: false,
        imageGen: false,
      },
      checkHealth: async () => ({ providerId: id, installed: true, online: true, version: 'mock', error: null }),
      listModels: async () => [{ id: `${id}-mock`, label: `${id}-mock`, source: 'config' }],
      runTurn: async (ctx) => {
        await new Promise((r) => setTimeout(r, 25));
        const res = handler(ctx.prompt);
        return {
          ok: res.ok,
          providerId: id,
          transport: `mock-${id}`,
          text: res.text || '',
          stderr: res.ok ? '' : res.error || 'err',
          exitCode: res.ok ? 0 : 1,
          durationMs: 25,
          cwd: ctx.cwd,
          model: `${id}-mock`,
          error: res.ok ? null : res.error || 'err',
        };
      },
    });

    // Enable claude-code so codex -> claude-code failover chain can pick it!
    const cfg = hub.instance.ctx.store.getConfig();
    cfg.claudeCode.enabled = true;
    cfg.failover = {
      enabled: true,
      failureThreshold: 1,
      cooldownSec: 120,
      chains: { codex: ['claude-code', 'workbuddy'] },
    };
    hub.instance.ctx.store.saveConfig(cfg);

    hub.instance.ctx.providers.register(
      makeMockProvider('gemini-web', () => ({
        ok: true,
        text: [
          '架构方案已拆解完毕：',
          '```plan-json',
          JSON.stringify({
            summary: '并行实现后端与前端，随后汇合收尾',
            tasks: [
              { id: 't1', title: '实现后端接口', ownerAgent: 'codex', dependsOn: [], files: ['src/api.ts'] },
              { id: 't2', title: '实现前端展示', ownerAgent: 'workbuddy', dependsOn: [], files: ['src/ui.tsx'] },
              { id: 't3', title: '最终评审收敛', ownerAgent: 'gemini', dependsOn: ['t1', 't2'], files: ['docs/note.md'] },
            ],
          }),
          '```',
        ].join('\n'),
      }))
    );

    hub.instance.ctx.providers.register(
      makeMockProvider('codex', (prompt) => {
        if (codexShouldFail) {
          return { ok: false, error: 'HTTP 429 rate limit exceeded on codex' };
        }
        return { ok: true, text: `Codex 已完成任务 (${prompt.slice(0, 40)})\n[CONSENSUS]` };
      })
    );

    hub.instance.ctx.providers.register(
      makeMockProvider('workbuddy', () => ({
        ok: true,
        text: 'WorkBuddy 已完成前端任务。\n[CONSENSUS]',
      }))
    );

    hub.instance.ctx.providers.register(
      makeMockProvider('claude-code', () => {
        claudeCalls += 1;
        return { ok: true, text: 'Claude Code 降级接管完成了后端任务！\n[CONSENSUS]' };
      })
    );
  });

  after(async () => {
    await hub.close();
  });

  it('pauses at awaiting_approval, fans out DAG tasks in parallel, fails over transparently on 429, and distills memory', async () => {
    const auth = { Authorization: `Bearer ${hub.token}`, 'Content-Type': 'application/json' };

    // 1. Create dev_pipeline session with requirePlanApproval: true
    const createRes = await fetch(`${hub.url}/api/sessions`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        title: 'v4.1 Plan Gate & Failover E2E',
        goal: '验证 Plan 审批门禁、Task DAG 并行派发与跨 Provider 降级接管',
        debatePreset: 'dev_pipeline',
        participants: ['gemini', 'codex', 'workbuddy'],
        requirePlanApproval: true,
        maxRounds: 6,
        cooldownSec: 1,
        autoStart: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { id: string };

    // 2. Wait for Round 1 architect reply to pause session at awaiting_approval
    await waitFor(() => hub.instance.ctx.store.getSession(created.id)?.status === 'awaiting_approval');
    const pausedSess = hub.instance.ctx.store.getSession(created.id)!;
    assert.ok(pausedSess.pendingPlan);
    assert.equal(pausedSess.pendingPlan.tasks.length, 3);

    // 3. Starting directly while awaiting_approval must be rejected (human approval boundary)
    const blockedStart = await fetch(`${hub.url}/api/sessions/${created.id}/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({}),
    });
    assert.equal(blockedStart.status, 400);

    // 4. Enable simulated 429 outage on codex BEFORE approving plan so Wave 1 triggers cross-provider failover!
    codexShouldFail = true;

    const approveRes = await fetch(`${hub.url}/api/sessions/${created.id}/plan/approve`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ note: '批准并行执行 t1 与 t2' }),
    });
    assert.equal(approveRes.status, 200);

    // 5. Wait for Wave 1 (t1 + t2 in parallel) and Wave 2 (t3 join) to all reach completed!
    await waitFor(() => {
      const tasks = hub.instance.ctx.store.listSessionTasks(created.id);
      return tasks.length === 3 && tasks.every((t) => t.status === 'completed');
    }, 10_000);

    // 6. Verify codex failed over transparently to claude-code with explicit failover metadata
    assert.ok(claudeCalls >= 1, 'Expected claude-code to handle failover turn');
    const msgs = hub.instance.ctx.store.listMessages({ sessionId: created.id, limit: 50 });
    const failoverReply = msgs.find(
      (m) => m.senderId === 'codex' && (m.payload as any)?.failover?.toProvider === 'claude-code'
    );
    assert.ok(failoverReply, 'Reply message must carry explicit payload.failover metadata');
    assert.equal((failoverReply.payload as any).failover.fromProvider, 'codex');
    assert.equal((failoverReply.payload as any).executedProviderId, 'claude-code');

    // 7. Circuit breaker for codex should be OPEN (failureThreshold=1), and reset-circuit restores CLOSED
    const provRes = await fetch(`${hub.url}/api/providers`, { headers: auth });
    const provData = (await provRes.json()) as {
      providers: Array<{ id: string; circuit: { state: string; totalFailovers: number } }>;
    };
    const codexProv = provData.providers.find((p) => p.id === 'codex')!;
    assert.equal(codexProv.circuit.state, 'open');
    assert.ok(codexProv.circuit.totalFailovers >= 1);

    const resetRes = await fetch(`${hub.url}/api/providers/codex/reset-circuit`, {
      method: 'POST',
      headers: auth,
    });
    assert.equal(resetRes.status, 200);
    const resetData = (await resetRes.json()) as { circuit: { state: string } };
    assert.equal(resetData.circuit.state, 'closed');

    // 8. One-click Digest-to-Ledger distillation persists searchable memory and deduplicates repeat calls
    const distill1 = await fetch(`${hub.url}/api/sessions/${created.id}/digest-to-ledger`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({}),
    });
    assert.equal(distill1.status, 201);
    const d1Data = (await distill1.json()) as { created: Array<{ id: string }> };
    assert.ok(d1Data.created.length >= 1);

    const distill2 = await fetch(`${hub.url}/api/sessions/${created.id}/digest-to-ledger`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({}),
    });
    const d2Data = (await distill2.json()) as { created: Array<{ id: string }>; skippedDuplicates: number };
    assert.equal(d2Data.created.length, 0);
    assert.ok(d2Data.skippedDuplicates >= 1);
  });
});

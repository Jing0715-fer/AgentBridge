import fs from 'node:fs';
import path from 'node:path';
import { BlackboardPinSchema, MessageSchema, SessionSchema } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { nowIso, uid } from '../utils/ids.js';

export interface DemoSandboxResult {
  sessionId: string;
  workspaceDir: string;
  writeProposalId: string;
  steps: Array<{ step: number; title: string; status: 'done' | 'ready' }>;
}

/**
 * M31: Zero-API-Key Interactive Onboarding Sandbox.
 * Seeds a self-contained demo workspace, creates a deterministic multi-agent session
 * with a pending Plan Gate & Write Proposal so first-time operators can test the full
 * Plan -> Diff -> Approval -> Attestation loop in under 2 minutes with zero external keys.
 */
export function createOnboardingDemoSandbox(ctx: AppContext): DemoSandboxResult {
  const demoRoot = path.join(ctx.store.dataDir, 'onboarding-demo-repo');
  fs.mkdirSync(path.join(demoRoot, 'src'), { recursive: true });

  const sampleFile = path.join(demoRoot, 'src', 'health.ts');
  if (!fs.existsSync(sampleFile)) {
    fs.writeFileSync(
      sampleFile,
      [
        'export function getServiceStatus() {',
        "  return { ok: true, version: '4.6.0-demo', uptimeSec: 0 };",
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  const cfgFile = path.join(demoRoot, '.agentbridge.json');
  if (!fs.existsSync(cfgFile)) {
    fs.writeFileSync(
      cfgFile,
      JSON.stringify(
        {
          name: 'onboarding-demo',
          tags: ['demo', 'sandbox'],
          defaultVerifyCmd: 'node -e "process.exit(0)"',
          blastRadius: { maxFilesChanged: 5, lockSensitiveFiles: true, blockTestTampering: true },
          budgetPolicy: { maxEstimatedUsd: 1.0, maxTotalTokens: 40000 },
        },
        null,
        2
      ),
      'utf8'
    );
  }

  const ts = nowIso();
  const session = ctx.store.upsertSession(
    SessionSchema.parse({
      id: uid('sess'),
      title: '🚀 新手引导沙箱：健康检查端点升级演示',
      goal: '为 src/health.ts 增加 timestamp 字段并完成 Plan Gate 与写盘审批闭环（零 API Key 演示）',
      workspaceDir: demoRoot,
      channelId: 'general-hub',
      participants: ['gemini', 'codex'],
      debatePreset: 'dev_pipeline',
      maxRounds: 2,
      requirePlanApproval: true,
      silentContract: true,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  ctx.store.insertMessage(
    MessageSchema.parse({
      id: uid('msg'),
      channelId: session.channelId,
      sessionId: session.id,
      senderId: 'you',
      content: '请帮我为 `src/health.ts` 增加 ISO 时间戳字段 `checkedAt`，先提交执行计划与改动提议供我审批。',
      mentions: ['gemini', 'codex'],
      sourceTransport: 'onboarding_sandbox',
      createdAt: nowIso(),
    })
  );

  ctx.store.insertMessage(
    MessageSchema.parse({
      id: uid('msg'),
      channelId: session.channelId,
      sessionId: session.id,
      senderId: 'gemini',
      content: [
        '### 拟定执行方案（Demo Sandbox）',
        '1. 更新 `src/health.ts`，在 `getServiceStatus()` 返回体补充 `checkedAt: new Date().toISOString()`。',
        '2. 保持返回结构向后兼容，不修改任何锁文件或测试断言。',
        '3. 提交写盘提议到统一审批中心，等待人工确认后自动执行 Verify 门禁。',
      ].join('\n'),
      mentions: ['codex'],
      sourceTransport: 'onboarding_sandbox',
      payload: { demoSandbox: true, durationMs: 420 },
      createdAt: nowIso(),
    })
  );

  const proposedContent = [
    'export function getServiceStatus() {',
    "  return { ok: true, version: '4.6.0-demo', uptimeSec: 0, checkedAt: new Date().toISOString() };",
    '}',
    '',
  ].join('\n');

  const proposal = ctx.writes.propose({
    sessionId: session.id,
    requestedBy: 'codex',
    targetPath: sampleFile,
    content: proposedContent,
    reason: 'Onboarding Demo: 为 getServiceStatus() 补充 checkedAt 字段',
  });

  ctx.store.addBlackboardPin(
    BlackboardPinSchema.parse({
      id: uid('pin'),
      sessionId: session.id,
      kind: 'consensus',
      text: `沙箱演示：已于 ${demoRoot} 创建待审写盘提议，审批通过后即生成 SHA-256 交付存证。`,
      by: 'system',
      createdAt: nowIso(),
    })
  );

  const tr = ctx.store.addTrace({
    level: 'info',
    sessionId: session.id,
    messageId: null,
    senderId: 'onboarding',
    targetId: proposal.id,
    summary: '已创建零 API Key 新手引导演示沙箱会话与待审写盘提议',
  });
  ctx.sse.broadcast('trace', tr);
  ctx.sse.broadcast('session_created', session);

  return {
    sessionId: session.id,
    workspaceDir: demoRoot,
    writeProposalId: proposal.id,
    steps: [
      { step: 1, title: '初始化本地演示仓库与多智能体沙箱会话', status: 'done' },
      { step: 2, title: '前往「审批中心」审阅 Diff 并一键放行写盘提议', status: 'ready' },
      { step: 3, title: '在会话检视栏查看 SHA-256 交付存证与 Doctor 自检结果', status: 'ready' },
    ],
  };
}

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { VALID_CAPABILITY_TAGS, type ModelCapabilityTag } from '../storage/db-model-pool.js';

const CapabilityEnum = z.enum(VALID_CAPABILITY_TAGS as [ModelCapabilityTag, ...ModelCapabilityTag[]]);

export const WorkflowStageSchema = z.object({
  id: z.string().min(1).max(60),
  name: z.string().min(1).max(100),
  agentId: z.string().min(1).max(60).optional(),
  capabilityTag: CapabilityEnum.optional(),
  skillIds: z.array(z.string().min(1).max(60)).default([]),
  promptTemplate: z.string().min(1).max(20_000),
  gate: z.enum(['none', 'plan_approval', 'verify_green', 'manual_confirm']).default('none'),
  verifyCommand: z.string().max(500).optional(),
  onFail: z.enum(['retry', 'halt', 'fallback']).default('halt'),
  maxRetries: z.number().int().min(0).max(3).default(0),
});

export const WorkflowDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,59}$/),
  name: z.string().min(1).max(120),
  description: z.string().max(400).default(''),
  isolateWorktree: z.boolean().default(false),
  stages: z.array(WorkflowStageSchema).min(1).max(12),
});

export type WorkflowStageDef = z.infer<typeof WorkflowStageSchema>;
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema> & {
  source: 'builtin' | 'workspace';
  filePath: string | null;
};

export const BUILTIN_WORKFLOWS: WorkflowDefinition[] = [
  {
    id: 'bugfix-verified',
    name: '缺陷定位 → 落盘修复 → 验绿闭环',
    description: '先定位根因并经人工确认方案，再落盘修复并通过自动化测试门禁',
    isolateWorktree: false,
    source: 'builtin',
    filePath: null,
    stages: [
      {
        id: 'triage',
        name: '根因分析与修复方案',
        capabilityTag: 'reasoning',
        skillIds: ['bug-triage'],
        promptTemplate: '请针对以下问题输出根因分析、影响范围与最小修复方案：\n{{input}}',
        gate: 'manual_confirm',
        onFail: 'halt',
        maxRetries: 0,
      },
      {
        id: 'implement',
        name: '修复实现与验证',
        capabilityTag: 'coding',
        skillIds: ['bug-triage'],
        promptTemplate: '请依据上一阶段确认的方案给出修复补丁与回归测试用例：\n{{prevOutput}}',
        gate: 'verify_green',
        verifyCommand: 'npm test',
        onFail: 'retry',
        maxRetries: 1,
      },
    ],
  },
  {
    id: 'security-hardening',
    name: '安全隐患排查与加固 Playbook',
    description: '按 OWASP 清单深度审计变更点并生成最小加固补丁',
    isolateWorktree: false,
    source: 'builtin',
    filePath: null,
    stages: [
      {
        id: 'audit',
        name: '安全漏洞扫描与分级',
        capabilityTag: 'reasoning',
        skillIds: ['security-audit'],
        promptTemplate: '围绕目标「{{input}}」执行安全审计并按高/中/低危列出风险清单。',
        gate: 'none',
        onFail: 'halt',
        maxRetries: 0,
      },
      {
        id: 'harden',
        name: '加固补丁与复核',
        capabilityTag: 'coding',
        skillIds: ['security-audit'],
        promptTemplate: '针对以下安全审计发现，给出最小侵入式加固方案与验证步骤：\n{{prevOutput}}',
        gate: 'manual_confirm',
        onFail: 'halt',
        maxRetries: 0,
      },
    ],
  },
  {
    id: 'pr-review-fix',
    name: 'PR 深度审查与重构建议',
    description: '并行关注架构清晰度、并发安全与性能回归',
    isolateWorktree: false,
    source: 'builtin',
    filePath: null,
    stages: [
      {
        id: 'review',
        name: '缺陷与性能双维审查',
        capabilityTag: 'coding',
        skillIds: ['perf-refactor'],
        promptTemplate: '对以下变更需求或 PR 内容做深度审查并给出可执行修订项：\n{{input}}',
        gate: 'none',
        onFail: 'halt',
        maxRetries: 0,
      },
    ],
  },
  {
    id: 'release-preflight',
    name: '版本发布前全链路体检',
    description: '结合 release-checklist Skill 输出发版风险评估与验证建议',
    isolateWorktree: false,
    source: 'builtin',
    filePath: null,
    stages: [
      {
        id: 'preflight',
        name: '发版清单核对',
        capabilityTag: 'fast',
        skillIds: ['release-checklist'],
        promptTemplate: '核对以下发布变更说明与风险项，输出发布检查结论：\n{{input}}',
        gate: 'none',
        onFail: 'halt',
        maxRetries: 0,
      },
    ],
  },
];

export function loadWorkspaceWorkflows(repoDir?: string | null): WorkflowDefinition[] {
  const merged = new Map<string, WorkflowDefinition>();
  for (const wf of BUILTIN_WORKFLOWS) merged.set(wf.id, wf);
  if (!repoDir || !repoDir.trim()) return Array.from(merged.values());
  const wfDir = path.join(path.resolve(repoDir), '.agentbridge', 'workflows');
  if (!fs.existsSync(wfDir)) return Array.from(merged.values());
  try {
    for (const ent of fs.readdirSync(wfDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.resolve(wfDir, ent.name);
      if (!full.startsWith(path.resolve(wfDir))) continue;
      const parsed = WorkflowDefinitionSchema.safeParse(JSON.parse(fs.readFileSync(full, 'utf8')));
      if (parsed.success) merged.set(parsed.data.id, { ...parsed.data, source: 'workspace', filePath: full });
    }
  } catch {}
  return Array.from(merged.values());
}

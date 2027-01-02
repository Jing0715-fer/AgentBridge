import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { syncRepoSchedules } from '../control-plane/scheduler-engine.js';
import { redactObjectDeep } from '../security/dlp-redactor.js';
import { isPathInsideDir } from '../security/path-guard.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso } from '../utils/ids.js';
import { clearSkillLoaderCache } from './skill-loader.js';

const BundleSkillSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,47}$/),
  markdown: z.string().min(10).max(40_000),
});

const BundleFileJsonSchema = z.object({
  fileName: z.string().regex(/^[a-zA-Z0-9._-]+\.json$/),
  content: z.record(z.string(), z.unknown()),
});

export const ProjectBundleSchema = z.object({
  version: z.literal('agentbridge-bundle/v1'),
  exportedAt: z.string(),
  repoName: z.string().max(120),
  agentBridgeConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  skills: z.array(BundleSkillSchema).max(50).default([]),
  workflows: z.array(BundleFileJsonSchema).max(30).default([]),
  evals: z.array(BundleFileJsonSchema).max(30).default([]),
  modelPoolTemplates: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        protocol: z.enum(['openai_compat', 'anthropic', 'gemini_native']).default('openai_compat'),
        baseUrl: z.string(),
        apiKeyEnv: z.string().regex(/^$|^[A-Z_][A-Z0-9_]*$/).default(''),
        defaultModel: z.string(),
        capabilities: z.array(z.string()).default(['coding']),
        costInputPer1m: z.number().min(0).default(0),
        costOutputPer1m: z.number().min(0).default(0),
        priority: z.number().int().default(100),
        supportsVision: z.boolean().default(false),
        supportsTools: z.boolean().default(true),
        enableBuiltinTools: z.boolean().default(true),
      })
    )
    .max(30)
    .default([]),
});

export type ProjectBundle = z.infer<typeof ProjectBundleSchema>;

export function detectRepoStack(repoDir: string): { stack: string; verifyCmd: string; repoName: string } {
  const repoName = path.basename(path.resolve(repoDir)) || 'workspace';
  const pkgPath = path.join(repoDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts || {};
      const cmds: string[] = [];
      if (scripts.typecheck) cmds.push('npm run typecheck');
      if (scripts.test) cmds.push('npm test');
      return {
        stack: 'node-typescript',
        verifyCmd: cmds.length > 0 ? cmds.join(' && ') : 'npm test',
        repoName: pkg.name || repoName,
      };
    } catch {
      return { stack: 'node', verifyCmd: 'npm test', repoName };
    }
  }
  if (fs.existsSync(path.join(repoDir, 'pyproject.toml')) || fs.existsSync(path.join(repoDir, 'requirements.txt'))) {
    return { stack: 'python', verifyCmd: 'pytest', repoName };
  }
  if (fs.existsSync(path.join(repoDir, 'go.mod'))) {
    return { stack: 'go', verifyCmd: 'go test ./...', repoName };
  }
  if (fs.existsSync(path.join(repoDir, 'Cargo.toml'))) {
    return { stack: 'rust', verifyCmd: 'cargo test', repoName };
  }
  return { stack: 'generic', verifyCmd: 'git status --short', repoName };
}

export function scaffoldProjectWorkspace(
  repoDir: string,
  opts: { force?: boolean } = {}
): { repoDir: string; detectedStack: string; verifyCmd: string; created: string[]; skipped: string[] } {
  const resolved = path.resolve(repoDir);
  fs.mkdirSync(resolved, { recursive: true });
  const detected = detectRepoStack(resolved);
  const created: string[] = [];
  const skipped: string[] = [];

  const writeOne = (rel: string, content: string) => {
    const full = path.join(resolved, rel);
    if (!isPathInsideDir(full, resolved)) throw new Error(`非法路径: ${rel}`);
    if (fs.existsSync(full) && !opts.force) {
      skipped.push(rel);
      return;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    created.push(rel);
  };

  writeOne(
    '.agentbridge.json',
    JSON.stringify(
      {
        name: detected.repoName,
        defaultVerifyCmd: detected.verifyCmd,
        budgetPolicy: { maxDurationSec: 900, maxEstimatedTokens: 250000, maxEstimatedUsd: 2.5, maxConsecutiveFailures: 3 },
        blastRadius: { maxFiles: 15, maxDiffLines: 1200, blockTestTampering: true },
        schedules: [
          {
            id: 'nightly-backup',
            name: 'Nightly Backup & Verify',
            jobType: 'ops.backup_verify',
            cron: '0 3 * * *',
            enabled: false,
            misfirePolicy: 'skip',
          },
        ],
      },
      null,
      2
    ) + '\n'
  );

  writeOne(
    '.agentbridge/skills/repo-conventions/SKILL.md',
    [
      '---',
      `name: ${detected.repoName} 工程规范`,
      `description: ${detected.stack} 仓库最小改动与验证门禁规范`,
      `triggers: [refactor, fix, test, ${detected.stack}]`,
      'capabilityTag: coding',
      '---',
      '',
      '## 核心开发原则',
      '1. 修改代码前先读取关联接口契约与单测，坚持最小侵入原则。',
      '2. 严禁硬编码密钥、Token 或绕过权限校验。',
      '',
      '## 必跑验证门禁',
      `- \`${detected.verifyCmd}\``,
      '',
    ].join('\n')
  );

  writeOne(
    '.agentbridge/evals/smoke-eval.json',
    JSON.stringify(
      {
        id: 'repo-smoke-eval',
        name: `${detected.repoName} Smoke Eval`,
        description: '基础工程问答与规范遵循回归套件',
        cases: [
          {
            id: 'c1',
            title: '输出核心验证命令与最小改动原则',
            prompt: `请简述本仓库（${detected.repoName}）改动后需要运行的验证命令，并列出 2 条代码质量红线。`,
            expectedContains: [detected.verifyCmd.split(' ')[0] || 'test'],
          },
        ],
      },
      null,
      2
    ) + '\n'
  );

  clearSkillLoaderCache();
  return {
    repoDir: resolved,
    detectedStack: detected.stack,
    verifyCmd: detected.verifyCmd,
    created,
    skipped,
  };
}

export function exportProjectBundle(store: AgentBridgeStore, repoDir: string): ProjectBundle {
  const resolved = path.resolve(repoDir);
  let agentBridgeConfig: Record<string, unknown> | null = null;
  const cfgPath = path.join(resolved, '.agentbridge.json');
  if (fs.existsSync(cfgPath)) {
    try {
      agentBridgeConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    } catch {}
  }

  const skills: Array<{ id: string; markdown: string }> = [];
  const skillsDir = path.join(resolved, '.agentbridge', 'skills');
  if (fs.existsSync(skillsDir)) {
    for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !/^[a-z0-9][a-z0-9_-]{1,47}$/.test(ent.name)) continue;
      const mdPath = path.join(skillsDir, ent.name, 'SKILL.md');
      if (fs.existsSync(mdPath)) {
        skills.push({ id: ent.name, markdown: fs.readFileSync(mdPath, 'utf8').slice(0, 40_000) });
      }
    }
  }

  const readJsonDir = (sub: string) => {
    const dir = path.join(resolved, '.agentbridge', sub);
    const out: Array<{ fileName: string; content: Record<string, unknown> }> = [];
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      try {
        out.push({ fileName: ent.name, content: JSON.parse(fs.readFileSync(path.join(dir, ent.name), 'utf8')) });
      } catch {}
    }
    return out;
  };

  // Strictly sanitized model pool templates — NEVER export any secret value or auth header
  const modelPoolTemplates = store.modelPool.listEndpoints().map((ep) => ({
    id: ep.id,
    name: ep.name,
    protocol: ep.protocol,
    baseUrl: ep.baseUrl,
    apiKeyEnv: ep.apiKeyEnv,
    defaultModel: ep.defaultModel,
    capabilities: ep.capabilities,
    costInputPer1m: ep.costInputPer1m,
    costOutputPer1m: ep.costOutputPer1m,
    priority: ep.priority,
    supportsVision: ep.supportsVision,
    supportsTools: ep.supportsTools,
    enableBuiltinTools: ep.enableBuiltinTools,
  }));

  const rawBundle: ProjectBundle = {
    version: 'agentbridge-bundle/v1',
    exportedAt: nowIso(),
    repoName: path.basename(resolved) || 'workspace',
    agentBridgeConfig,
    skills,
    workflows: readJsonDir('workflows'),
    evals: readJsonDir('evals'),
    modelPoolTemplates,
  };

  return redactObjectDeep(rawBundle, store.security.getDlpPolicy()).value;
}

export function importProjectBundle(
  store: AgentBridgeStore,
  repoDir: string,
  rawBundle: unknown,
  opts: { dryRun?: boolean; overwrite?: boolean } = {}
): { dryRun: boolean; written: string[]; skipped: string[]; syncedSchedules: number } {
  const bundle = ProjectBundleSchema.parse(rawBundle);
  const resolved = path.resolve(repoDir);
  fs.mkdirSync(resolved, { recursive: true });
  const written: string[] = [];
  const skipped: string[] = [];

  const applyFile = (rel: string, content: string) => {
    const full = path.resolve(resolved, rel);
    if (!isPathInsideDir(full, resolved)) throw new Error(`导入路径越界: ${rel}`);
    if (fs.existsSync(full) && !opts.overwrite) {
      skipped.push(rel);
      return;
    }
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    written.push(rel);
  };

  if (bundle.agentBridgeConfig) {
    applyFile('.agentbridge.json', JSON.stringify(bundle.agentBridgeConfig, null, 2) + '\n');
  }
  for (const sk of bundle.skills) {
    applyFile(`.agentbridge/skills/${sk.id}/SKILL.md`, sk.markdown);
  }
  for (const wf of bundle.workflows) {
    applyFile(`.agentbridge/workflows/${wf.fileName}`, JSON.stringify(wf.content, null, 2) + '\n');
  }
  for (const ev of bundle.evals) {
    applyFile(`.agentbridge/evals/${ev.fileName}`, JSON.stringify(ev.content, null, 2) + '\n');
  }

  let syncedSchedules = 0;
  if (!opts.dryRun) {
    clearSkillLoaderCache();
    try {
      const synced = syncRepoSchedules(store, resolved);
      syncedSchedules = synced.upserted.length;
    } catch {}
  }

  return { dryRun: Boolean(opts.dryRun), written, skipped, syncedSchedules };
}

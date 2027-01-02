import path from 'node:path';
import type { WriteProposal } from '../../shared/schemas.js';
import type { WriteService } from '../policy/write-service.js';
import type { ModelPoolRouter } from '../providers/pool-router.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { scanAndRedactText } from '../security/dlp-redactor.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { clearSkillLoaderCache, parseSkillMarkdown } from './skill-loader.js';

export interface DistillSkillPreviewResult {
  skillId: string;
  name: string;
  targetPath: string;
  markdown: string;
  polished: boolean;
  stats: {
    consensusCount: number;
    pitfallCount: number;
    filesCount: number;
    verifyCommandsCount: number;
  };
}

function slugifySkillId(raw: string, fallback = 'distilled-skill'): string {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return cleaned.length >= 2 ? cleaned : fallback;
}

function extractKeywords(text: string): string[] {
  const tokens = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5_-]+/)
    .filter((w) => w.length >= 2 && w.length <= 24);
  return Array.from(new Set(tokens)).slice(0, 6);
}

/**
 * Deterministically distills a reusable `.agentbridge/skills/<id>/SKILL.md` from a completed session
 * and/or repository pitfalls, with optional Model Pool polishing (DLP-redacted before outbound call).
 */
export async function distillSkillPreview(opts: {
  store: AgentBridgeStore;
  modelPool?: ModelPoolRouter;
  providers?: ProviderRegistry;
  sessionId?: string | null;
  repoDir?: string | null;
  skillId?: string | null;
  polishWithPool?: boolean;
}): Promise<DistillSkillPreviewResult> {
  const cfg = opts.store.getConfig();
  const sess = opts.sessionId ? opts.store.getSession(opts.sessionId) : null;
  if (opts.sessionId && !sess) {
    throw new Error(`会话不存在: ${opts.sessionId}`);
  }

  const repoDir = resolveSafeWorkingDir(
    cfg,
    opts.repoDir || sess?.worktree?.baseRepoDir || sess?.workspaceDir,
    cfg.writePolicy.defaultWorkspace
  );

  const writes = sess
    ? opts.store
        .listWriteProposals({ sessionId: sess.id, limit: 30 })
        .filter((w) => w.status === 'approved' || w.status === 'auto_approved')
    : [];
  const verifs = sess ? opts.store.listVerificationRuns(sess.id, 10).filter((v) => v.ok) : [];
  const pitfalls = opts.store.listPitfallEntries(repoDir, 12);
  const pins = sess ? opts.store.listBlackboardPins(sess.id) : [];

  const relFiles = Array.from(
    new Set(
      [
        ...writes.map((w) => path.relative(repoDir, w.targetPath).replace(/\\/g, '/')),
        ...pitfalls.flatMap((p) => p.files.map((f) => f.replace(/\\/g, '/'))),
      ].filter((f) => f && !f.startsWith('..') && !f.includes('.agentbridge/skills/'))
    )
  ).slice(0, 8);

  const globs = Array.from(
    new Set(
      relFiles.map((f) => {
        const dir = path.posix.dirname(f);
        return dir && dir !== '.' ? `${dir}/**` : f;
      })
    )
  ).slice(0, 5);

  const titleBase = sess?.title || (pitfalls[0]?.command ? `${pitfalls[0].command} playbook` : 'repo-engineering-skill');
  const skillId = slugifySkillId(opts.skillId || titleBase, `skill-${Date.now().toString(36).slice(-4)}`);
  const skillName = (sess?.title || `仓库经验技能 ${skillId}`).slice(0, 60);
  const description = (
    sess?.goal ||
    pitfalls[0]?.fixSummary ||
    '从 AgentBridge 实战会话与排错闭环自动蒸馏的团队工程规范'
  )
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 140);

  const triggers = extractKeywords(`${skillName} ${description} ${verifs.map((v) => v.command).join(' ')}`);
  const consensusItems = [
    ...(sess?.digest?.consensus || []),
    ...pins.map((p) => `[${p.kind}] ${p.text}`),
  ].slice(0, 8);
  const verifyCommands = Array.from(new Set(verifs.map((v) => v.command))).slice(0, 5);

  const checklist: string[] = [];
  if (consensusItems.length > 0) {
    checklist.push('## 核心工程规范与共识');
    for (const c of consensusItems) checklist.push(`- ${c.replace(/[\r\n]+/g, ' ').trim()}`);
  }
  if (pitfalls.length > 0) {
    checklist.push('\n## 历史避坑经验（FAIL → PASS）');
    for (const p of pitfalls.slice(0, 5)) {
      checklist.push(`- **症状**：${p.symptom.slice(0, 160)}\n  **修复要点**：${p.fixSummary.slice(0, 200)}`);
    }
  }
  if (verifyCommands.length > 0) {
    checklist.push('\n## 必跑验证门禁');
    for (const cmd of verifyCommands) checklist.push(`- \`${cmd}\``);
  }
  if (checklist.length === 0) {
    checklist.push(
      '## 执行检查清单',
      '1. 先阅读关联模块接口契约并遵守最小改动原则；',
      '2. 变更后补齐回归测试并执行全量类型检查与单测。'
    );
  }

  let body = checklist.join('\n').trim();
  const dlpPolicy = opts.store.security.getDlpPolicy();
  body = scanAndRedactText(body, dlpPolicy, { forceRedact: true }).text;

  let polished = false;
  if (opts.polishWithPool && opts.modelPool && opts.providers) {
    const routed = opts.modelPool.resolveEndpoint({ requiredCapabilities: ['reasoning'] });
    const prov = routed.providerId ? opts.providers.get(routed.providerId) : null;
    if (prov) {
      try {
        const res = await prov.runTurn({
          prompt: `请将以下工程技能草稿润色为精炼、可直接执行的 Markdown 检查清单（保留原有技术细节与验证命令，不要输出 YAML frontmatter，总长度 <= 1500 字）：\n\n${body}`,
          cwd: repoDir,
          config: cfg,
          permissionTier: 'read_only',
          model: routed.model || undefined,
          timeoutMs: 30_000,
        });
        if (res.ok && res.text.trim()) {
          body = scanAndRedactText(res.text.trim(), dlpPolicy, { forceRedact: true }).text.slice(0, 3000);
          polished = true;
        }
      } catch {
        // Fallback to deterministic body
      }
    }
  }

  const frontmatter = [
    '---',
    `name: ${skillName}`,
    `description: ${description}`,
    `triggers: [${triggers.join(', ')}]`,
    ...(globs.length > 0 ? [`globs: [${globs.join(', ')}]`] : []),
    'capabilityTag: coding',
    '---',
  ].join('\n');

  const markdown = `${frontmatter}\n\n${body}\n`;
  const targetPath = path.join(repoDir, '.agentbridge', 'skills', skillId, 'SKILL.md');

  return {
    skillId,
    name: skillName,
    targetPath,
    markdown,
    polished,
    stats: {
      consensusCount: consensusItems.length,
      pitfallCount: pitfalls.length,
      filesCount: relFiles.length,
      verifyCommandsCount: verifyCommands.length,
    },
  };
}

/**
 * Persists a user-reviewed distilled Skill strictly through WriteService (L0-L3 policy + rollback),
 * then immediately invalidates skill-loader cache if auto-applied.
 */
export function proposeDistilledSkillWrite(opts: {
  store: AgentBridgeStore;
  writes: WriteService;
  skillId: string;
  markdown: string;
  repoDir?: string | null;
  sessionId?: string | null;
}): { proposal: WriteProposal; targetPath: string; parsed: ReturnType<typeof parseSkillMarkdown> } {
  const cfg = opts.store.getConfig();
  const repoDir = resolveSafeWorkingDir(cfg, opts.repoDir, cfg.writePolicy.defaultWorkspace);
  const safeId = slugifySkillId(opts.skillId, 'distilled-skill');
  const targetPath = path.join(repoDir, '.agentbridge', 'skills', safeId, 'SKILL.md');
  const cleanMd = scanAndRedactText(opts.markdown, opts.store.security.getDlpPolicy(), { forceRedact: true }).text;
  const parsed = parseSkillMarkdown(cleanMd, safeId, targetPath);

  const proposal = opts.writes.propose({
    targetPath,
    content: cleanMd,
    mode: 'overwrite',
    reason: `自进化 Skill 蒸馏：沉淀 /${safeId} (${parsed.name})`,
    requestedBy: 'skill-distiller',
    sessionId: opts.sessionId ?? null,
  });

  if (proposal.status === 'auto_approved' || proposal.status === 'approved') {
    clearSkillLoaderCache();
  }

  return { proposal, targetPath, parsed };
}

import fs from 'node:fs';
import path from 'node:path';
import type { ModelCapabilityTag } from '../storage/db-model-pool.js';
import { VALID_CAPABILITY_TAGS } from '../storage/db-model-pool.js';

export interface SkillDefinition {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  globs: string[];
  recommendedAgent: string | null;
  capabilityTag: ModelCapabilityTag | null;
  source: 'builtin' | 'workspace';
  filePath: string | null;
  body: string;
}

export interface MatchedSkill {
  skill: SkillDefinition;
  reason: 'explicit' | 'glob' | 'trigger';
  score: number;
}

export const BUILTIN_SKILLS: SkillDefinition[] = [
  {
    id: 'security-audit',
    name: '安全与权限纵深审计',
    description: '排查 API 路由、输入校验、SQL 注入、SSRF、路径穿越与权限绕过隐患',
    triggers: ['安全', '审计', '漏洞', 'security', 'xss', 'ssrf', 'injection', '权限', '越权'],
    globs: ['src/server/routes/**', 'src/server/security/**', 'src/server/policy/**'],
    recommendedAgent: 'codex',
    capabilityTag: 'reasoning',
    source: 'builtin',
    filePath: null,
    body: [
      '【Skill: security-audit】',
      '1. 检查所有外部输入（body/query/params/headers）是否经过严格 Schema 校验与长度上限控制；',
      '2. 检查文件路径拼接是否受白名单根路径约束，阻断 `..` 与符号链接逃逸；',
      '3. 检查出站 HTTP/Webhook URL 是否通过 SSRF 校验，敏感密钥是否禁止明文落盘与回显；',
      '4. 对发现的风险按 High/Medium/Low 分级，给出精确行号与最小可验证修复补丁。',
    ].join('\n'),
  },
  {
    id: 'perf-refactor',
    name: '性能瓶颈与模块化重构',
    description: '识别热路径阻塞、重复 IO/渲染与超大模块膨胀，给出零破坏拆层方案',
    triggers: ['性能', '优化', '重构', '卡顿', '体积', 'perf', 'refactor', 'bundle', 'latency'],
    globs: ['src/server/orchestrator/**', 'src/web/components/**', 'src/web/views/**'],
    recommendedAgent: 'claude',
    capabilityTag: 'coding',
    source: 'builtin',
    filePath: null,
    body: [
      '【Skill: perf-refactor】',
      '1. 严禁在服务端热路径引入同步阻塞 IO 或子进程调用，优先异步非阻塞与短期缓存；',
      '2. 前端重型面板必须按需 React.lazy 拆包，确保主入口包体积不膨胀；',
      '3. 模块拆分需保持既有公开导出签名 100% 向后兼容，避免破坏上游调用方与测试。',
    ].join('\n'),
  },
  {
    id: 'bug-triage',
    name: '缺陷根因定位与最小修复',
    description: '复现症状、追溯最小根因、补齐防回归单测并验证边界条件',
    triggers: ['bug', '报错', '失败', '异常', '崩溃', '修复', 'fix', 'error', 'crash', 'regression'],
    globs: ['tests/**', 'src/**'],
    recommendedAgent: 'codex',
    capabilityTag: 'coding',
    source: 'builtin',
    filePath: null,
    body: [
      '【Skill: bug-triage】',
      '1. 先从报错堆栈与边界输入定位真实根因，不要用 try/catch 静默吞错；',
      '2. 实施最小侵入式修复，避免顺手改动无关逻辑；',
      '3. 必须补充能复现原 Bug 的自动化单测/E2E 用例，并验证原测试全绿。',
    ].join('\n'),
  },
  {
    id: 'release-checklist',
    name: '版本发布前全链路核查',
    description: '核查类型检查、Lint、单测、E2E、回归体积预算、文档与变更日志一致性',
    triggers: ['发布', '发版', '上线', 'release', 'tag', 'changelog', 'version'],
    globs: ['package.json', 'docs/**', 'scripts/**'],
    recommendedAgent: 'workbuddy',
    capabilityTag: 'fast',
    source: 'builtin',
    filePath: null,
    body: [
      '【Skill: release-checklist】',
      '1. 核对版本号、README、技术文档与 CLI `--help` 文本一致；',
      '2. 依次验证 typecheck、lint、build、unit test、E2E 与模块体积回归门禁；',
      '3. 检查无调试残留、无硬编码敏感路径或未提交临时文件。',
    ].join('\n'),
  },
];

interface SkillCacheEntry {
  loadedAt: number;
  skills: SkillDefinition[];
}

const CACHE_TTL_MS = 30_000;
const repoSkillCache = new Map<string, SkillCacheEntry>();

export function clearSkillLoaderCache(): void {
  repoSkillCache.clear();
}

function parseListValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  }
  return trimmed
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

/**
 * Zero-dependency YAML-like frontmatter parser for `.agentbridge/skills/<id>/SKILL.md`.
 */
export function parseSkillMarkdown(
  raw: string,
  fallbackId: string,
  filePath: string | null = null
): SkillDefinition {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const meta: Record<string, string | string[]> = {};
  let body = text.trim();

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const fmBlock = fmMatch[1] || '';
    body = (fmMatch[2] || '').trim();
    const lines = fmBlock.split(/\r?\n/);
    let activeArrayKey: string | null = null;
    for (const line of lines) {
      const itemMatch = line.match(/^\s*-\s+(.+)$/);
      if (itemMatch && activeArrayKey) {
        const cur = Array.isArray(meta[activeArrayKey]) ? (meta[activeArrayKey] as string[]) : [];
        cur.push(itemMatch[1]!.trim().replace(/^['"]|['"]$/g, ''));
        meta[activeArrayKey] = cur;
        continue;
      }
      const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) {
        activeArrayKey = null;
        continue;
      }
      const key = kv[1]!.trim();
      const val = kv[2]!.trim();
      if (!val) {
        meta[key] = [];
        activeArrayKey = key;
      } else if (val.startsWith('[') && val.endsWith(']')) {
        meta[key] = parseListValue(val);
        activeArrayKey = null;
      } else {
        meta[key] = val.replace(/^['"]|['"]$/g, '');
        activeArrayKey = null;
      }
    }
  }

  const cleanId = String(meta.id || fallbackId)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^-+|-+$/g, '') || fallbackId;
  const triggers = Array.isArray(meta.triggers)
    ? meta.triggers
    : typeof meta.triggers === 'string'
      ? parseListValue(meta.triggers)
      : [];
  const globs = Array.isArray(meta.globs)
    ? meta.globs
    : typeof meta.globs === 'string'
      ? parseListValue(meta.globs)
      : [];
  const rawCap = typeof meta.capabilityTag === 'string' ? meta.capabilityTag.trim() : '';
  const capabilityTag = (VALID_CAPABILITY_TAGS as readonly string[]).includes(rawCap)
    ? (rawCap as ModelCapabilityTag)
    : null;

  return {
    id: cleanId,
    name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : cleanId,
    description: typeof meta.description === 'string' ? meta.description.trim() : '',
    triggers,
    globs,
    recommendedAgent:
      typeof meta.recommendedAgent === 'string' && meta.recommendedAgent.trim()
        ? meta.recommendedAgent.trim().toLowerCase()
        : null,
    capabilityTag,
    source: filePath ? 'workspace' : 'builtin',
    filePath,
    body,
  };
}

export function loadWorkspaceSkills(repoDir?: string | null): SkillDefinition[] {
  const merged = new Map<string, SkillDefinition>();
  for (const s of BUILTIN_SKILLS) merged.set(s.id, s);

  if (!repoDir || !repoDir.trim()) {
    return Array.from(merged.values());
  }

  const absRepo = path.resolve(repoDir);
  const cached = repoSkillCache.get(absRepo);
  if (cached && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
    return cached.skills;
  }

  const skillsRoot = path.join(absRepo, '.agentbridge', 'skills');
  if (fs.existsSync(skillsRoot)) {
    try {
      const entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const skillMd = path.join(skillsRoot, ent.name, 'SKILL.md');
        const resolved = path.resolve(skillMd);
        if (!resolved.startsWith(path.resolve(skillsRoot))) continue;
        if (!fs.existsSync(resolved)) continue;
        const stat = fs.statSync(resolved);
        if (!stat.isFile() || stat.size > 64 * 1024) continue;
        const raw = fs.readFileSync(resolved, 'utf8');
        const parsed = parseSkillMarkdown(raw, ent.name, resolved);
        merged.set(parsed.id, parsed);
      }
    } catch {
      // ignore unreadable workspace skill directory
    }
  }

  const result = Array.from(merged.values());
  repoSkillCache.set(absRepo, { loadedAt: Date.now(), skills: result });
  return result;
}

export function parseExplicitSkillIds(text: string): string[] {
  const out = new Set<string>();
  const re = /(?:^|[\s(（])\/([a-z0-9][a-z0-9_-]{1,39})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text || ''))) !== null) {
    out.add(m[1]!.toLowerCase());
  }
  return Array.from(out);
}

function globMatches(glob: string, filePath: string): boolean {
  const normGlob = glob.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const normFile = filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!normGlob || !normFile) return false;
  const escaped = normGlob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DS___')
    .replace(/\*/g, '[^/]*')
    .replace(/___DS___/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(normFile);
}

export function matchSkillsForContext(opts: {
  repoDir?: string | null;
  text: string;
  changedFiles?: string[];
  explicitIds?: string[];
  maxAuto?: number;
  maxChars?: number;
}): { matched: MatchedSkill[]; promptBlock: string } {
  const all = loadWorkspaceSkills(opts.repoDir);
  const byId = new Map(all.map((s) => [s.id, s]));
  const explicit = new Set([
    ...parseExplicitSkillIds(opts.text),
    ...(opts.explicitIds || []).map((s) => s.toLowerCase()),
  ]);

  const matched: MatchedSkill[] = [];
  const usedIds = new Set<string>();

  for (const id of explicit) {
    const sk = byId.get(id);
    if (sk) {
      matched.push({ skill: sk, reason: 'explicit', score: 100 });
      usedIds.add(sk.id);
    }
  }

  const lowerText = String(opts.text || '').toLowerCase();
  const files = opts.changedFiles || [];
  const autoCandidates: MatchedSkill[] = [];

  for (const sk of all) {
    if (usedIds.has(sk.id)) continue;
    let score = 0;
    let reason: 'glob' | 'trigger' = 'trigger';
    if (files.length > 0 && sk.globs.some((g) => files.some((f) => globMatches(g, f)))) {
      score += 40;
      reason = 'glob';
    }
    for (const trig of sk.triggers) {
      if (trig && lowerText.includes(trig.toLowerCase())) {
        score += 20;
      }
    }
    if (score > 0) {
      autoCandidates.push({ skill: sk, reason, score });
    }
  }

  autoCandidates.sort((a, b) => b.score - a.score || (a.skill.source === 'workspace' ? -1 : 1));
  const maxAuto = opts.maxAuto ?? 2;
  for (const cand of autoCandidates.slice(0, maxAuto)) {
    matched.push(cand);
    usedIds.add(cand.skill.id);
  }

  if (matched.length === 0) return { matched: [], promptBlock: '' };

  const budget = opts.maxChars ?? 6000;
  const parts: string[] = [];
  let usedChars = 0;
  for (const item of matched) {
    const header = `### Skill /${item.skill.id} (${item.skill.name} · ${item.reason}/${item.skill.source})`;
    const chunk = `${header}\n${item.skill.body}`;
    if (usedChars + chunk.length > budget && parts.length > 0) break;
    parts.push(chunk.slice(0, Math.max(400, budget - usedChars)));
    usedChars += chunk.length;
  }

  return {
    matched,
    promptBlock: `【已加载项目 Skills 规范】\n${parts.join('\n\n')}`,
  };
}

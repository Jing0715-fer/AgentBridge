import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { HubConfig } from '../../shared/schemas.js';
import type { WriteService } from '../policy/write-service.js';
import { DEFAULT_DLP_POLICY, scanAndRedactText } from '../security/dlp-redactor.js';
import { isPathInsideDir, isProtectedSystemOrSecretPath } from '../security/path-guard.js';
import type { AgentBridgeStore } from '../storage/db.js';
import type { SecurityAuditRepo } from '../storage/db-security-audit.js';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.venv', 'venv', '.agentbridge-worktrees']);
const SECRET_FILE_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.bridge-token|\.control-plane-token|id_rsa(?:\.pub)?|id_ed25519|credentials\.json|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$/i;

export interface UnifiedToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface BuiltinToolExecContext {
  cwd: string;
  config: HubConfig;
  sessionId?: string | null;
  store?: AgentBridgeStore;
  writes?: WriteService;
  security?: SecurityAuditRepo;
  requestedBy?: string;
  spawnSubtask?: (
    parentId: string,
    input: { title: string; goal?: string; participants?: string[]; isolateWorktree?: boolean }
  ) => Promise<{ id: string; title: string; depth: number; status: string }>;
}

export const BUILTIN_WORKSPACE_TOOLS: readonly UnifiedToolDef[] = [
  {
    name: 'ws_list_dir',
    description: 'List files and directories inside the workspace (read-only, skips node_modules/.git/dist).',
    parameters: {
      type: 'object',
      properties: {
        relPath: { type: 'string', description: 'Relative directory path inside workspace (default ".")' },
        maxDepth: { type: 'number', description: 'Max recursion depth 1..3 (default 2)' },
      },
    },
  },
  {
    name: 'ws_read_file',
    description: 'Read a text file inside the workspace with optional line range (read-only, max 250 lines).',
    parameters: {
      type: 'object',
      properties: {
        relPath: { type: 'string', description: 'Relative file path inside workspace' },
        startLine: { type: 'number', description: '1-based start line (default 1)' },
        endLine: { type: 'number', description: '1-based end line (default startLine+199)' },
      },
      required: ['relPath'],
    },
  },
  {
    name: 'ws_search_code',
    description: 'Search text across workspace source files (read-only, returns up to 30 file:line matches).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive text substring to search for' },
        relDir: { type: 'string', description: 'Optional relative subdirectory to scope search' },
        maxResults: { type: 'number', description: 'Max matches (1..30, default 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'ws_git_status_diff',
    description: 'Inspect git status --short and current working tree diff in the workspace (read-only).',
    parameters: {
      type: 'object',
      properties: {
        maxChars: { type: 'number', description: 'Max output chars (default 4000, max 6000)' },
      },
    },
  },
  {
    name: 'ws_read_blackboard',
    description: 'Read current session pinned consensus, task statuses, latest verification runs, and repository pitfalls.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'ws_propose_patch',
    description:
      'Propose a file modification strictly through AgentBridge WriteService L0-L3 policy & approval queue (never bypasses approval).',
    parameters: {
      type: 'object',
      properties: {
        targetPath: { type: 'string', description: 'Relative or workspace-absolute target file path' },
        mode: { type: 'string', enum: ['search_replace', 'unified_diff', 'overwrite'], description: 'Patch mode' },
        content: { type: 'string', description: 'SEARCH/REPLACE block, unified diff, or full file text' },
        reason: { type: 'string', description: 'Concise engineering rationale for the edit' },
      },
      required: ['targetPath', 'content'],
    },
  },
  {
    name: 'ws_spawn_subtask',
    description:
      'Spawn a controlled child sub-session under the current parent session (hard limits: maxDepth=1, maxChildren=5, <=40% budget; blocked when allowAutoSpawnSubsessions=false).',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short sub-task session title' },
        goal: { type: 'string', description: 'Focused objective for the child sub-session' },
        participants: { type: 'array', items: { type: 'string' }, description: 'Optional agent handles' },
        isolateWorktree: { type: 'boolean', description: 'Whether to isolate in a git worktree' },
      },
      required: ['title'],
    },
  },
];

function scrubOut(text: string, security?: SecurityAuditRepo): string {
  const policy = security?.getDlpPolicy() ?? DEFAULT_DLP_POLICY;
  return scanAndRedactText(text, policy, { forceRedact: true }).text;
}

function assertSafeReadTarget(cwd: string, relPath: string): string {
  const cleanRel = String(relPath || '.').trim();
  const abs = path.isAbsolute(cleanRel) ? path.resolve(cleanRel) : path.resolve(cwd, cleanRel);
  if (!isPathInsideDir(abs, cwd)) {
    throw new Error(`路径越界：拒绝访问工作区之外的路径 (${cleanRel})`);
  }
  if (isProtectedSystemOrSecretPath(abs) || SECRET_FILE_RE.test(abs)) {
    throw new Error(`安全拦截：禁止读取敏感密钥/环境文件 (${cleanRel})`);
  }
  return abs;
}

async function listDirRecursive(
  baseDir: string,
  curDir: string,
  depth: number,
  maxDepth: number,
  out: string[],
  limit = 120
): Promise<void> {
  if (depth > maxDepth || out.length >= limit) return;
  const entries = await fs.readdir(curDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (out.length >= limit) break;
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(curDir, ent.name);
    if (SECRET_FILE_RE.test(full)) continue;
    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
    if (ent.isDirectory()) {
      out.push(`${rel}/`);
      if (depth < maxDepth) {
        await listDirRecursive(baseDir, full, depth + 1, maxDepth, out, limit);
      }
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
}

async function searchCodeRecursive(
  baseDir: string,
  curDir: string,
  needleLower: string,
  matches: string[],
  maxResults: number,
  depth = 0
): Promise<void> {
  if (depth > 6 || matches.length >= maxResults) return;
  const entries = await fs.readdir(curDir, { withFileTypes: true });
  for (const ent of entries) {
    if (matches.length >= maxResults) break;
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(curDir, ent.name);
    if (SECRET_FILE_RE.test(full)) continue;
    if (ent.isDirectory()) {
      await searchCodeRecursive(baseDir, full, needleLower, matches, maxResults, depth + 1);
      continue;
    }
    if (!ent.isFile()) continue;
    try {
      const st = await fs.stat(full);
      if (st.size > 512 * 1024 || st.size === 0) continue;
      const buf = await fs.readFile(full);
      if (buf.includes(0)) continue; // skip binary
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (matches.length >= maxResults) break;
        if (lines[i]!.toLowerCase().includes(needleLower)) {
          matches.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 180)}`);
        }
      }
    } catch {}
  }
}

export async function executeBuiltinWorkspaceTool(
  name: string,
  args: Record<string, unknown>,
  ctx: BuiltinToolExecContext
): Promise<string> {
  switch (name) {
    case 'ws_list_dir': {
      const target = assertSafeReadTarget(ctx.cwd, String(args.relPath || '.'));
      const maxDepth = Math.min(3, Math.max(1, Number(args.maxDepth) || 2));
      const items: string[] = [];
      await listDirRecursive(ctx.cwd, target, 1, maxDepth, items, 120);
      return scrubOut(items.length > 0 ? items.join('\n') : '(空目录)', ctx.security);
    }
    case 'ws_read_file': {
      const relPath = String(args.relPath || '').trim();
      if (!relPath) throw new Error('relPath 不能为空');
      const abs = assertSafeReadTarget(ctx.cwd, relPath);
      const st = await fs.stat(abs);
      if (!st.isFile()) throw new Error('目标不是普通文件');
      if (st.size > 1024 * 1024) throw new Error('文件大于 1MB，请改用 ws_search_code 精确定位');
      const raw = await fs.readFile(abs, 'utf8');
      const allLines = raw.split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine) || 1);
      const end = Math.min(allLines.length, Math.max(start, Math.min(start + 249, Number(args.endLine) || start + 199)));
      const slice = allLines.slice(start - 1, end).map((ln, idx) => `${start + idx}: ${ln}`).join('\n');
      const header = `# ${path.relative(ctx.cwd, abs).replace(/\\/g, '/')} (lines ${start}-${end} of ${allLines.length})\n`;
      return scrubOut(`${header}${slice}`.slice(0, 8000), ctx.security);
    }
    case 'ws_search_code': {
      const query = String(args.query || '').trim();
      if (!query) throw new Error('query 不能为空');
      const scopeDir = assertSafeReadTarget(ctx.cwd, String(args.relDir || '.'));
      const maxResults = Math.min(30, Math.max(1, Number(args.maxResults) || 20));
      const matches: string[] = [];
      await searchCodeRecursive(ctx.cwd, scopeDir, query.toLowerCase(), matches, maxResults);
      return scrubOut(matches.length > 0 ? matches.join('\n') : `未找到匹配 "${query}" 的代码行`, ctx.security);
    }
    case 'ws_git_status_diff': {
      const maxChars = Math.min(6000, Math.max(500, Number(args.maxChars) || 4000));
      try {
        const [{ stdout: statusOut }, { stdout: diffOut }] = await Promise.all([
          execFileAsync('git', ['status', '--short'], { cwd: ctx.cwd, timeout: 8000, windowsHide: true }),
          execFileAsync('git', ['diff', '--stat', '-p'], { cwd: ctx.cwd, timeout: 8000, maxBuffer: 512 * 1024, windowsHide: true }),
        ]);
        const combined = `## git status --short\n${statusOut.trim() || '(clean)'}\n\n## git diff\n${diffOut.trim() || '(no unstaged diff)'}`;
        return scrubOut(combined.slice(0, maxChars), ctx.security);
      } catch (err) {
        return `Git 不可用或非 Git 仓库: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    case 'ws_read_blackboard': {
      if (!ctx.store || !ctx.sessionId) return '当前调用未绑定会话黑板。';
      const pins = ctx.store.listBlackboardPins(ctx.sessionId);
      const tasks = ctx.store.listSessionTasks(ctx.sessionId);
      const verifs = ctx.store.listVerificationRuns(ctx.sessionId, 3);
      const pitfalls = ctx.store.listPitfallEntries(ctx.cwd, 4);
      const payload = {
        pins: pins.map((p) => ({ kind: p.kind, text: p.text, by: p.by })),
        tasks: tasks.map((t) => ({ id: t.id, title: t.title, owner: t.ownerAgent, status: t.status })),
        verifications: verifs.map((v) => ({ command: v.command, ok: v.ok, exitCode: v.exitCode, stderr: v.stderr.slice(0, 300) })),
        pitfalls: pitfalls.map((p) => ({ symptom: p.symptom.slice(0, 140), fix: p.fixSummary.slice(0, 160) })),
      };
      return scrubOut(JSON.stringify(payload, null, 2).slice(0, 6000), ctx.security);
    }
    case 'ws_propose_patch': {
      if (!ctx.writes) throw new Error('WriteService 不可用，无法提交补丁提案');
      const rawTarget = String(args.targetPath || '').trim();
      if (!rawTarget) throw new Error('targetPath 不能为空');
      const content = String(args.content ?? '');
      if (!content) throw new Error('content 不能为空');
      const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(ctx.cwd, rawTarget);
      const modeRaw = String(args.mode || 'search_replace');
      const mode =
        modeRaw === 'unified_diff' || modeRaw === 'overwrite' || modeRaw === 'search_replace'
          ? modeRaw
          : 'search_replace';
      const proposal = ctx.writes.propose({
        targetPath: absTarget,
        content,
        mode,
        reason: String(args.reason || '模型池内置工具提议的代码补丁').slice(0, 300),
        requestedBy: ctx.requestedBy || 'model-pool-tool',
        sessionId: ctx.sessionId ?? null,
      });
      return JSON.stringify({
        ok: true,
        proposalId: proposal.id,
        targetPath: proposal.targetPath,
        status: proposal.status,
        requiresApproval: proposal.status === 'pending',
        added: proposal.diff?.added ?? 0,
        removed: proposal.diff?.removed ?? 0,
      });
    }
    case 'ws_spawn_subtask': {
      if (!ctx.sessionId) throw new Error('当前调用未绑定父会话，无法派生子任务会话');
      if (!ctx.spawnSubtask) throw new Error('子会话编排器不可用');
      const title = String(args.title || '').trim();
      if (!title) throw new Error('title 不能为空');
      const created = await ctx.spawnSubtask(ctx.sessionId, {
        title,
        goal: typeof args.goal === 'string' ? args.goal : undefined,
        participants: Array.isArray(args.participants) ? args.participants.map(String) : undefined,
        isolateWorktree: Boolean(args.isolateWorktree),
      });
      return JSON.stringify({ ok: true, parentSessionId: ctx.sessionId, child: created });
    }
    default:
      throw new Error(`未知内置工作区工具: ${name}`);
  }
}

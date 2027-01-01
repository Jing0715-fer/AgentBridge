import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 15_000;
const DIFF_CACHE_TTL_MS = 8_000;
const MAX_CACHE_ENTRIES = 50;

export interface GitWorkspaceContext {
  branch: string;
  changedCount: number;
  changedFiles: string[];
  recentCommits: string[];
  capturedAt: string;
}

export interface GitDiffContext {
  stat: string;
  diffText: string;
  untrackedFiles: string[];
  truncated: boolean;
  totalChars: number;
  capturedAt: string;
}

export interface WorkspaceProjectHealth {
  ok: boolean;
  exists: boolean;
  hasProjectMarker: boolean;
  markers: string[];
  dir: string;
}

const PROJECT_MARKERS = [
  '.git',
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'Makefile',
  'CMakeLists.txt',
];

const gitCache = new Map<string, { ts: number; value: GitWorkspaceContext | null }>();
const diffCache = new Map<string, { ts: number; value: GitDiffContext | null }>();
const inflightGit = new Map<string, Promise<GitWorkspaceContext | null>>();
const inflightDiff = new Map<string, Promise<GitDiffContext | null>>();

function setBounded<K, V>(map: Map<K, V>, key: K, val: V): void {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

async function runGitAsync(args: string[], cwd: string, timeout = 3000): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

export function invalidateGitCache(workspaceDir?: string): void {
  if (!workspaceDir) {
    gitCache.clear();
    diffCache.clear();
    return;
  }
  const key = String(workspaceDir).trim().toLowerCase();
  gitCache.delete(key);
  for (const k of diffCache.keys()) {
    if (k.startsWith(key)) diffCache.delete(k);
  }
}

export async function getGitWorkspaceContext(workspaceDir?: string | null): Promise<GitWorkspaceContext | null> {
  const dir = String(workspaceDir || '').trim();
  if (!dir || !fs.existsSync(dir)) return null;

  const key = dir.toLowerCase();
  const cached = gitCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.value;
  }
  const inflight = inflightGit.get(key);
  if (inflight) return inflight;

  const task = (async (): Promise<GitWorkspaceContext | null> => {
    try {
      const inside = (await runGitAsync(['rev-parse', '--is-inside-work-tree'], dir)).trim();
      if (inside !== 'true') {
        setBounded(gitCache, key, { ts: Date.now(), value: null });
        return null;
      }
      const [branchRaw, statusRaw, logRaw] = await Promise.all([
        runGitAsync(['branch', '--show-current'], dir).catch(() => 'HEAD'),
        runGitAsync(['status', '--short'], dir).catch(() => ''),
        runGitAsync(['log', '-n', '3', '--pretty=format:%h %s'], dir).catch(() => ''),
      ]);
      const branch = branchRaw.trim() || 'HEAD';
      const allChanged = statusRaw.trim() ? statusRaw.trim().split(/\r?\n/).filter(Boolean) : [];
      const recentCommits = logRaw.trim() ? logRaw.trim().split(/\r?\n/).filter(Boolean) : [];
      const value: GitWorkspaceContext = {
        branch,
        changedCount: allChanged.length,
        changedFiles: allChanged.slice(0, 12),
        recentCommits,
        capturedAt: new Date().toISOString(),
      };
      setBounded(gitCache, key, { ts: Date.now(), value });
      return value;
    } catch {
      setBounded(gitCache, key, { ts: Date.now(), value: null });
      return null;
    } finally {
      inflightGit.delete(key);
    }
  })();

  inflightGit.set(key, task);
  return task;
}

export function formatGitContextBlock(gitInfo: GitWorkspaceContext | null): string {
  if (!gitInfo) return '';
  const lines = [`- Git 现场感知（分支: \`${gitInfo.branch}\` · 变更文件: ${gitInfo.changedCount} 个）:`];
  if (gitInfo.changedFiles.length > 0) {
    lines.push(
      `  • 变更: ${gitInfo.changedFiles.slice(0, 8).join(', ')}${gitInfo.changedCount > 8 ? ` (+${gitInfo.changedCount - 8})` : ''}`
    );
  } else {
    lines.push('  • 工作树干净 (clean)');
  }
  if (gitInfo.recentCommits.length > 0) {
    lines.push(`  • 最近提交: ${gitInfo.recentCommits.join(' | ')}`);
  }
  return lines.join('\n');
}

export async function getGitDiffContext(
  workspaceDir?: string | null,
  { maxChars = 2400 }: { maxChars?: number } = {}
): Promise<GitDiffContext | null> {
  const dir = String(workspaceDir || '').trim();
  if (!dir || !fs.existsSync(dir)) return null;

  const budget = Math.max(400, Math.min(8000, Number(maxChars) || 2400));
  const key = `${dir.toLowerCase()}::${budget}`;
  const cached = diffCache.get(key);
  if (cached && Date.now() - cached.ts < DIFF_CACHE_TTL_MS) {
    return cached.value;
  }
  const inflight = inflightDiff.get(key);
  if (inflight) return inflight;

  const task = (async (): Promise<GitDiffContext | null> => {
    try {
      const inside = (await runGitAsync(['rev-parse', '--is-inside-work-tree'], dir)).trim();
      if (inside !== 'true') {
        setBounded(diffCache, key, { ts: Date.now(), value: null });
        return null;
      }

      const excludeArgs = [
        '--',
        '.',
        ':!package-lock.json',
        ':!yarn.lock',
        ':!pnpm-lock.yaml',
        ':!*.min.js',
        ':!*.min.css',
        ':!*.map',
      ];

      const [statUnstaged, statStaged, diffUnstaged, diffStaged, untrackedRaw] = await Promise.all([
        runGitAsync(['diff', '--stat', ...excludeArgs], dir).then((s) => s.trim()).catch(() => ''),
        runGitAsync(['diff', '--cached', '--stat', ...excludeArgs], dir).then((s) => s.trim()).catch(() => ''),
        runGitAsync(['diff', '--unified=2', ...excludeArgs], dir, 4000).then((s) => s.trim()).catch(() => ''),
        runGitAsync(['diff', '--cached', '--unified=2', ...excludeArgs], dir, 4000).then((s) => s.trim()).catch(() => ''),
        runGitAsync(['ls-files', '--others', '--exclude-standard'], dir).then((s) => s.trim()).catch(() => ''),
      ]);

      const untrackedFiles = untrackedRaw ? untrackedRaw.split(/\r?\n/).filter(Boolean).slice(0, 10) : [];
      const stat = [statStaged ? `[已暂存]\n${statStaged}` : '', statUnstaged].filter(Boolean).join('\n').trim();
      const combinedDiff = [diffStaged ? `# Staged Changes\n${diffStaged}` : '', diffUnstaged].filter(Boolean).join('\n\n').trim();

      if (!stat && !combinedDiff && untrackedFiles.length === 0) {
        setBounded(diffCache, key, { ts: Date.now(), value: null });
        return null;
      }

      const totalChars = combinedDiff.length;
      const truncated = totalChars > budget;
      const diffText = truncated
        ? `${combinedDiff.slice(0, budget).trimEnd()}\n... (diff 已截断，共 ${totalChars} 字符，展示前 ${budget} 字符)`
        : combinedDiff;

      const value: GitDiffContext = {
        stat,
        diffText,
        untrackedFiles,
        truncated,
        totalChars,
        capturedAt: new Date().toISOString(),
      };
      setBounded(diffCache, key, { ts: Date.now(), value });
      return value;
    } catch {
      setBounded(diffCache, key, { ts: Date.now(), value: null });
      return null;
    } finally {
      inflightDiff.delete(key);
    }
  })();

  inflightDiff.set(key, task);
  return task;
}

export function formatGitDiffBlock(diffInfo: GitDiffContext | null): string {
  if (!diffInfo) return '';
  const lines = ['【工作区实时 Git Diff 现场（供代码审查与接口对齐）】'];
  if (diffInfo.stat) lines.push(`变更统计:\n${diffInfo.stat}`);
  if (diffInfo.untrackedFiles.length > 0) lines.push(`未跟踪新文件: ${diffInfo.untrackedFiles.join(', ')}`);
  if (diffInfo.diffText) lines.push('```diff', diffInfo.diffText, '```');
  return lines.join('\n');
}

/**
 * Computes a true content-sensitive workspace change fingerprint:
 * hashes HEAD + porcelain status + actual unstaged/staged diff content + untracked file mtime/size.
 */
export async function getWorkspaceChangeFingerprint(workspaceDir?: string | null): Promise<string | null> {
  const dir = String(workspaceDir || '').trim();
  if (!dir || !fs.existsSync(dir)) return null;
  try {
    const inside = (await runGitAsync(['rev-parse', '--is-inside-work-tree'], dir)).trim();
    if (inside !== 'true') return null;

    const [headRaw, statusRaw, diffRaw, stagedRaw, untrackedRaw] = await Promise.all([
      runGitAsync(['rev-parse', 'HEAD'], dir).then((s) => s.trim()).catch(() => 'NO_HEAD'),
      runGitAsync(['status', '--porcelain'], dir).then((s) => s.trim()).catch(() => ''),
      runGitAsync(['diff', '--no-ext-diff'], dir, 4000).catch(() => ''),
      runGitAsync(['diff', '--cached', '--no-ext-diff'], dir, 4000).catch(() => ''),
      runGitAsync(['ls-files', '--others', '--exclude-standard'], dir).then((s) => s.trim()).catch(() => ''),
    ]);

    const hash = crypto.createHash('sha256');
    hash.update(headRaw).update('\0').update(statusRaw).update('\0').update(diffRaw).update('\0').update(stagedRaw);

    if (untrackedRaw) {
      for (const rel of untrackedRaw.split(/\r?\n/).filter(Boolean).slice(0, 50)) {
        try {
          const st = fs.statSync(path.join(dir, rel));
          hash.update('\0').update(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {}
      }
    }
    return hash.digest('hex').slice(0, 24);
  } catch {
    return null;
  }
}

export function inspectWorkspaceProjectHealth(workspaceDir?: string | null): WorkspaceProjectHealth {
  const dir = String(workspaceDir || '').trim();
  if (!dir) return { ok: false, exists: false, hasProjectMarker: false, markers: [], dir: '' };
  const exists = fs.existsSync(dir);
  if (!exists) return { ok: false, exists: false, hasProjectMarker: false, markers: [], dir };
  const markers = PROJECT_MARKERS.filter((m) => fs.existsSync(path.join(dir, m)));
  return {
    ok: markers.length > 0,
    exists: true,
    hasProjectMarker: markers.length > 0,
    markers,
    dir,
  };
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

export function listWorkspaceDirectory(dirPath: string): WorkspaceEntry[] {
  const skip = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__', '.venv']);
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const results: WorkspaceEntry[] = [];
  for (const ent of entries) {
    if (skip.has(ent.name)) continue;
    const full = path.join(dirPath, ent.name);
    let size = 0;
    if (ent.isFile()) {
      try {
        size = fs.statSync(full).size;
      } catch {}
    }
    results.push({ name: ent.name, path: full, isDir: ent.isDirectory(), size });
  }
  results.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  return results.slice(0, 200);
}

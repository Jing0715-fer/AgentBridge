import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SessionWorktree } from '../../shared/schemas.js';
import { resolveCanonicalPath } from '../security/path-guard.js';
import { uid } from '../utils/ids.js';

const execFileAsync = promisify(execFile);

export interface WorktreeChangedFile {
  status: string;
  path: string;
}

export interface WorktreeDiffResult {
  sessionId: string;
  baseRepoDir: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  targetHead: string;
  aheadCount: number;
  dirtyCount: number;
  stat: string;
  diffText: string;
  files: WorktreeChangedFile[];
  hasConflicts: boolean;
  conflicts: string[];
  conflictCheckMode: 'merge_tree_write_tree' | 'merge_tree_legacy' | 'dirty_only' | 'skipped';
}

export async function execGit(
  args: string[],
  cwd: string,
  timeoutMs = 20_000
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, AGENTBRIDGE_INTERNAL: '1' },
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown; code?: unknown };
    return {
      stdout: String(e?.stdout || ''),
      stderr: String(e?.stderr || e?.message || ''),
      exitCode: typeof e?.code === 'number' ? e.code : 1,
    };
  }
}

function parseNameStatus(raw: string): WorktreeChangedFile[] {
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [st, ...rest] = line.split('\t');
      return { status: (st || 'M').trim(), path: rest.join('\t').trim() };
    });
}

/**
 * Computes branch + working-tree diff and performs a zero-pollution conflict dry-run via `git merge-tree`.
 */
export async function computeWorktreeDiff(sessionId: string, wt: SessionWorktree): Promise<WorktreeDiffResult> {
  const wtExists = fs.existsSync(wt.worktreePath);
  const targetHeadRes = await execGit(['rev-parse', 'HEAD'], wt.baseRepoDir);
  const targetHead = targetHeadRes.stdout.trim() || wt.baseCommit;

  let branchHead = wt.baseCommit;
  let aheadCount = 0;
  let dirtyFiles: WorktreeChangedFile[] = [];
  let committedFiles: WorktreeChangedFile[] = [];
  let stat = '';
  let diffText = '';

  if (wtExists) {
    const headRes = await execGit(['rev-parse', 'HEAD'], wt.worktreePath);
    branchHead = headRes.stdout.trim() || wt.baseCommit;
    const aheadRes = await execGit(['rev-list', '--count', `${wt.baseCommit}..HEAD`], wt.worktreePath);
    aheadCount = Number(aheadRes.stdout.trim()) || 0;

    const statusRes = await execGit(['status', '--porcelain'], wt.worktreePath);
    dirtyFiles = statusRes.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => ({ status: line.slice(0, 2).trim() || 'M', path: line.slice(3).trim() }));

    if (aheadCount > 0) {
      const cNames = await execGit(['diff', '--name-status', `${wt.baseCommit}..HEAD`], wt.worktreePath);
      committedFiles = parseNameStatus(cNames.stdout);
    }

    const [statRes, fullDiffRes] = await Promise.all([
      execGit(['diff', '--stat', wt.baseCommit], wt.worktreePath),
      execGit(['diff', '--unified=3', wt.baseCommit], wt.worktreePath),
    ]);
    stat = statRes.stdout.trim();
    diffText = fullDiffRes.stdout.slice(0, 60_000);
  } else {
    const revRes = await execGit(['rev-parse', '--verify', wt.branchName], wt.baseRepoDir);
    if (revRes.exitCode === 0 && revRes.stdout.trim()) {
      branchHead = revRes.stdout.trim();
      const aheadRes = await execGit(['rev-list', '--count', `${wt.baseCommit}..${wt.branchName}`], wt.baseRepoDir);
      aheadCount = Number(aheadRes.stdout.trim()) || 0;
      const [statRes, fullDiffRes, nameRes] = await Promise.all([
        execGit(['diff', '--stat', `${wt.baseCommit}..${wt.branchName}`], wt.baseRepoDir),
        execGit(['diff', '--unified=3', `${wt.baseCommit}..${wt.branchName}`], wt.baseRepoDir),
        execGit(['diff', '--name-status', `${wt.baseCommit}..${wt.branchName}`], wt.baseRepoDir),
      ]);
      stat = statRes.stdout.trim();
      diffText = fullDiffRes.stdout.slice(0, 60_000);
      committedFiles = parseNameStatus(nameRes.stdout);
    }
  }

  const fileMap = new Map<string, WorktreeChangedFile>();
  for (const f of [...committedFiles, ...dirtyFiles]) {
    if (f.path) fileMap.set(f.path, f);
  }

  let hasConflicts = false;
  const conflicts: string[] = [];
  let conflictCheckMode: WorktreeDiffResult['conflictCheckMode'] = 'skipped';

  if (aheadCount > 0) {
    const mtRes = await execGit(['merge-tree', '--write-tree', targetHead, branchHead], wt.baseRepoDir);
    const combined = `${mtRes.stdout}\n${mtRes.stderr}`;
    if (mtRes.exitCode === 0) {
      conflictCheckMode = 'merge_tree_write_tree';
      hasConflicts = false;
    } else if (/CONFLICT/i.test(combined)) {
      conflictCheckMode = 'merge_tree_write_tree';
      hasConflicts = true;
      for (const line of combined.split(/\r?\n/)) {
        if (/^CONFLICT/i.test(line.trim())) conflicts.push(line.trim());
      }
    } else if (/unknown option|usage:/i.test(combined)) {
      const legRes = await execGit(['merge-tree', wt.baseCommit, targetHead, branchHead], wt.baseRepoDir);
      conflictCheckMode = 'merge_tree_legacy';
      if (legRes.stdout.includes('<<<<<<<')) {
        hasConflicts = true;
        conflicts.push('检测到三方合并冲突标记 (<<<<<<<)');
      }
    }
  } else if (dirtyFiles.length > 0) {
    conflictCheckMode = 'dirty_only';
  }

  return {
    sessionId,
    baseRepoDir: wt.baseRepoDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    targetHead,
    aheadCount,
    dirtyCount: dirtyFiles.length,
    stat,
    diffText,
    files: Array.from(fileMap.values()),
    hasConflicts,
    conflicts,
    conflictCheckMode,
  };
}

export async function commitWithMessageFile(cwd: string, message: string, errPrefix: string): Promise<void> {
  const tmpFile = path.join(os.tmpdir(), `ab-wt-msg-${uid('m')}.txt`);
  fs.writeFileSync(tmpFile, message, 'utf8');
  try {
    const res = await execGit(['commit', '-F', tmpFile], cwd);
    if (res.exitCode !== 0) throw new Error(`${errPrefix}: ${res.stderr || res.stdout}`);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

export async function listExistingWorktreePaths(repoRoot: string): Promise<Set<string>> {
  const res = await execGit(['worktree', 'list', '--porcelain'], repoRoot);
  const set = new Set<string>();
  if (res.exitCode !== 0) return set;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      const p = line.slice('worktree '.length).trim();
      if (p) set.add(resolveCanonicalPath(p).toLowerCase());
    }
  }
  return set;
}

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentBridgeStore } from '../storage/db.js';

const execFileAsync = promisify(execFile);

export interface WorktreeFileOverlap {
  file: string;
  sessionIds: string[];
  branches: string[];
}

export interface MergeTrainPairResult {
  branchA: string;
  branchB: string;
  clean: boolean;
  conflictFiles: string[];
  error?: string;
}

export interface MergeTrainPreflightReport {
  repoDir: string;
  baseRef: string;
  branches: string[];
  ok: boolean;
  overlaps: WorktreeFileOverlap[];
  pairwise: MergeTrainPairResult[];
  recommendedOrder: string[];
}

async function gitQuiet(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, { cwd, timeout: 10_000, windowsHide: true });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout || '').trim(),
      stderr: String(e.stderr || e.message || '').trim(),
    };
  }
}

export async function getActiveWorktreeFileOverlap(
  store: AgentBridgeStore,
  repoDir: string
): Promise<WorktreeFileOverlap[]> {
  const normRepo = path.resolve(repoDir);
  const sessions = store.listSessions().filter((s) => {
    if (!s.worktree?.worktreePath || s.worktree.status !== 'active') return false;
    const base = s.worktree.baseRepoDir ? path.resolve(s.worktree.baseRepoDir) : path.resolve(s.workspaceDir || '');
    return process.platform === 'win32'
      ? base.toLowerCase() === normRepo.toLowerCase()
      : base === normRepo;
  });

  const fileOwners = new Map<string, { sessionIds: Set<string>; branches: Set<string> }>();
  for (const s of sessions) {
    const wtPath = s.worktree?.worktreePath;
    if (!wtPath) continue;
    const res = await gitQuiet(wtPath, ['status', '--porcelain']);
    if (!res.ok || !res.stdout) continue;
    for (const line of res.stdout.split(/\r?\n/)) {
      const file = line.slice(3).trim();
      if (!file) continue;
      let entry = fileOwners.get(file);
      if (!entry) {
        entry = { sessionIds: new Set(), branches: new Set() };
        fileOwners.set(file, entry);
      }
      entry.sessionIds.add(s.id);
      if (s.worktree?.branchName) entry.branches.add(s.worktree.branchName);
    }
  }

  const overlaps: WorktreeFileOverlap[] = [];
  for (const [file, info] of fileOwners.entries()) {
    if (info.sessionIds.size > 1) {
      overlaps.push({
        file,
        sessionIds: [...info.sessionIds],
        branches: [...info.branches],
      });
    }
  }
  return overlaps;
}

/**
 * Read-only in-memory merge conflict preflight using `git merge-tree --write-tree`
 * so overlapping branches are detected before touching the working tree.
 */
export async function previewMergeTrain(
  store: AgentBridgeStore,
  repoDir: string,
  branches: string[],
  baseRef = 'HEAD'
): Promise<MergeTrainPreflightReport> {
  const cleanBranches = [...new Set(branches.map((b) => b.trim()).filter(Boolean))];
  const overlaps = await getActiveWorktreeFileOverlap(store, repoDir);
  const pairwise: MergeTrainPairResult[] = [];
  const conflictCounts = new Map<string, number>();
  for (const b of cleanBranches) conflictCounts.set(b, 0);

  for (let i = 0; i < cleanBranches.length; i += 1) {
    for (let j = i + 1; j < cleanBranches.length; j += 1) {
      const branchA = cleanBranches[i]!;
      const branchB = cleanBranches[j]!;
      const res = await gitQuiet(repoDir, ['merge-tree', '--write-tree', '--name-only', branchA, branchB]);
      if (res.ok) {
        pairwise.push({ branchA, branchB, clean: true, conflictFiles: [] });
      } else {
        const lines = `${res.stdout}\n${res.stderr}`
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const conflictFiles = lines
          .filter((l) => l.startsWith('CONFLICT') || (!l.includes(' ') && l.includes('.')))
          .slice(0, 20);
        conflictCounts.set(branchA, (conflictCounts.get(branchA) || 0) + 1);
        conflictCounts.set(branchB, (conflictCounts.get(branchB) || 0) + 1);
        pairwise.push({
          branchA,
          branchB,
          clean: false,
          conflictFiles: conflictFiles.length > 0 ? conflictFiles : ['(merge conflict detected)'],
          error: res.stderr || undefined,
        });
      }
    }
  }

  const recommendedOrder = [...cleanBranches].sort(
    (a, b) => (conflictCounts.get(a) || 0) - (conflictCounts.get(b) || 0)
  );
  const hasConflicts = overlaps.length > 0 || pairwise.some((p) => !p.clean);

  return {
    repoDir: path.resolve(repoDir),
    baseRef,
    branches: cleanBranches,
    ok: !hasConflicts,
    overlaps,
    pairwise,
    recommendedOrder,
  };
}

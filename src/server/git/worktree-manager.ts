import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Session, SessionWorktree } from '../../shared/schemas.js';
import {
  hasSuspiciousWindowsPrefix,
  isPathInAllowedDirs,
  isProtectedSystemOrSecretPath,
  resolveCanonicalPath,
} from '../security/path-guard.js';
import { getWorkspaceDirs } from '../security/policy.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';
import { invalidateGitCache } from './git-context.js';

const execFileAsync = promisify(execFile);

const WORKTREE_ROOT_DIRNAME = '.agentbridge-worktrees';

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

export type WorktreeMergeStrategy = 'squash' | 'cherry_pick' | 'ff_only';

export interface WorktreeMergeResult {
  ok: true;
  strategy: WorktreeMergeStrategy;
  commitHash: string;
  branchName: string;
  baseRepoDir: string;
  cleanedUp: boolean;
  deliveryId: string;
  session: Session;
}

async function execGit(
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
      env: {
        ...process.env,
        AGENTBRIDGE_INTERNAL: '1',
      },
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: any) {
    return {
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || ''),
      exitCode: typeof err?.code === 'number' ? err.code : 1,
    };
  }
}

function sanitizeShortId(sessionId: string): string {
  const clean = String(sessionId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .toLowerCase();
  if (!clean) return uid('wt').slice(0, 12);
  // Keep deterministic concise suffix suitable for Windows path length limits
  return clean.length > 16 ? `s_${clean.slice(-12)}` : clean;
}

export class WorktreeManager {
  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker
  ) {}

  /**
   * Validates that targetDir is inside allowedDirs (unless full_access), not protected,
   * and is a real Git repository with at least one commit. Returns canonical repo top-level dir.
   */
  async resolveValidatedGitRepo(targetDir: string): Promise<{ repoRoot: string; headCommit: string; gitCommonDir: string }> {
    const trimmed = String(targetDir || '').trim();
    if (!trimmed || hasSuspiciousWindowsPrefix(trimmed)) {
      throw new Error('无效的仓库路径');
    }
    const canonical = resolveCanonicalPath(trimmed);
    const config = this.store.getConfig();

    if (config.writePolicy.protectSystemDirs && isProtectedSystemOrSecretPath(canonical)) {
      throw new Error(`目标仓库命中系统/敏感目录保护: ${canonical}`);
    }
    if (config.writePolicy.mode !== 'full_access') {
      const allowed = getWorkspaceDirs(config);
      if (allowed.length > 0 && !isPathInAllowedDirs(canonical, allowed)) {
        throw new Error(`目标仓库不在允许的工作区白名单内，拒绝创建 Worktree: ${canonical}`);
      }
    }
    if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) {
      throw new Error(`目标目录不存在: ${canonical}`);
    }

    const topRes = await execGit(['rev-parse', '--show-toplevel'], canonical);
    if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
      throw new Error(`目录不是有效的 Git 仓库: ${canonical}`);
    }
    const repoRoot = resolveCanonicalPath(topRes.stdout.trim());

    // Re-check resolved git toplevel against allowedDirs so nested subdirectories cannot escape upward!
    if (config.writePolicy.mode !== 'full_access') {
      const allowed = getWorkspaceDirs(config);
      if (allowed.length > 0 && !isPathInAllowedDirs(repoRoot, allowed)) {
        throw new Error(`Git 仓库根目录越出工作区白名单: ${repoRoot}`);
      }
    }

    const headRes = await execGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
    if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
      throw new Error('当前 Git 仓库尚无初始提交 (HEAD)，请先执行一次初始 commit 后再创建 Worktree 沙盒');
    }

    const commonRes = await execGit(['rev-parse', '--git-common-dir'], repoRoot);
    const rawCommon = commonRes.stdout.trim() || '.git';
    const gitCommonDir = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(repoRoot, rawCommon);

    return {
      repoRoot,
      headCommit: headRes.stdout.trim(),
      gitCommonDir,
    };
  }

  private ensureWorktreeExcluded(gitCommonDir: string): void {
    const infoDir = path.join(gitCommonDir, 'info');
    const excludeFile = path.join(infoDir, 'exclude');
    fs.mkdirSync(infoDir, { recursive: true });
    let content = '';
    if (fs.existsSync(excludeFile)) {
      content = fs.readFileSync(excludeFile, 'utf8');
    }
    const lines = content.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes(`${WORKTREE_ROOT_DIRNAME}/`) && !lines.includes(WORKTREE_ROOT_DIRNAME)) {
      const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(
        excludeFile,
        `${content}${prefix}# AgentBridge isolated session worktrees\n${WORKTREE_ROOT_DIRNAME}/\n`,
        'utf8'
      );
    }
  }

  private async listExistingWorktreePaths(repoRoot: string): Promise<Set<string>> {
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

  private async pickUniqueBranchName(repoRoot: string, baseShort: string): Promise<string> {
    let candidate = `agentbridge/${baseShort}`;
    for (let i = 0; i < 10; i += 1) {
      const check = await execGit(['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`], repoRoot);
      if (check.exitCode !== 0) return candidate;
      candidate = `agentbridge/${baseShort}_${i + 2}`;
    }
    return `agentbridge/${baseShort}_${Date.now().toString(36).slice(-4)}`;
  }

  /**
   * Provisions an isolated Git Worktree sandbox for a session and points session.workspaceDir to it.
   */
  async provision(
    sessionId: string,
    opts: { baseRepoDir?: string; baseRef?: string } = {}
  ): Promise<{ session: Session; worktree: SessionWorktree }> {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');

    if (sess.worktree && sess.worktree.status === 'active' && fs.existsSync(sess.worktree.worktreePath)) {
      return { session: sess, worktree: sess.worktree };
    }

    const cfg = this.store.getConfig();
    const candidateDir = (opts.baseRepoDir || sess.workspaceDir || cfg.writePolicy.defaultWorkspace || '').trim();
    if (!candidateDir) throw new Error('未指定 Git 仓库目录');

    const { repoRoot, headCommit, gitCommonDir } = await this.resolveValidatedGitRepo(candidateDir);
    this.ensureWorktreeExcluded(gitCommonDir);

    const shortId = sanitizeShortId(sess.id);
    const wtRoot = path.join(repoRoot, WORKTREE_ROOT_DIRNAME);
    fs.mkdirSync(wtRoot, { recursive: true });

    const mounted = await this.listExistingWorktreePaths(repoRoot);
    let wtPath = path.join(wtRoot, shortId);
    let suffix = 1;
    while (mounted.has(resolveCanonicalPath(wtPath).toLowerCase()) || fs.existsSync(wtPath)) {
      suffix += 1;
      wtPath = path.join(wtRoot, `${shortId}_${suffix}`);
    }

    const baseRef = (opts.baseRef || '').trim() || headCommit;
    const baseCommitRes = await execGit(['rev-parse', '--verify', baseRef], repoRoot);
    if (baseCommitRes.exitCode !== 0 || !baseCommitRes.stdout.trim()) {
      throw new Error(`无效的基线引用 baseRef: ${baseRef}`);
    }
    const baseCommit = baseCommitRes.stdout.trim();
    const branchName = await this.pickUniqueBranchName(repoRoot, shortId);

    const addRes = await execGit(['worktree', 'add', '-b', branchName, wtPath, baseCommit], repoRoot, 30_000);
    if (addRes.exitCode !== 0) {
      throw new Error(`创建 Git Worktree 失败: ${addRes.stderr || addRes.stdout}`.trim());
    }

    const canonicalWtPath = resolveCanonicalPath(wtPath);
    const wt: SessionWorktree = {
      baseRepoDir: repoRoot,
      worktreePath: canonicalWtPath,
      branchName,
      baseCommit,
      status: 'active',
      createdAt: nowIso(),
    };

    sess.isolationMode = 'git_worktree';
    sess.worktree = wt;
    sess.workspaceDir = canonicalWtPath;
    sess.updatedAt = nowIso();

    this.store.transaction(() => {
      this.store.upsertSession(sess);
      this.store.upsertSessionWorktree(sess.id, wt);
    });

    invalidateGitCache(repoRoot);
    invalidateGitCache(canonicalWtPath);

    const tr = this.store.addTrace({
      level: 'info',
      sessionId: sess.id,
      messageId: null,
      senderId: 'worktree',
      targetId: branchName,
      summary: `已派生隔离 Worktree 沙盒: ${branchName} → ${canonicalWtPath}`,
    });
    this.sse.broadcast('trace', tr);
    this.sse.broadcast('worktree_updated', { sessionId: sess.id, worktree: wt });
    this.sse.broadcast('session_updated', sess);

    return { session: sess, worktree: wt };
  }

  /**
   * Computes branch + working-tree diff and performs a zero-pollution conflict dry-run using `git merge-tree`.
   */
  async getDiff(sessionId: string): Promise<WorktreeDiffResult> {
    const sess = this.store.getSession(sessionId);
    if (!sess || !sess.worktree) throw new Error('该会话未绑定 Git Worktree');
    const wt = sess.worktree;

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
        .map((line) => ({
          status: line.slice(0, 2).trim() || 'M',
          path: line.slice(3).trim(),
        }));

      if (aheadCount > 0) {
        const cNames = await execGit(['diff', '--name-status', `${wt.baseCommit}..HEAD`], wt.worktreePath);
        committedFiles = cNames.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [st, ...rest] = line.split('\t');
            return { status: (st || 'M').trim(), path: rest.join('\t').trim() };
          });
      }

      // Compute full diff from baseCommit to current working tree (includes both committed and staged/unstaged tracked changes)
      const [statRes, fullDiffRes] = await Promise.all([
        execGit(['diff', '--stat', wt.baseCommit], wt.worktreePath),
        execGit(['diff', '--unified=3', wt.baseCommit], wt.worktreePath),
      ]);
      stat = statRes.stdout.trim();
      diffText = fullDiffRes.stdout.slice(0, 60_000);
    } else {
      // Worktree dir removed, inspect branch directly if it still exists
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
        committedFiles = nameRes.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [st, ...rest] = line.split('\t');
            return { status: (st || 'M').trim(), path: rest.join('\t').trim() };
          });
      }
    }

    // Merge file lists uniquely
    const fileMap = new Map<string, WorktreeChangedFile>();
    for (const f of [...committedFiles, ...dirtyFiles]) {
      if (f.path) fileMap.set(f.path, f);
    }

    // Zero-pollution conflict pre-check via `git merge-tree --write-tree`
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
        // Legacy git < 2.38 fallback: 3-way read-only merge-tree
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
      sessionId: sess.id,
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

  /**
   * Explicitly merges a session's isolated Worktree branch back into its base repo.
   * Requires `confirmed: true`, refuses to clobber dirty base working trees, never pushes or resets.
   */
  async merge(
    sessionId: string,
    opts: {
      strategy?: WorktreeMergeStrategy;
      commitMessage?: string;
      cleanup?: boolean;
      confirmed?: boolean;
      autoCommitDirty?: boolean;
    } = {}
  ): Promise<WorktreeMergeResult> {
    if (!opts.confirmed) {
      throw new Error('合并 Worktree 到主仓库必须人工显式确认 (confirmed: true)');
    }
    const sess = this.store.getSession(sessionId);
    if (!sess || !sess.worktree) throw new Error('该会话未绑定 Git Worktree');
    const wt = sess.worktree;
    if (wt.status === 'merged') throw new Error('该 Worktree 已完成合并');

    // Re-validate repository safety boundary before any git mutation
    await this.resolveValidatedGitRepo(wt.baseRepoDir);

    const strategy: WorktreeMergeStrategy = opts.strategy || 'squash';
    const baseCleanRes = await execGit(['status', '--porcelain', '--untracked-files=no'], wt.baseRepoDir);
    if (baseCleanRes.stdout.trim()) {
      throw new Error('主仓库存在未提交的已跟踪文件改动，请先提交或暂存后再执行合并（安全策略禁止自动覆盖）');
    }

    // If worktree has uncommitted changes, commit them onto the isolated branch first
    if (fs.existsSync(wt.worktreePath) && opts.autoCommitDirty !== false) {
      const wtStatus = await execGit(['status', '--porcelain'], wt.worktreePath);
      if (wtStatus.stdout.trim()) {
        const addRes = await execGit(['add', '-A'], wt.worktreePath);
        if (addRes.exitCode !== 0) {
          throw new Error(`Worktree 暂存失败: ${addRes.stderr}`);
        }
        const msgText =
          (opts.commitMessage || '').trim() ||
          `feat(agentbridge): ${sess.title}\n\nSession: ${sess.id}\nCo-Authored-By: AgentBridge <noreply@agentbridge.local>\n`;
        const tmpFile = path.join(os.tmpdir(), `ab-wt-commit-${uid('msg')}.txt`);
        fs.writeFileSync(tmpFile, msgText, 'utf8');
        try {
          const ciRes = await execGit(['commit', '-F', tmpFile], wt.worktreePath);
          if (ciRes.exitCode !== 0) {
            throw new Error(`Worktree 自动提交失败: ${ciRes.stderr || ciRes.stdout}`);
          }
        } finally {
          try {
            fs.unlinkSync(tmpFile);
          } catch {}
        }
      }
    }

    // Re-run zero-pollution conflict check right before merging
    const preCheck = await this.getDiff(sessionId);
    if (preCheck.aheadCount === 0) {
      throw new Error('Worktree 分支相对于基线没有任何可合并的改动');
    }
    if (preCheck.hasConflicts) {
      throw new Error(`合并冲突预检未通过，已拦截合并：${preCheck.conflicts.slice(0, 3).join('; ')}`);
    }

    const finalCommitMsg =
      (opts.commitMessage || '').trim() ||
      `feat(agentbridge): ${sess.title}\n\nMerged from ${wt.branchName} (${strategy})\nSession: ${sess.id}\nCo-Authored-By: AgentBridge <noreply@agentbridge.local>\n`;

    let commitHash = '';
    if (strategy === 'squash') {
      const mRes = await execGit(['merge', '--squash', wt.branchName], wt.baseRepoDir, 30_000);
      if (mRes.exitCode !== 0) {
        await execGit(['merge', '--abort'], wt.baseRepoDir);
        throw new Error(`Squash 合并失败: ${mRes.stderr || mRes.stdout}`);
      }
      const tmpFile = path.join(os.tmpdir(), `ab-merge-msg-${uid('msg')}.txt`);
      fs.writeFileSync(tmpFile, finalCommitMsg, 'utf8');
      try {
        const cRes = await execGit(['commit', '-F', tmpFile], wt.baseRepoDir);
        if (cRes.exitCode !== 0) {
          throw new Error(`Squash 提交失败: ${cRes.stderr || cRes.stdout}`);
        }
      } finally {
        try {
          fs.unlinkSync(tmpFile);
        } catch {}
      }
      commitHash = (await execGit(['rev-parse', 'HEAD'], wt.baseRepoDir)).stdout.trim();
    } else if (strategy === 'ff_only') {
      const ffRes = await execGit(['merge', '--ff-only', wt.branchName], wt.baseRepoDir, 30_000);
      if (ffRes.exitCode !== 0) {
        throw new Error(`Fast-forward 合并失败（主分支已有新提交，请改用 squash 或 cherry_pick）: ${ffRes.stderr || ffRes.stdout}`);
      }
      commitHash = (await execGit(['rev-parse', 'HEAD'], wt.baseRepoDir)).stdout.trim();
    } else {
      const revsRes = await execGit(['rev-list', '--reverse', `${wt.baseCommit}..${wt.branchName}`], wt.baseRepoDir);
      const commits = revsRes.stdout.trim().split(/\r?\n/).filter(Boolean);
      if (commits.length === 0) throw new Error('无可 cherry-pick 的提交');
      const cpRes = await execGit(['cherry-pick', ...commits], wt.baseRepoDir, 30_000);
      if (cpRes.exitCode !== 0) {
        await execGit(['cherry-pick', '--abort'], wt.baseRepoDir);
        throw new Error(`Cherry-pick 合并冲突，已安全回退: ${cpRes.stderr || cpRes.stdout}`);
      }
      commitHash = (await execGit(['rev-parse', 'HEAD'], wt.baseRepoDir)).stdout.trim();
    }

    const latestVer = this.store.listVerificationRuns(sess.id, 1)[0];
    const delivery = this.store.addDeliveryRecord({
      sessionId: sess.id,
      kind: 'worktree_merge',
      repoDir: wt.baseRepoDir,
      branchName: wt.branchName,
      commitHash,
      prUrl: null,
      title: sess.title,
      verified: Boolean(latestVer?.ok),
      allowUnverified: !latestVer?.ok,
      files: preCheck.files.map((f) => f.path),
    });

    const updatedWt: SessionWorktree = { ...wt, status: 'merged' };
    sess.worktree = updatedWt;
    sess.updatedAt = nowIso();
    this.store.upsertSessionWorktree(sess.id, updatedWt);
    this.store.upsertSession(sess);

    let cleanedUp = false;
    if (opts.cleanup !== false) {
      await this.cleanupWorktreeOnDisk(wt, true);
      sess.workspaceDir = wt.baseRepoDir;
      sess.updatedAt = nowIso();
      this.store.upsertSession(sess);
      cleanedUp = true;
    }

    invalidateGitCache(wt.baseRepoDir);
    invalidateGitCache(wt.worktreePath);

    const tr = this.store.addTrace({
      level: 'info',
      sessionId: sess.id,
      messageId: null,
      senderId: 'worktree',
      targetId: commitHash.slice(0, 8),
      summary: `已通过 ${strategy} 合并 Worktree (${wt.branchName}) → ${commitHash.slice(0, 8)}`,
    });
    this.sse.broadcast('trace', tr);
    this.sse.broadcast('delivery_updated', delivery);
    this.sse.broadcast('worktree_updated', { sessionId: sess.id, worktree: updatedWt });
    this.sse.broadcast('session_updated', sess);

    return {
      ok: true,
      strategy,
      commitHash,
      branchName: wt.branchName,
      baseRepoDir: wt.baseRepoDir,
      cleanedUp,
      deliveryId: delivery.id,
      session: sess,
    };
  }

  private async cleanupWorktreeOnDisk(wt: SessionWorktree, deleteBranch: boolean): Promise<void> {
    if (fs.existsSync(wt.worktreePath)) {
      const rmRes = await execGit(['worktree', 'remove', '--force', wt.worktreePath], wt.baseRepoDir, 20_000);
      if (rmRes.exitCode !== 0 && fs.existsSync(wt.worktreePath)) {
        // Fallback cleanup if Windows briefly locked files before prune
        try {
          fs.rmSync(wt.worktreePath, { recursive: true, force: true });
        } catch {}
      }
    }
    await execGit(['worktree', 'prune'], wt.baseRepoDir);

    // Safety guard: ONLY delete temporary branches under `agentbridge/` prefix!
    if (deleteBranch && wt.branchName.startsWith('agentbridge/')) {
      await execGit(['branch', '-D', wt.branchName], wt.baseRepoDir);
    }
  }

  /**
   * Removes/abandons a session's Git Worktree sandbox and restores session.workspaceDir to baseRepoDir.
   */
  async remove(
    sessionId: string,
    opts: { deleteBranch?: boolean; status?: 'abandoned' | 'removed' } = {}
  ): Promise<{ session: Session; worktree: SessionWorktree }> {
    const sess = this.store.getSession(sessionId);
    if (!sess || !sess.worktree) throw new Error('该会话未绑定 Git Worktree');
    const wt = sess.worktree;

    await this.cleanupWorktreeOnDisk(wt, Boolean(opts.deleteBranch));

    const nextStatus: SessionWorktree['status'] =
      wt.status === 'merged' ? 'merged' : opts.status || 'removed';
    const updatedWt: SessionWorktree = { ...wt, status: nextStatus };

    sess.worktree = updatedWt;
    if (sess.workspaceDir.toLowerCase() === wt.worktreePath.toLowerCase()) {
      sess.workspaceDir = wt.baseRepoDir;
    }
    sess.updatedAt = nowIso();
    this.store.upsertSessionWorktree(sess.id, updatedWt);
    this.store.upsertSession(sess);

    invalidateGitCache(wt.baseRepoDir);
    invalidateGitCache(wt.worktreePath);

    const tr = this.store.addTrace({
      level: 'info',
      sessionId: sess.id,
      messageId: null,
      senderId: 'worktree',
      targetId: wt.branchName,
      summary: `已清理隔离 Worktree (${wt.branchName}, status=${nextStatus})`,
    });
    this.sse.broadcast('trace', tr);
    this.sse.broadcast('worktree_updated', { sessionId: sess.id, worktree: updatedWt });
    this.sse.broadcast('session_updated', sess);

    return { session: sess, worktree: updatedWt };
  }

  /**
   * Scans `.agentbridge-worktrees/*` under a validated Git repository and identifies
   * orphaned worktree directories that are no longer referenced by any active session.
   * When `apply: true`, safely removes orphaned directories and runs `git worktree prune`.
   */
  async pruneOrphanWorktrees(
    repoDir: string,
    opts: { apply?: boolean } = {}
  ): Promise<{
    repoRoot: string;
    worktreeRoot: string;
    scanned: number;
    orphans: Array<{ name: string; path: string; removed: boolean }>;
    removedCount: number;
  }> {
    const { repoRoot } = await this.resolveValidatedGitRepo(repoDir);
    const worktreeRoot = path.join(repoRoot, WORKTREE_ROOT_DIRNAME);
    if (!fs.existsSync(worktreeRoot) || !fs.statSync(worktreeRoot).isDirectory()) {
      return { repoRoot, worktreeRoot, scanned: 0, orphans: [], removedCount: 0 };
    }

    const activePaths = new Set(
      this.store
        .listSessions()
        .filter((s) => s.worktree && s.worktree.status === 'active')
        .map((s) => resolveCanonicalPath(s.worktree!.worktreePath).toLowerCase())
    );

    const entries = fs.readdirSync(worktreeRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    const orphans: Array<{ name: string; path: string; removed: boolean }> = [];
    let removedCount = 0;

    for (const entry of entries) {
      const fullPath = path.join(worktreeRoot, entry.name);
      const canonical = resolveCanonicalPath(fullPath).toLowerCase();
      if (activePaths.has(canonical)) continue;

      let removed = false;
      if (opts.apply) {
        const rmRes = await execGit(['worktree', 'remove', '--force', fullPath], repoRoot, 20_000);
        if (rmRes.exitCode !== 0 && fs.existsSync(fullPath)) {
          try {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } catch {}
        }
        removed = !fs.existsSync(fullPath);
        if (removed) removedCount += 1;
      }
      orphans.push({ name: entry.name, path: fullPath, removed });
    }

    if (opts.apply && removedCount > 0) {
      await execGit(['worktree', 'prune'], repoRoot);
      const tr = this.store.addTrace({
        level: 'info',
        sessionId: null,
        messageId: null,
        senderId: 'worktree',
        targetId: repoRoot,
        summary: `已清理 ${removedCount} 个孤儿 Worktree 目录`,
      });
      this.sse.broadcast('trace', tr);
    }

    return {
      repoRoot,
      worktreeRoot,
      scanned: entries.length,
      orphans,
      removedCount,
    };
  }
}

import fs from 'node:fs';
import path from 'node:path';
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
import {
  commitWithMessageFile,
  computeWorktreeDiff,
  execGit,
  listExistingWorktreePaths,
  type WorktreeChangedFile,
  type WorktreeDiffResult,
} from './worktree-diff.js';

export type { WorktreeChangedFile, WorktreeDiffResult };

const WORKTREE_ROOT_DIRNAME = '.agentbridge-worktrees';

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

function sanitizeShortId(sessionId: string): string {
  const clean = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
  if (!clean) return uid('wt').slice(0, 12);
  return clean.length > 16 ? `s_${clean.slice(-12)}` : clean;
}

export class WorktreeManager {
  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker
  ) {}

  async resolveValidatedGitRepo(targetDir: string): Promise<{ repoRoot: string; headCommit: string; gitCommonDir: string }> {
    const trimmed = String(targetDir || '').trim();
    if (!trimmed || hasSuspiciousWindowsPrefix(trimmed)) throw new Error('无效的仓库路径');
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
    if (topRes.exitCode !== 0 || !topRes.stdout.trim()) throw new Error(`目录不是有效的 Git 仓库: ${canonical}`);
    const repoRoot = resolveCanonicalPath(topRes.stdout.trim());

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
    return { repoRoot, headCommit: headRes.stdout.trim(), gitCommonDir };
  }

  private ensureWorktreeExcluded(gitCommonDir: string): void {
    const infoDir = path.join(gitCommonDir, 'info');
    const excludeFile = path.join(infoDir, 'exclude');
    fs.mkdirSync(infoDir, { recursive: true });
    const content = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    const lines = content.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes(`${WORKTREE_ROOT_DIRNAME}/`) && !lines.includes(WORKTREE_ROOT_DIRNAME)) {
      const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(excludeFile, `${content}${prefix}# AgentBridge isolated session worktrees\n${WORKTREE_ROOT_DIRNAME}/\n`, 'utf8');
    }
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

    const mounted = await listExistingWorktreePaths(repoRoot);
    let wtPath = path.join(wtRoot, shortId);
    let suffix = 1;
    while (mounted.has(resolveCanonicalPath(wtPath).toLowerCase()) || fs.existsSync(wtPath)) {
      suffix += 1;
      wtPath = path.join(wtRoot, `${shortId}_${suffix}`);
    }

    const baseRef = (opts.baseRef || '').trim() || headCommit;
    const baseCommitRes = await execGit(['rev-parse', '--verify', baseRef], repoRoot);
    if (baseCommitRes.exitCode !== 0 || !baseCommitRes.stdout.trim()) throw new Error(`无效的基线引用 baseRef: ${baseRef}`);
    const baseCommit = baseCommitRes.stdout.trim();
    const branchName = await this.pickUniqueBranchName(repoRoot, shortId);

    const addRes = await execGit(['worktree', 'add', '-b', branchName, wtPath, baseCommit], repoRoot, 30_000);
    if (addRes.exitCode !== 0) throw new Error(`创建 Git Worktree 失败: ${addRes.stderr || addRes.stdout}`.trim());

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

  async getDiff(sessionId: string): Promise<WorktreeDiffResult> {
    const sess = this.store.getSession(sessionId);
    if (!sess || !sess.worktree) throw new Error('该会话未绑定 Git Worktree');
    return computeWorktreeDiff(sess.id, sess.worktree);
  }

  async merge(
    sessionId: string,
    opts: { strategy?: WorktreeMergeStrategy; commitMessage?: string; cleanup?: boolean; confirmed?: boolean; autoCommitDirty?: boolean } = {}
  ): Promise<WorktreeMergeResult> {
    if (!opts.confirmed) throw new Error('合并 Worktree 到主仓库必须人工显式确认 (confirmed: true)');
    const sess = this.store.getSession(sessionId);
    if (!sess || !sess.worktree) throw new Error('该会话未绑定 Git Worktree');
    const wt = sess.worktree;
    if (wt.status === 'merged') throw new Error('该 Worktree 已完成合并');

    await this.resolveValidatedGitRepo(wt.baseRepoDir);
    const strategy: WorktreeMergeStrategy = opts.strategy || 'squash';
    const baseCleanRes = await execGit(['status', '--porcelain', '--untracked-files=no'], wt.baseRepoDir);
    if (baseCleanRes.stdout.trim()) {
      throw new Error('主仓库存在未提交的已跟踪文件改动，请先提交或暂存后再执行合并（安全策略禁止自动覆盖）');
    }

    if (fs.existsSync(wt.worktreePath) && opts.autoCommitDirty !== false) {
      const wtStatus = await execGit(['status', '--porcelain'], wt.worktreePath);
      if (wtStatus.stdout.trim()) {
        const addRes = await execGit(['add', '-A'], wt.worktreePath);
        if (addRes.exitCode !== 0) throw new Error(`Worktree 暂存失败: ${addRes.stderr}`);
        const msgText = (opts.commitMessage || '').trim() || `feat(agentbridge): ${sess.title}\n\nSession: ${sess.id}\nCo-Authored-By: AgentBridge <noreply@agentbridge.local>\n`;
        await commitWithMessageFile(wt.worktreePath, msgText, 'Worktree 自动提交失败');
      }
    }

    const preCheck = await this.getDiff(sessionId);
    if (preCheck.aheadCount === 0) throw new Error('Worktree 分支相对于基线没有任何可合并的改动');
    if (preCheck.hasConflicts) throw new Error(`合并冲突预检未通过，已拦截合并：${preCheck.conflicts.slice(0, 3).join('; ')}`);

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
      await commitWithMessageFile(wt.baseRepoDir, finalCommitMsg, 'Squash 提交失败');
      commitHash = (await execGit(['rev-parse', 'HEAD'], wt.baseRepoDir)).stdout.trim();
    } else if (strategy === 'ff_only') {
      const ffRes = await execGit(['merge', '--ff-only', wt.branchName], wt.baseRepoDir, 30_000);
      if (ffRes.exitCode !== 0) throw new Error(`Fast-forward 合并失败（主分支已有新提交，请改用 squash 或 cherry_pick）: ${ffRes.stderr || ffRes.stdout}`);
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
    return { ok: true, strategy, commitHash, branchName: wt.branchName, baseRepoDir: wt.baseRepoDir, cleanedUp, deliveryId: delivery.id, session: sess };
  }

  private async cleanupWorktreeOnDisk(wt: SessionWorktree, deleteBranch: boolean): Promise<void> {
    if (fs.existsSync(wt.worktreePath)) {
      const rmRes = await execGit(['worktree', 'remove', '--force', wt.worktreePath], wt.baseRepoDir, 20_000);
      if (rmRes.exitCode !== 0 && fs.existsSync(wt.worktreePath)) {
        try { fs.rmSync(wt.worktreePath, { recursive: true, force: true }); } catch {}
      }
    }
    await execGit(['worktree', 'prune'], wt.baseRepoDir);
    if (deleteBranch && wt.branchName.startsWith('agentbridge/')) {
      await execGit(['branch', '-D', wt.branchName], wt.baseRepoDir);
    }
  }

  async remove(
    sessionId: string,
    opts: { deleteBranch?: boolean; status?: 'abandoned' | 'removed' } = {}
  ): Promise<{ session: Session; worktree: SessionWorktree }> {
    const sess = this.store.getSession(sessionId);
    if (!sess || !sess.worktree) throw new Error('该会话未绑定 Git Worktree');
    const wt = sess.worktree;
    await this.cleanupWorktreeOnDisk(wt, Boolean(opts.deleteBranch));

    const nextStatus: SessionWorktree['status'] = wt.status === 'merged' ? 'merged' : opts.status || 'removed';
    const updatedWt: SessionWorktree = { ...wt, status: nextStatus };
    sess.worktree = updatedWt;
    if (sess.workspaceDir.toLowerCase() === wt.worktreePath.toLowerCase()) sess.workspaceDir = wt.baseRepoDir;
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

  async pruneOrphanWorktrees(
    repoDir: string,
    opts: { apply?: boolean } = {}
  ): Promise<{ repoRoot: string; worktreeRoot: string; scanned: number; orphans: Array<{ name: string; path: string; removed: boolean }>; removedCount: number }> {
    const { repoRoot } = await this.resolveValidatedGitRepo(repoDir);
    const worktreeRoot = path.join(repoRoot, WORKTREE_ROOT_DIRNAME);
    if (!fs.existsSync(worktreeRoot) || !fs.statSync(worktreeRoot).isDirectory()) {
      return { repoRoot, worktreeRoot, scanned: 0, orphans: [], removedCount: 0 };
    }
    const activePaths = new Set(
      this.store.listSessions().filter((s) => s.worktree?.status === 'active').map((s) => resolveCanonicalPath(s.worktree!.worktreePath).toLowerCase())
    );
    const entries = fs.readdirSync(worktreeRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    const orphans: Array<{ name: string; path: string; removed: boolean }> = [];
    let removedCount = 0;

    for (const entry of entries) {
      const fullPath = path.join(worktreeRoot, entry.name);
      if (activePaths.has(resolveCanonicalPath(fullPath).toLowerCase())) continue;
      let removed = false;
      if (opts.apply) {
        const rmRes = await execGit(['worktree', 'remove', '--force', fullPath], repoRoot, 20_000);
        if (rmRes.exitCode !== 0 && fs.existsSync(fullPath)) {
          try { fs.rmSync(fullPath, { recursive: true, force: true }); } catch {}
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
    return { repoRoot, worktreeRoot, scanned: entries.length, orphans, removedCount };
  }
}

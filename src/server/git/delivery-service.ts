import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DeliveryRecord, Session, VerificationRun } from '../../shared/schemas.js';
import { buildSessionDigest } from '../orchestrator/digest-adr.js';
import { resolveCanonicalPath } from '../security/path-guard.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { uid } from '../utils/ids.js';
import { invalidateGitCache } from './git-context.js';
import type { WorktreeManager } from './worktree-manager.js';

const execFileAsync = promisify(execFile);

export interface DeliveryChangedFile {
  status: string;
  path: string;
}

export interface DeliveryPreviewResult {
  sessionId: string;
  repoDir: string;
  branchName: string;
  isWorktree: boolean;
  verified: boolean;
  latestVerification: {
    id: string;
    command: string;
    exitCode: number;
    ok: boolean;
    durationMs: number;
    at: string;
  } | null;
  changedFiles: DeliveryChangedFile[];
  diffStat: string;
  suggestedCommitMessage: string;
  suggestedPrTitle: string;
  suggestedPrBody: string;
  adrPath: string | null;
}

export interface DeliveryCommitResult {
  ok: true;
  commitHash: string;
  branchName: string;
  repoDir: string;
  filesCommitted: string[];
  message: string;
  verified: boolean;
  allowUnverified: boolean;
  delivery: DeliveryRecord;
}

export interface DeliveryPrDraftResult {
  ok: true;
  prUrl: string;
  branchName: string;
  title: string;
  delivery: DeliveryRecord;
}

async function execBin(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs = 25_000
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        AGENTBRIDGE_INTERNAL: '1',
      },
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

function inferConventionalPrefix(sess: Session): string {
  const text = `${sess.title} ${sess.goal}`.toLowerCase();
  if (/修复|fix|bug|故障|巡检|报错|异常/.test(text)) return 'fix';
  if (/重构|refactor|解耦|拆解|瘦身/.test(text)) return 'refactor';
  if (/测试|test|e2e|回归/.test(text)) return 'test';
  if (/文档|adr|readme|docs/.test(text)) return 'docs';
  if (/样式|ui|美化|主题|polish/.test(text)) return 'style';
  return 'feat';
}

function sanitizeScope(repoDir: string): string {
  const base = path.basename(repoDir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return base || 'agentbridge';
}

export class DeliveryService {
  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker,
    private readonly worktrees: WorktreeManager
  ) {}

  private async resolveSessionRepo(sess: Session): Promise<{ repoDir: string; branchName: string; isWorktree: boolean }> {
    const cfg = this.store.getConfig();
    const isWorktree = Boolean(sess.worktree && sess.worktree.status === 'active' && fs.existsSync(sess.worktree.worktreePath));
    const targetDir = isWorktree
      ? sess.worktree!.worktreePath
      : (sess.workspaceDir || cfg.writePolicy.defaultWorkspace || '').trim();
    if (!targetDir) {
      throw new Error('当前会话未绑定有效的工作区路径');
    }
    const { repoRoot } = await this.worktrees.resolveValidatedGitRepo(targetDir);
    const effectiveDir = isWorktree ? resolveCanonicalPath(sess.worktree!.worktreePath) : repoRoot;
    const branchRes = await execBin('git', ['branch', '--show-current'], effectiveDir);
    const branchName = branchRes.stdout.trim() || sess.worktree?.branchName || 'HEAD';
    return { repoDir: effectiveDir, branchName, isWorktree };
  }

  private getLatestVerification(sessionId: string): VerificationRun | null {
    const runs = this.store.listVerificationRuns(sessionId, 5);
    return runs.length > 0 ? runs[runs.length - 1]! : null;
  }

  private findSessionAdrPath(sessionId: string): string | null {
    const proposals = this.store.listWriteProposals({ sessionId, limit: 50 });
    const adr = proposals.find((p) => /ADR-.*\.md$/i.test(p.targetPath));
    return adr ? adr.targetPath : null;
  }

  private async getChangedFiles(repoDir: string, baseCommit?: string | null): Promise<{ files: DeliveryChangedFile[]; diffStat: string }> {
    const statusRes = await execBin('git', ['status', '--porcelain'], repoDir);
    const dirty: DeliveryChangedFile[] = statusRes.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => ({
        status: line.slice(0, 2).trim() || 'M',
        path: line.slice(3).trim().replace(/^"|"$/g, ''),
      }));

    const statArgs = baseCommit ? ['diff', '--stat', baseCommit] : ['diff', '--stat'];
    const [statRes, stagedStatRes] = await Promise.all([
      execBin('git', statArgs, repoDir),
      baseCommit ? Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }) : execBin('git', ['diff', '--cached', '--stat'], repoDir),
    ]);
    const diffStat = [stagedStatRes.stdout.trim(), statRes.stdout.trim()].filter(Boolean).join('\n').trim();
    return { files: dirty, diffStat };
  }

  /**
   * Read-only preview of Conventional Commit message, changed files, verification status, and PR draft body.
   */
  async preview(sessionId: string): Promise<DeliveryPreviewResult> {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');

    const { repoDir, branchName, isWorktree } = await this.resolveSessionRepo(sess);
    const digest = sess.digest ?? buildSessionDigest(this.store, sess);
    const latestVer = this.getLatestVerification(sess.id);
    const verified = Boolean(latestVer?.ok);
    const adrPath = this.findSessionAdrPath(sess.id);
    const { files, diffStat } = await this.getChangedFiles(repoDir, isWorktree ? sess.worktree?.baseCommit : null);

    const prefix = inferConventionalPrefix(sess);
    const scope = sanitizeScope(isWorktree ? sess.worktree!.baseRepoDir : repoDir);
    const cleanTitle = (sess.title || '多 Agent 协作交付').replace(/[\r\n]+/g, ' ').trim().slice(0, 72);
    const subject = `${prefix}(${scope}): ${cleanTitle}`;

    const participants = (digest.participants.length > 0 ? digest.participants : sess.participants)
      .map((p) => `@${p}`)
      .join(', ');

    const commitLines = [
      subject,
      '',
      `Session: ${sess.id} (${sess.debatePreset}, ${sess.currentRound}/${sess.maxRounds} rounds)`,
      `Agents: ${participants}`,
    ];
    if (latestVer) {
      commitLines.push(
        `Verification: ${latestVer.ok ? 'PASS' : `FAIL (exit ${latestVer.exitCode})`} — \`${latestVer.command}\` (${latestVer.durationMs}ms)`
      );
    }
    if (digest.consensus.length > 0) {
      commitLines.push('', 'Summary:');
      for (const c of digest.consensus.slice(0, 3)) {
        commitLines.push(`- ${c}`);
      }
    }
    commitLines.push('', 'Co-Authored-By: AgentBridge <noreply@agentbridge.local>');

    const prBodyLines = [
      '## 背景与目标',
      sess.goal || sess.title || '（未填写）',
      '',
      '## 核心变更文件',
      diffStat
        ? `\`\`\`text\n${diffStat}\n\`\`\``
        : files.length > 0
          ? files.map((f) => `- \`[${f.status}]\` \`${f.path}\``).join('\n')
          : '- （当前工作树无未提交改动）',
      '',
      '## 验证门禁证据',
      latestVer
        ? `- 命令：\`${latestVer.command}\`\n- 结果：${latestVer.ok ? '✅ PASS (exit 0)' : `❌ FAIL (exit ${latestVer.exitCode})`}\n- 耗时：${latestVer.durationMs}ms\n- 时间：${latestVer.at}`
        : '- 尚未运行验证门禁',
      '',
      '## 关键共识与风险权衡',
      ...(digest.consensus.length > 0 ? digest.consensus.map((c) => `- **共识**：${c}`) : ['- 见会话讨论记录']),
      ...(digest.openDivergences.length > 0 ? digest.openDivergences.map((d) => `- **风险/权衡**：${d}`) : []),
    ];
    if (adrPath) {
      prBodyLines.push('', '## 关联 ADR', `- \`${adrPath}\``);
    }
    prBodyLines.push('', `> 由 AgentBridge 会话 \`${sess.id}\` 自动生成（参与 Agent：${participants}）`);

    return {
      sessionId: sess.id,
      repoDir,
      branchName,
      isWorktree,
      verified,
      latestVerification: latestVer
        ? {
            id: latestVer.id,
            command: latestVer.command,
            exitCode: latestVer.exitCode,
            ok: latestVer.ok,
            durationMs: latestVer.durationMs,
            at: latestVer.at,
          }
        : null,
      changedFiles: files,
      diffStat,
      suggestedCommitMessage: commitLines.join('\n'),
      suggestedPrTitle: subject,
      suggestedPrBody: prBodyLines.join('\n'),
      adrPath,
    };
  }

  /**
   * Executes a gated Conventional Commit in the session's Git repo / Worktree.
   */
  async commit(
    sessionId: string,
    opts: {
      message?: string;
      files?: string[];
      allowUnverified?: boolean;
    } = {}
  ): Promise<DeliveryCommitResult> {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');

    const latestVer = this.getLatestVerification(sess.id);
    const verified = Boolean(latestVer?.ok);
    const allowUnverified = Boolean(opts.allowUnverified);

    if (!verified && !allowUnverified) {
      throw new Error('交付门禁阻断：最新一次验证门禁未通过或尚未运行（如需跳过验证请显式传 allowUnverified: true）');
    }

    if (!verified && allowUnverified) {
      const tr = this.store.addTrace({
        level: 'warn',
        sessionId: sess.id,
        messageId: null,
        senderId: 'delivery',
        targetId: null,
        summary: '审计告警：操作员显式跳过绿灯验证门禁执行 Git 提交 (allowUnverified=true)',
      });
      this.sse.broadcast('trace', tr);
      const beh = this.store.addBehavior({
        agentId: 'you',
        action: 'deliver_commit_unverified',
        channelId: sess.channelId,
        sessionId: sess.id,
        targetId: null,
        level: 'warn',
        detail: `会话「${sess.title}」在未验绿状态下人工确认提交`,
        meta: null,
      });
      this.sse.broadcast('behavior', beh);
    }

    const previewData = await this.preview(sessionId);
    const { repoDir, branchName } = previewData;

    const requestedFiles = Array.isArray(opts.files)
      ? opts.files.map((f) => String(f || '').trim()).filter(Boolean)
      : [];

    if (requestedFiles.length > 0) {
      // Strictly validate each relative file path stays inside repoDir
      for (const rel of requestedFiles) {
        if (path.isAbsolute(rel) || rel.includes('..') || rel.startsWith('-')) {
          throw new Error(`非法提交文件路径: ${rel}`);
        }
      }
      const addRes = await execBin('git', ['add', '--', ...requestedFiles], repoDir);
      if (addRes.exitCode !== 0) {
        throw new Error(`git add 失败: ${addRes.stderr || addRes.stdout}`);
      }
    } else {
      const addRes = await execBin('git', ['add', '-A'], repoDir);
      if (addRes.exitCode !== 0) {
        throw new Error(`git add 失败: ${addRes.stderr || addRes.stdout}`);
      }
    }

    const stagedRes = await execBin('git', ['diff', '--cached', '--name-only'], repoDir);
    const filesCommitted = stagedRes.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (filesCommitted.length === 0) {
      throw new Error('暂存区没有可提交的文件变更');
    }

    let message = (opts.message || '').trim() || previewData.suggestedCommitMessage;
    if (!/Co-Authored-By:\s*AgentBridge/i.test(message)) {
      message = `${message}\n\nCo-Authored-By: AgentBridge <noreply@agentbridge.local>`;
    }

    const tmpFile = path.join(os.tmpdir(), `ab-deliver-commit-${uid('msg')}.txt`);
    fs.writeFileSync(tmpFile, `${message}\n`, 'utf8');
    try {
      const ciRes = await execBin('git', ['commit', '-F', tmpFile], repoDir, 30_000);
      if (ciRes.exitCode !== 0) {
        throw new Error(`git commit 失败: ${ciRes.stderr || ciRes.stdout}`);
      }
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {}
    }

    const hashRes = await execBin('git', ['rev-parse', 'HEAD'], repoDir);
    const commitHash = hashRes.stdout.trim();
    invalidateGitCache(repoDir);

    const delivery = this.store.addDeliveryRecord({
      sessionId: sess.id,
      kind: 'commit',
      repoDir,
      branchName,
      commitHash,
      prUrl: null,
      title: message.split(/\r?\n/)[0] || sess.title,
      verified,
      allowUnverified,
      files: filesCommitted,
    });

    const tr = this.store.addTrace({
      level: 'info',
      sessionId: sess.id,
      messageId: null,
      senderId: 'delivery',
      targetId: commitHash.slice(0, 8),
      summary: `绿灯交付提交完成: ${branchName}@${commitHash.slice(0, 8)} (${filesCommitted.length} 个文件)`,
    });
    this.sse.broadcast('trace', tr);
    this.sse.broadcast('delivery_updated', delivery);

    return {
      ok: true,
      commitHash,
      branchName,
      repoDir,
      filesCommitted,
      message,
      verified,
      allowUnverified,
      delivery,
    };
  }

  /**
   * Optional Draft PR creation via `gh` CLI. Strictly requires explicit human confirmation (`confirmed: true`)
   * and refuses to push main/master directly.
   */
  async createPrDraft(
    sessionId: string,
    opts: {
      title?: string;
      body?: string;
      baseBranch?: string;
      allowUnverified?: boolean;
      confirmed?: boolean;
    } = {}
  ): Promise<DeliveryPrDraftResult> {
    if (!opts.confirmed) {
      throw new Error('推送分支并创建 Draft PR 必须由操作员显式确认 (confirmed: true)');
    }
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new Error('会话不存在');

    const previewData = await this.preview(sessionId);
    if (!previewData.verified && !opts.allowUnverified) {
      throw new Error('交付门禁阻断：最新一次验证未通过，无法创建 PR 草稿');
    }

    const { repoDir, branchName } = previewData;
    if (!branchName || branchName === 'HEAD' || branchName === 'main' || branchName === 'master') {
      throw new Error(`安全护栏禁止直接推送保护分支 (${branchName || 'detached HEAD'})，请先在隔离 Worktree 或特性分支上提交`);
    }

    // Verify gh CLI is installed and authenticated
    const ghAuth = await execBin('gh', ['auth', 'status'], repoDir, 10_000);
    if (ghAuth.exitCode !== 0) {
      throw new Error(`本机 gh CLI 未安装或未登录，无法自动创建 PR 草稿: ${(ghAuth.stderr || ghAuth.stdout).slice(0, 200)}`);
    }

    const pushRes = await execBin('git', ['push', '-u', 'origin', branchName], repoDir, 45_000);
    if (pushRes.exitCode !== 0) {
      throw new Error(`git push 失败: ${pushRes.stderr || pushRes.stdout}`);
    }

    const title = (opts.title || '').trim() || previewData.suggestedPrTitle;
    const body = (opts.body || '').trim() || previewData.suggestedPrBody;
    const tmpBody = path.join(os.tmpdir(), `ab-pr-body-${uid('md')}.md`);
    fs.writeFileSync(tmpBody, body, 'utf8');

    let prUrl = '';
    try {
      const ghArgs = ['pr', 'create', '--draft', '--title', title, '--body-file', tmpBody];
      if (opts.baseBranch?.trim()) {
        ghArgs.push('--base', opts.baseBranch.trim());
      }
      const prRes = await execBin('gh', ghArgs, repoDir, 30_000);
      if (prRes.exitCode !== 0) {
        throw new Error(`gh pr create 失败: ${prRes.stderr || prRes.stdout}`);
      }
      const urlMatch = `${prRes.stdout}\n${prRes.stderr}`.match(/https?:\/\/\S+/);
      prUrl = urlMatch ? urlMatch[0] : prRes.stdout.trim();
    } finally {
      try {
        fs.unlinkSync(tmpBody);
      } catch {}
    }

    const delivery = this.store.addDeliveryRecord({
      sessionId: sess.id,
      kind: 'pr_draft',
      repoDir,
      branchName,
      commitHash: null,
      prUrl,
      title,
      verified: previewData.verified,
      allowUnverified: Boolean(opts.allowUnverified),
      files: previewData.changedFiles.map((f) => f.path),
    });

    const tr = this.store.addTrace({
      level: 'info',
      sessionId: sess.id,
      messageId: null,
      senderId: 'delivery',
      targetId: branchName,
      summary: `已创建 Draft PR: ${prUrl}`,
    });
    this.sse.broadcast('trace', tr);
    this.sse.broadcast('delivery_updated', delivery);

    return {
      ok: true,
      prUrl,
      branchName,
      title,
      delivery,
    };
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WriteProposal, WriteProposalKind } from '../../shared/schemas.js';
import { invalidateGitCache } from '../git/git-context.js';
import {
  assertValidAbsolutePath,
  isPathInAllowedDirs,
  isProtectedSystemOrSecretPath,
} from '../security/path-guard.js';
import { evaluateWriteAccess, getWorkspaceDirs } from '../security/policy.js';
import { safeWebhookPost } from '../security/ssrf.js';
import { dispatchApprovalRequiredWebhook } from '../control-plane/chatops-approvals.js';
import type { SseBroker } from '../sse/broker.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, sha256, uid } from '../utils/ids.js';
import {
  applySearchReplacePatch,
  applyUnifiedDiffPatch,
  computeUnifiedDiff,
} from './patch-engine.js';

export interface ProposeWriteInput {
  targetPath: string;
  content?: string;
  sourcePath?: string | null;
  kind?: WriteProposalKind;
  mode?: 'overwrite' | 'append' | 'search_replace' | 'unified_diff';
  reason?: string;
  requestedBy?: string;
  sessionId?: string | null;
  messageId?: string | null;
}

export class WriteService {
  private readonly proposalLocks = new Set<string>();

  constructor(
    private readonly store: AgentBridgeStore,
    private readonly sse: SseBroker,
    private readonly publicBaseUrl: () => string
  ) {}

  private resolveKind(input: ProposeWriteInput): WriteProposalKind {
    if (input.sourcePath) return 'copy';
    if (input.kind) return input.kind;
    if (input.mode === 'append') return 'append';
    if (input.mode === 'search_replace') return 'patch_search_replace';
    if (input.mode === 'unified_diff') return 'patch_unified';
    return 'overwrite';
  }

  private computeTargetResult(
    canonicalTarget: string,
    kind: WriteProposalKind,
    payloadText: string
  ): { oldText: string | null; nextText: string } {
    const exists = fs.existsSync(canonicalTarget);
    const oldText = exists ? fs.readFileSync(canonicalTarget, 'utf8') : null;

    if (kind === 'patch_search_replace') {
      if (oldText === null) {
        throw new Error(`局部补丁目标文件不存在: ${canonicalTarget}`);
      }
      return { oldText, nextText: applySearchReplacePatch(oldText, payloadText) };
    }
    if (kind === 'patch_unified') {
      if (oldText === null) {
        throw new Error(`Unified Diff 目标文件不存在: ${canonicalTarget}`);
      }
      return { oldText, nextText: applyUnifiedDiffPatch(oldText, payloadText) };
    }
    if (kind === 'append') {
      return { oldText, nextText: oldText !== null ? `${oldText}${payloadText}` : payloadText };
    }
    return { oldText, nextText: payloadText };
  }

  propose(input: ProposeWriteInput): WriteProposal {
    const canonicalTarget = assertValidAbsolutePath(input.targetPath, 'targetPath');
    const kind = this.resolveKind(input);
    const config = this.store.getConfig();
    const session = input.sessionId ? this.store.getSession(input.sessionId) : null;

    let canonicalSource: string | null = null;
    if (kind === 'copy') {
      canonicalSource = assertValidAbsolutePath(String(input.sourcePath || ''), 'sourcePath');
      if (isProtectedSystemOrSecretPath(canonicalSource)) {
        throw new Error(`禁止复制系统或敏感路径文件: ${canonicalSource}`);
      }
      const allowedSrc = getWorkspaceDirs(config, session?.workspaceDir);
      if (config.writePolicy.mode !== 'full_access' && allowedSrc.length > 0 && !isPathInAllowedDirs(canonicalSource, allowedSrc)) {
        throw new Error(`sourcePath 不在允许的工作区白名单内: ${canonicalSource}`);
      }
      if (!fs.existsSync(canonicalSource) || !fs.statSync(canonicalSource).isFile()) {
        throw new Error(`源文件不存在: ${canonicalSource}`);
      }
    }

    const content = kind === 'copy' ? '' : String(input.content ?? '');
    const contentBlobId = kind === 'copy' ? null : this.store.blobs.writeTextBlob(content, 'wr');
    const existsBefore = fs.existsSync(canonicalTarget);

    let diff = null;
    let sizeBytes = 0;
    if (kind === 'copy' && canonicalSource) {
      sizeBytes = fs.statSync(canonicalSource).size;
    } else {
      sizeBytes = Buffer.byteLength(content, 'utf8');
      try {
        const { oldText, nextText } = this.computeTargetResult(canonicalTarget, kind, content);
        diff = computeUnifiedDiff(oldText, nextText, { filePath: canonicalTarget });
      } catch (err) {
        if (kind === 'patch_search_replace' || kind === 'patch_unified') {
          this.store.blobs.deleteBlob(contentBlobId);
          throw err;
        }
        diff = {
          isNewFile: !existsBefore,
          added: 0,
          removed: 0,
          hunks: 0,
          truncated: false,
          diffText: `(无法预生成 Diff: ${err instanceof Error ? err.message : String(err)})`,
        };
      }
    }

    const proposal: WriteProposal = {
      id: uid('wr'),
      sessionId: input.sessionId ?? null,
      messageId: input.messageId ?? null,
      requestedBy: String(input.requestedBy || 'gemini').toLowerCase(),
      targetPath: canonicalTarget,
      sourcePath: canonicalSource,
      kind,
      status: 'pending',
      sizeBytes,
      bytesWritten: 0,
      existsBefore,
      preWriteSha256: null,
      postWriteSha256: null,
      backupBlobId: null,
      contentBlobId,
      preview: canonicalSource ? `[复制本地文件] ${canonicalSource}` : content.slice(0, 600),
      diff,
      reason: String(input.reason || 'Agent 请求写入本地文件').trim().slice(0, 400),
      rejectReason: null,
      error: null,
      resolvedBy: null,
      createdAt: nowIso(),
      resolvedAt: null,
      rolledBackAt: null,
    };

    const access = evaluateWriteAccess(config, canonicalTarget, session?.workspaceDir);

    if (access.decision === 'reject_read_only') {
      proposal.status = 'rejected';
      proposal.rejectReason = '当前处于 L0 只读模式（Read-Only），已自动拦截本地写入';
      proposal.resolvedBy = 'read_only_policy';
      proposal.resolvedAt = nowIso();
      this.store.upsertWriteProposal(proposal);
      this.sse.broadcast('write_proposal_created', proposal);
      this.addAuditTrace('warn', proposal, `只读模式拦截写入：${canonicalTarget}`);
      return proposal;
    }

    this.store.upsertWriteProposal(proposal);

    if (access.decision === 'auto_approve_full' || access.decision === 'auto_approve_workspace') {
      const approver = access.decision === 'auto_approve_full' ? 'full_access_policy' : 'auto_policy';
      try {
        this.executeInternal(proposal, approver);
      } catch (err) {
        proposal.status = 'failed';
        proposal.error = err instanceof Error ? err.message : String(err);
        this.store.upsertWriteProposal(proposal);
      }
      this.sse.broadcast('write_proposal_created', proposal);
      return proposal;
    }

    // Pending human approval -> broadcast SSE + outbound approval.required webhook + optional notifyWebhookUrl
    this.sse.broadcast('write_proposal_created', proposal);
    this.addAuditTrace(
      'warn',
      proposal,
      access.hitSystemGuard
        ? `系统/敏感目录保护触发（转为人工审批）：@${proposal.requestedBy} 请求写入 ${canonicalTarget}`
        : `待审批本地写入 (${proposal.kind})：@${proposal.requestedBy} → ${canonicalTarget}`
    );
    void dispatchApprovalRequiredWebhook(this.store, {
      kind: 'write',
      targetId: proposal.id,
      sessionId: proposal.sessionId,
      title: `待审批写入: ${path.basename(canonicalTarget)}`,
      summary: `@${proposal.requestedBy} 请求 ${proposal.kind} 写入 ${canonicalTarget}`,
      approveAction: 'approve_write',
      rejectAction: 'reject_write',
    }).catch(() => {});

    if (config.notifyWebhookUrl) {
      const mobileLink = `${this.publicBaseUrl()}/mobile`;
      const isFeishu = /feishu|larksuite/i.test(config.notifyWebhookUrl);
      const text = `[AgentBridge 文件审批] ${proposal.targetPath}\n请求方: @${proposal.requestedBy} (${proposal.kind})\n原因: ${proposal.reason}\n直达链接: ${mobileLink}`;
      const body = isFeishu
        ? { msg_type: 'text', content: { text } }
        : { event: 'write_approval_pending', proposalId: proposal.id, targetPath: proposal.targetPath, linkUrl: mobileLink };
      void safeWebhookPost(config.notifyWebhookUrl, body);
    }

    return proposal;
  }

  private executeInternal(proposal: WriteProposal, approver: string): WriteProposal {
    const canonicalTarget = assertValidAbsolutePath(proposal.targetPath, 'targetPath');
    const config = this.store.getConfig();
    if (config.writePolicy.protectSystemDirs && isProtectedSystemOrSecretPath(canonicalTarget) && approver !== 'you') {
      throw new Error(`系统/敏感目录禁止自动写入: ${canonicalTarget}`);
    }

    fs.mkdirSync(path.dirname(canonicalTarget), { recursive: true });

    // Mandatory pre-write backup (abort write if backup fails!)
    if (fs.existsSync(canonicalTarget)) {
      const origBuf = fs.readFileSync(canonicalTarget);
      proposal.existsBefore = true;
      proposal.preWriteSha256 = sha256(origBuf);
      proposal.backupBlobId = this.store.blobs.writeBufferBlob(origBuf, 'bak');
    } else {
      proposal.existsBefore = false;
      proposal.preWriteSha256 = null;
      proposal.backupBlobId = null;
    }

    let bytesWritten = 0;
    const tmpPath = `${canonicalTarget}.${crypto.randomBytes(4).toString('hex')}.abtmp`;

    try {
      if (proposal.kind === 'copy' && proposal.sourcePath) {
        const src = assertValidAbsolutePath(proposal.sourcePath, 'sourcePath');
        if (!fs.existsSync(src)) throw new Error(`源文件不存在: ${src}`);
        fs.copyFileSync(src, tmpPath);
        fs.renameSync(tmpPath, canonicalTarget);
        const writtenBuf = fs.readFileSync(canonicalTarget);
        bytesWritten = writtenBuf.byteLength;
        proposal.postWriteSha256 = sha256(writtenBuf);
      } else {
        const rawPayload = this.store.blobs.readTextBlob(proposal.contentBlobId) ?? '';
        const { nextText } = this.computeTargetResult(canonicalTarget, proposal.kind, rawPayload);
        const buf = Buffer.from(nextText, 'utf8');
        const fd = fs.openSync(tmpPath, 'w');
        try {
          fs.writeSync(fd, buf);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmpPath, canonicalTarget);
        bytesWritten = buf.byteLength;
        proposal.postWriteSha256 = sha256(buf);
      }
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
    }

    const isAuto = approver === 'auto_policy' || approver === 'full_access_policy';
    proposal.targetPath = canonicalTarget;
    proposal.status = isAuto ? 'auto_approved' : 'approved';
    proposal.bytesWritten = bytesWritten;
    proposal.resolvedAt = nowIso();
    proposal.resolvedBy = approver;
    proposal.error = null;

    invalidateGitCache();
    this.store.upsertWriteProposal(proposal);
    this.sse.broadcast('write_proposal_updated', proposal);
    this.addAuditTrace('info', proposal, `本地文件写入已执行 (${proposal.status}): ${canonicalTarget} (${bytesWritten} B)`);
    this.store.addBehavior({
      agentId: proposal.requestedBy,
      action: 'file_write_executed',
      channelId: null,
      sessionId: proposal.sessionId,
      targetId: 'local-fs',
      level: 'info',
      detail: `${approver} → 写入 ${canonicalTarget} (${bytesWritten} B, ${proposal.kind})`,
      meta: { proposalId: proposal.id, kind: proposal.kind },
    });
    return proposal;
  }

  approve(id: string, opts: { targetPath?: string; approver?: string } = {}): WriteProposal {
    if (this.proposalLocks.has(id)) {
      throw new Error('该写入提案正在处理中，请勿重复点击');
    }
    this.proposalLocks.add(id);
    try {
      const proposal = this.store.getWriteProposal(id);
      if (!proposal) throw new Error('写入提案不存在');
      if (proposal.status !== 'pending' && proposal.status !== 'failed') {
        throw new Error(`该写入提案当前状态为 ${proposal.status}，无法重复审批`);
      }

      if (opts.targetPath && opts.targetPath.trim()) {
        const nextCanonical = assertValidAbsolutePath(opts.targetPath.trim(), 'targetPath');
        const config = this.store.getConfig();
        if (config.writePolicy.protectSystemDirs && isProtectedSystemOrSecretPath(nextCanonical)) {
          throw new Error(`目标路径命中系统或敏感目录保护，禁止改写: ${nextCanonical}`);
        }
        proposal.targetPath = nextCanonical;
        proposal.existsBefore = fs.existsSync(nextCanonical);
        if (proposal.kind !== 'copy') {
          const rawPayload = this.store.blobs.readTextBlob(proposal.contentBlobId) ?? '';
          const { oldText, nextText } = this.computeTargetResult(nextCanonical, proposal.kind, rawPayload);
          proposal.diff = computeUnifiedDiff(oldText, nextText, { filePath: nextCanonical });
        }
      }

      try {
        return this.executeInternal(proposal, opts.approver || 'you');
      } catch (err) {
        proposal.status = 'failed';
        proposal.error = err instanceof Error ? err.message : String(err);
        this.store.upsertWriteProposal(proposal);
        this.sse.broadcast('write_proposal_updated', proposal);
        throw err;
      }
    } finally {
      this.proposalLocks.delete(id);
    }
  }

  reject(id: string, reason = '人工拒绝'): WriteProposal {
    const proposal = this.store.getWriteProposal(id);
    if (!proposal) throw new Error('写入提案不存在');
    if (proposal.status !== 'pending' && proposal.status !== 'failed') {
      throw new Error(`该写入提案当前状态为 ${proposal.status}，无法拒绝`);
    }
    proposal.status = 'rejected';
    proposal.rejectReason = String(reason || '人工拒绝').trim().slice(0, 300);
    proposal.resolvedBy = 'you';
    proposal.resolvedAt = nowIso();
    this.store.upsertWriteProposal(proposal);
    this.sse.broadcast('write_proposal_updated', proposal);
    this.addAuditTrace('info', proposal, `已拒绝写入提案：${proposal.targetPath}`);
    return proposal;
  }

  rollback(id: string, opts: { force?: boolean } = {}): WriteProposal {
    if (this.proposalLocks.has(id)) {
      throw new Error('该写入提案正在处理中');
    }
    this.proposalLocks.add(id);
    try {
      const proposal = this.store.getWriteProposal(id);
      if (!proposal) throw new Error('写入提案不存在');
      if (proposal.status !== 'approved' && proposal.status !== 'auto_approved') {
        throw new Error('仅支持对已落盘（approved / auto_approved）的提案执行回滚');
      }
      if (proposal.rolledBackAt) {
        throw new Error('该提案已回滚过');
      }

      const canonicalTarget = assertValidAbsolutePath(proposal.targetPath, 'targetPath');

      // Conflict detection: check if disk file was modified externally after write!
      if (!opts.force && proposal.postWriteSha256 && fs.existsSync(canonicalTarget)) {
        const currentSha = sha256(fs.readFileSync(canonicalTarget));
        if (currentSha !== proposal.postWriteSha256) {
          const conflictErr = new Error(
            '检测到目标文件在落盘后已被外部修改，直接回滚将覆盖后续改动；如确认强行回滚请传入 force: true'
          ) as Error & { code?: string };
          conflictErr.code = 'EXTERNAL_MODIFICATION';
          throw conflictErr;
        }
      }

      if (proposal.existsBefore) {
        const backupBuf = this.store.blobs.readBufferBlob(proposal.backupBlobId);
        if (!backupBuf) {
          throw new Error('找不到写前备份快照，无法安全回滚');
        }
        const tmpPath = `${canonicalTarget}.${crypto.randomBytes(4).toString('hex')}.abtmp`;
        try {
          fs.writeFileSync(tmpPath, backupBuf);
          fs.renameSync(tmpPath, canonicalTarget);
        } finally {
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch {}
        }
      } else {
        if (fs.existsSync(canonicalTarget)) {
          fs.unlinkSync(canonicalTarget);
        }
      }

      proposal.rolledBackAt = nowIso();
      proposal.status = 'rolled_back';
      invalidateGitCache();
      this.store.upsertWriteProposal(proposal);
      this.sse.broadcast('write_proposal_updated', proposal);
      this.addAuditTrace('warn', proposal, `↩ 已安全回滚文件写入：${canonicalTarget}`);
      return proposal;
    } finally {
      this.proposalLocks.delete(id);
    }
  }

  getProposalFullContent(id: string): string | null {
    const p = this.store.getWriteProposal(id);
    if (!p) return null;
    return this.store.blobs.readTextBlob(p.contentBlobId);
  }

  private addAuditTrace(level: 'info' | 'warn' | 'error', proposal: WriteProposal, summary: string): void {
    const tr = this.store.addTrace({
      level,
      sessionId: proposal.sessionId,
      messageId: proposal.messageId,
      senderId: proposal.requestedBy,
      targetId: 'local-fs',
      summary,
    });
    this.sse.broadcast('trace', tr);
  }
}

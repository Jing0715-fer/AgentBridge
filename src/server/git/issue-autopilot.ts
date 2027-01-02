import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BudgetPolicySchema, SessionSchema } from '../../shared/schemas.js';
import type { AppContext } from '../app-context.js';
import { dispatchOutboundEvent } from '../control-plane/outbound-webhook.js';
import {
  discoverRepoAgentBridgeConfig,
  resolveRepoBlastRadiusPolicy,
  resolveRepoBudgetPolicy,
} from '../control-plane/workspace-profile.js';
import { evaluateBlastRadius, type BlastRadiusEvaluation } from '../orchestrator/blast-radius-guard.js';
import {
  buildDeliveryAttestation,
  formatAttestationMarkdown,
  type DeliveryAttestationManifest,
} from '../orchestrator/delivery-attestation.js';
import { resolveSafeWorkingDir } from '../security/policy.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';
import { buildPrDraftPayload, createDraftPrViaGh, type PrDraftPayload } from './pr-bridge.js';

const execFileAsync = promisify(execFile);

export type AutopilotSource = 'api' | 'github_issue' | 'github_webhook' | 'cli';

export interface AutopilotRunRecord {
  id: string; sessionId: string; repoDir: string; source: AutopilotSource;
  issueNumber: number | null; issueUrl: string | null; title: string; stage: string;
  prUrl: string | null; attestationSha256: string | null; error: string | null;
  dedupeKey: string | null; createdAt: string; updatedAt: string;
}

export interface LaunchIssueAutopilotInput {
  issueRef?: string; title?: string; body?: string; issueNumber?: number; issueUrl?: string;
  labels?: string[]; repoDir?: string; source?: AutopilotSource; participants?: string[];
  verifyCmd?: string; skipPlanGate?: boolean; autoStart?: boolean; dedupeKey?: string;
}

export interface FinalizeAutopilotResult {
  ok: boolean; blocked?: boolean; reason?: string; pushed: boolean; prUrl: string | null;
  run: AutopilotRunRecord; blastRadius: BlastRadiusEvaluation;
  attestation?: DeliveryAttestationManifest; prDraft?: PrDraftPayload; output?: string;
}

const AUTOPILOT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS autopilot_runs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, repo_dir TEXT NOT NULL, source TEXT NOT NULL,
  issue_number INTEGER, issue_url TEXT, title TEXT NOT NULL, stage TEXT NOT NULL, pr_url TEXT,
  attestation_sha256 TEXT, error TEXT, dedupe_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_autopilot_created ON autopilot_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_autopilot_dedupe ON autopilot_runs(dedupe_key);`;

function ensureAutopilotTable(store: AgentBridgeStore): void {
  store.db.exec(AUTOPILOT_SCHEMA_SQL);
}

function rowToRun(r: Record<string, unknown>): AutopilotRunRecord {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    repoDir: String(r.repo_dir),
    source: (String(r.source) as AutopilotSource) || 'api',
    issueNumber: r.issue_number == null ? null : Number(r.issue_number),
    issueUrl: r.issue_url == null ? null : String(r.issue_url),
    title: String(r.title),
    stage: String(r.stage),
    prUrl: r.pr_url == null ? null : String(r.pr_url),
    attestationSha256: r.attestation_sha256 == null ? null : String(r.attestation_sha256),
    error: r.error == null ? null : String(r.error),
    dedupeKey: r.dedupe_key == null ? null : String(r.dedupe_key),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function listAutopilotRuns(store: AgentBridgeStore, limit = 30): AutopilotRunRecord[] {
  ensureAutopilotTable(store);
  const rows = store.db
    .prepare('SELECT * FROM autopilot_runs ORDER BY created_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(200, Math.floor(limit)))) as Record<string, unknown>[];
  return rows.map(rowToRun);
}

export function getAutopilotRun(store: AgentBridgeStore, id: string): AutopilotRunRecord | null {
  ensureAutopilotTable(store);
  const row = store.db.prepare('SELECT * FROM autopilot_runs WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToRun(row) : null;
}

function saveAutopilotRun(store: AgentBridgeStore, run: AutopilotRunRecord): void {
  ensureAutopilotTable(store);
  store.db
    .prepare(
      `INSERT INTO autopilot_runs (id, session_id, repo_dir, source, issue_number, issue_url, title, stage, pr_url, attestation_sha256, error, dedupe_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET stage=excluded.stage, pr_url=excluded.pr_url, attestation_sha256=excluded.attestation_sha256, error=excluded.error, updated_at=excluded.updated_at`
    )
    .run(
      run.id, run.sessionId, run.repoDir, run.source, run.issueNumber, run.issueUrl,
      run.title, run.stage, run.prUrl, run.attestationSha256, run.error, run.dedupeKey, run.createdAt, run.updatedAt
    );
}

export async function resolveIssueSpec(input: LaunchIssueAutopilotInput, repoDir: string) {
  const rawRef = String(input.issueRef || '').trim();
  const directTitle = String(input.title || '').trim();
  const directBody = String(input.body || '').trim();

  if (rawRef && !directTitle) {
    const cleanRef = rawRef.replace(/^#/, '');
    if (!/^(?:\d+|https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/issues\/\d+)$/.test(cleanRef)) {
      throw new Error('issueRef 必须为 GitHub Issue 编号（如 #42）或标准 GitHub Issue URL');
    }
    try {
      const { stdout } = await execFileAsync(
        'gh',
        ['issue', 'view', cleanRef, '--json', 'number,title,body,url,labels,comments'],
        { cwd: repoDir, encoding: 'utf8', timeout: 15_000, windowsHide: true }
      );
      const parsed = JSON.parse(stdout) as {
        number?: number; title?: string; body?: string; url?: string;
        labels?: Array<{ name?: string }>; comments?: Array<{ author?: { login?: string }; body?: string }>;
      };
      const commentBlock = (parsed.comments || [])
        .slice(-3)
        .map((cm) => `- @${cm.author?.login || 'user'}: ${String(cm.body || '').trim().slice(0, 400)}`)
        .join('\n');
      const mergedBody = [
        String(parsed.body || '').trim(),
        directBody ? `\n### 补充要求\n${directBody}` : '',
        commentBlock ? `\n### 近期评论\n${commentBlock}` : '',
      ].filter(Boolean).join('\n').slice(0, 6000);
      return {
        source: (input.source || 'github_issue') as AutopilotSource,
        title: String(parsed.title || `Issue #${parsed.number || cleanRef}`).slice(0, 120),
        body: mergedBody,
        issueNumber: typeof parsed.number === 'number' ? parsed.number : null,
        issueUrl: parsed.url || (rawRef.startsWith('https://') ? rawRef : null),
        labels: (parsed.labels || []).map((l) => String(l.name || '')).filter(Boolean),
      };
    } catch (err: unknown) {
      const e = err as { stderr?: unknown; message?: unknown };
      throw new Error(`通过 gh CLI 拉取 Issue (${rawRef}) 失败：${String(e?.stderr || e?.message || err).slice(0, 180)}；可直接填写需求标题离线启动`);
    }
  }

  if (!directTitle) throw new Error('请提供需求单标题 (title) 或 GitHub Issue 引用 (issueRef)');
  const numFromRef = rawRef.match(/(?:issues\/|^#?)(\d+)$/)?.[1];
  const issueNumber = input.issueNumber ?? (numFromRef ? Number(numFromRef) : null);
  return {
    source: (input.source || (issueNumber ? 'github_issue' : 'api')) as AutopilotSource,
    title: directTitle.slice(0, 120),
    body: directBody.slice(0, 6000),
    issueNumber,
    issueUrl: input.issueUrl || (rawRef.startsWith('https://') ? rawRef : null),
    labels: Array.isArray(input.labels) ? input.labels.map(String).filter(Boolean).slice(0, 12) : [],
  };
}

export async function launchIssueAutopilot(ctx: AppContext, input: LaunchIssueAutopilotInput) {
  ensureAutopilotTable(ctx.store);
  const cfg = ctx.store.getConfig();
  const repoDir = resolveSafeWorkingDir(cfg, input.repoDir, cfg.writePolicy.defaultWorkspace);

  if (input.dedupeKey) {
    const existingRow = ctx.store.db
      .prepare('SELECT * FROM autopilot_runs WHERE dedupe_key = ? ORDER BY created_at DESC LIMIT 1')
      .get(input.dedupeKey) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existing = rowToRun(existingRow);
      const sess = ctx.store.getSession(existing.sessionId);
      if (sess) {
        return {
          run: existing,
          session: sess,
          worktreeProvisioned: Boolean(sess.worktree?.status === 'active'),
          worktreeFallbackReason: null as string | null,
          deduplicated: true,
        };
      }
    }
  }

  const spec = await resolveIssueSpec(input, repoDir);
  let defaultVerifyCmd = '';
  try {
    defaultVerifyCmd = discoverRepoAgentBridgeConfig(repoDir).config.defaultVerifyCmd || '';
  } catch {}
  const budgetPolicy = BudgetPolicySchema.parse(resolveRepoBudgetPolicy(repoDir));

  const onlineAgents = ctx.store.listAgents().filter((a) => a.id !== 'you' && a.status !== 'offline').map((a) => a.id);
  const participants =
    Array.isArray(input.participants) && input.participants.length > 0
      ? input.participants.map((p) => p.replace(/^@/, '').toLowerCase())
      : onlineAgents.length > 0
        ? onlineAgents.slice(0, 3)
        : ['codex', 'claude'];

  const requirePlanApproval = !input.skipPlanGate;
  const ts = nowIso();
  const sessionTitle = `${spec.issueNumber ? `[Autopilot #${spec.issueNumber}]` : '[Autopilot]'} ${spec.title}`.slice(0, 120);
  const goalText = [
    `Issue-to-PR 自治交付任务：${spec.title}`,
    spec.issueNumber ? `关联 Issue: #${spec.issueNumber}${spec.issueUrl ? ` (${spec.issueUrl})` : ''}` : '',
    spec.labels.length ? `标签: ${spec.labels.join(', ')}` : '',
    spec.body ? `\n需求与验收详情：\n${spec.body}` : '',
    '\n安全红线：仅在隔离 Worktree 中改动并通过验证门禁；严禁直接推送或合并主分支。',
  ].filter(Boolean).join('\n');

  const sess = SessionSchema.parse({
    id: uid('sess'),
    title: sessionTitle,
    autoTitle: false,
    goal: goalText,
    workspaceDir: repoDir,
    channelId: 'general-hub',
    participants,
    debatePreset: 'dev_pipeline',
    autoVerifyCmd: (input.verifyCmd || defaultVerifyCmd).trim(),
    requireVerifyBeforeConsensus: true,
    silentContract: true,
    requirePlanApproval,
    isolationMode: 'git_worktree',
    maxRounds: 6,
    budgetPolicy,
    status: 'idle',
    createdAt: ts,
    updatedAt: ts,
  });

  ctx.store.upsertSession(sess);
  ctx.sse.broadcast('session_created', sess);

  let worktreeProvisioned = false;
  let worktreeFallbackReason: string | null = null;
  try {
    await ctx.worktrees.provision(sess.id, { baseRepoDir: repoDir });
    worktreeProvisioned = true;
  } catch (err) {
    worktreeFallbackReason = err instanceof Error ? err.message : String(err);
    const updated = ctx.store.getSession(sess.id);
    if (updated) {
      updated.isolationMode = 'shared';
      updated.updatedAt = nowIso();
      ctx.store.upsertSession(updated);
      ctx.sse.broadcast('session_updated', updated);
    }
  }

  const freshSession = ctx.store.getSession(sess.id) || sess;
  const run: AutopilotRunRecord = {
    id: uid('ap'), sessionId: freshSession.id, repoDir, source: spec.source,
    issueNumber: spec.issueNumber, issueUrl: spec.issueUrl, title: spec.title,
    stage: requirePlanApproval ? 'awaiting_plan' : 'in_progress',
    prUrl: null, attestationSha256: null, error: null, dedupeKey: input.dedupeKey || null,
    createdAt: ts, updatedAt: ts,
  };
  saveAutopilotRun(ctx.store, run);

  ctx.sse.broadcast(
    'trace',
    ctx.store.addTrace({
      level: 'info',
      sessionId: freshSession.id,
      messageId: null,
      senderId: 'issue-autopilot',
      targetId: run.id,
      summary: `Issue Autopilot 已拉起「${spec.title}」(${worktreeProvisioned ? `Worktree ${freshSession.worktree?.branchName}` : '共享目录降级'}, PlanGate=${requirePlanApproval})`,
    })
  );

  if (input.autoStart !== false) {
    try { ctx.orchestrator.startSession(freshSession.id); } catch {}
  }

  return { run, session: ctx.store.getSession(freshSession.id) || freshSession, worktreeProvisioned, worktreeFallbackReason, deduplicated: false };
}

export async function finalizeIssueAutopilot(
  ctx: AppContext,
  runId: string,
  opts: { allowUnverified?: boolean; confirmPrPush?: boolean; baseBranch?: string } = {}
): Promise<FinalizeAutopilotResult> {
  const run = getAutopilotRun(ctx.store, runId);
  if (!run) throw new Error('Autopilot 运行记录不存在');
  const sess = ctx.store.getSession(run.sessionId);
  if (!sess) throw new Error('关联的 Autopilot 会话不存在');

  const verifications = ctx.store.listVerificationRuns(sess.id, 10);
  const latestVerify = verifications.length > 0 ? verifications[verifications.length - 1] : null;
  if (!latestVerify?.ok && !opts.allowUnverified) {
    throw new Error('交付门禁阻断：最新验证门禁未通过或尚未执行（如需仅做预览可显式传 allowUnverified: true）');
  }

  let changedFiles: string[] = [];
  let diffText = '';
  if (sess.worktree?.status === 'active') {
    try {
      const diff = await ctx.worktrees.getDiff(sess.id);
      if (diff) { changedFiles = diff.files.map((f) => f.path); diffText = diff.diffText || ''; }
    } catch {}
  }

  const blastRadius = evaluateBlastRadius({ changedFiles, diffText, policy: resolveRepoBlastRadiusPolicy(run.repoDir) });
  if (!blastRadius.ok) {
    run.stage = 'blocked_blast_radius';
    run.error = `Blast-Radius 护栏拦截: ${blastRadius.violations.map((v) => v.code).join(', ')}`;
    run.updatedAt = nowIso();
    saveAutopilotRun(ctx.store, run);
    void dispatchOutboundEvent(ctx.store, 'blast_radius.blocked', {
      runId: run.id, sessionId: sess.id, violations: blastRadius.violations.map((v) => v.code),
    }).catch(() => {});
    return { ok: false, blocked: true, reason: run.error, pushed: false, prUrl: null, run, blastRadius };
  }

  const attestation = buildDeliveryAttestation(ctx.store, sess.id, { changedFiles, diffText });
  if (!attestation) throw new Error('生成 SHA-256 交付存证失败');

  const baseDraft = buildPrDraftPayload({
    session: sess,
    verifications,
    visualRuns: ctx.store.listVisualVerifyRuns(sess.id, 5),
    baseBranch: opts.baseBranch,
  });
  const prDraft: PrDraftPayload = {
    ...baseDraft,
    title: run.issueNumber ? `[AgentBridge #${run.issueNumber}] ${run.title}`.slice(0, 120) : baseDraft.title,
    body: `${baseDraft.body}${run.issueNumber ? `\nCloses #${run.issueNumber}\n` : ''}\n${formatAttestationMarkdown(attestation)}`,
  };

  let pushed = false;
  let prUrl: string | null = run.prUrl;
  let output: string | undefined;

  if (opts.confirmPrPush) {
    if (ctx.store.getConfig().subscriptionSafe?.blockUnattendedPush) {
      throw new Error('安全策略 subscriptionSafe.blockUnattendedPush 已开启，禁止自动推送远端或建 PR');
    }
    const branch = prDraft.branchName;
    if (!branch || branch === 'main' || branch === 'master' || branch === 'HEAD') {
      throw new Error(`安全护栏禁止推送受保护分支 (${branch})`);
    }
    const ghRes = await createDraftPrViaGh({ repoDir: sess.worktree?.baseRepoDir || run.repoDir, payload: prDraft });
    if (!ghRes.ok) {
      run.stage = 'pr_push_failed';
      run.error = ghRes.output.slice(0, 500);
      run.attestationSha256 = attestation.sha256;
      run.updatedAt = nowIso();
      saveAutopilotRun(ctx.store, run);
      throw new Error(`创建 Draft PR 失败: ${ghRes.output.slice(0, 240)}`);
    }
    pushed = true;
    prUrl = ghRes.prUrl;
    output = ghRes.output;
  }

  run.stage = pushed ? 'pr_draft_created' : 'pr_preview_ready';
  run.attestationSha256 = attestation.sha256;
  run.prUrl = prUrl;
  run.error = null;
  run.updatedAt = nowIso();
  saveAutopilotRun(ctx.store, run);

  ctx.sse.broadcast(
    'trace',
    ctx.store.addTrace({
      level: 'info',
      sessionId: sess.id,
      messageId: null,
      senderId: 'issue-autopilot',
      targetId: run.id,
      summary: `Autopilot 交付核验完成 (${run.stage} · SHA256:${attestation.sha256.slice(0, 12)})`,
    })
  );
  return { ok: true, pushed, prUrl, run, blastRadius, attestation, prDraft, output };
}

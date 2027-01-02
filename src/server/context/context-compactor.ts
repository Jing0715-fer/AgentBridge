import type { Message, Session } from '../../shared/schemas.js';
import type { ModelPoolRouter } from '../providers/pool-router.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { scanAndRedactText } from '../security/dlp-redactor.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso, uid } from '../utils/ids.js';

export type CompactionMode = 'deterministic' | 'hybrid_pool';

export interface SessionCompactionSnapshot {
  id: string;
  sessionId: string;
  upToMessageId: string;
  messageCount: number;
  mode: CompactionMode;
  summaryMarkdown: string;
  originalChars: number;
  compactedChars: number;
  createdAt: string;
}

const COMPACTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_compactions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  up_to_message_id TEXT NOT NULL,
  message_count INTEGER NOT NULL,
  mode TEXT NOT NULL,
  summary_markdown TEXT NOT NULL,
  original_chars INTEGER NOT NULL,
  compacted_chars INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compactions_sess ON session_compactions(session_id, created_at DESC);
`;

function ensureTable(store: AgentBridgeStore): void {
  store.db.exec(COMPACTION_SCHEMA_SQL);
}

function mapRow(r: Record<string, unknown>): SessionCompactionSnapshot {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    upToMessageId: String(r.up_to_message_id),
    messageCount: Number(r.message_count ?? 0),
    mode: String(r.mode) === 'hybrid_pool' ? 'hybrid_pool' : 'deterministic',
    summaryMarkdown: String(r.summary_markdown ?? ''),
    originalChars: Number(r.original_chars ?? 0),
    compactedChars: Number(r.compacted_chars ?? 0),
    createdAt: String(r.created_at),
  };
}

export function getLatestSessionCompaction(store: AgentBridgeStore, sessionId: string): SessionCompactionSnapshot | null {
  ensureTable(store);
  const row = store.db
    .prepare('SELECT * FROM session_compactions WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(sessionId) as Record<string, unknown> | undefined;
  return row ? mapRow(row) : null;
}

export function listSessionCompactions(store: AgentBridgeStore, sessionId: string, limit = 10): SessionCompactionSnapshot[] {
  ensureTable(store);
  const rows = store.db
    .prepare('SELECT * FROM session_compactions WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(sessionId, Math.max(1, Math.min(30, limit))) as Array<Record<string, unknown>>;
  return rows.map(mapRow);
}

function saveCompaction(store: AgentBridgeStore, snap: SessionCompactionSnapshot): SessionCompactionSnapshot {
  ensureTable(store);
  store.db
    .prepare(
      `INSERT INTO session_compactions
        (id, session_id, up_to_message_id, message_count, mode, summary_markdown, original_chars, compacted_chars, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      snap.id,
      snap.sessionId,
      snap.upToMessageId,
      snap.messageCount,
      snap.mode,
      snap.summaryMarkdown,
      snap.originalChars,
      snap.compactedChars,
      snap.createdAt
    );
  store.db
    .prepare(
      `DELETE FROM session_compactions WHERE session_id = ? AND id NOT IN (
         SELECT id FROM session_compactions WHERE session_id = ? ORDER BY created_at DESC LIMIT 15
       )`
    )
    .run(snap.sessionId, snap.sessionId);
  return snap;
}

function buildDeterministicSummary(store: AgentBridgeStore, sess: Session, msgs: Message[]): string {
  const pins = store.listBlackboardPins(sess.id);
  const writes = store.listWriteProposals({ sessionId: sess.id, limit: 30 });
  const verifs = store.listVerificationRuns(sess.id, 6);
  const tasks = store.listSessionTasks(sess.id);

  const lines: string[] = [];
  lines.push(`### 核心目标与共识（覆盖前 ${msgs.length} 条消息）`);
  if (sess.goal) lines.push(`- 初始目标：${sess.goal.replace(/\s+/g, ' ').slice(0, 220)}`);
  for (const p of pins.slice(-6)) {
    lines.push(`- [${p.kind}] ${p.text.replace(/\s+/g, ' ').slice(0, 180)}`);
  }

  const touchedFiles = Array.from(
    new Set(
      writes
        .filter((w) => w.status === 'approved' || w.status === 'auto_approved' || w.status === 'pending')
        .map((w) => `${w.targetPath.split(/[\\/]/).slice(-2).join('/')} (${w.status})`)
    )
  ).slice(0, 10);
  if (touchedFiles.length > 0) {
    lines.push('\n### 已修改/提案文件清单');
    for (const f of touchedFiles) lines.push(`- ${f}`);
  }

  if (verifs.length > 0) {
    lines.push('\n### 已验证门禁结论');
    for (const v of verifs.slice(0, 4)) {
      lines.push(`- \`${v.command}\` → ${v.ok ? 'PASS' : `FAIL(exit=${v.exitCode})`}`);
    }
  }

  const openTasks = tasks.filter((t) => t.status === 'pending' || t.status === 'running' || t.status === 'failed');
  if (openTasks.length > 0) {
    lines.push('\n### 待解决遗留项');
    for (const t of openTasks.slice(0, 6)) {
      lines.push(`- [${t.status}] (@${t.ownerAgent}) ${t.title}`);
    }
  }

  // Extract concise trajectory highlights from messages excluding giant code blocks
  const highlights: string[] = [];
  const sampleMsgs = msgs.length > 10 ? [...msgs.slice(0, 3), ...msgs.slice(-7)] : msgs;
  for (const m of sampleMsgs) {
    const clean = m.content
      .replace(/```[\s\S]*?```/g, '[代码块]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 150);
    if (clean.length >= 8) highlights.push(`- @${m.senderId}: ${clean}`);
  }
  if (highlights.length > 0) {
    lines.push('\n### 关键讨论轨迹');
    lines.push(...highlights.slice(-8));
  }

  const dlp = store.security.getDlpPolicy();
  return scanAndRedactText(lines.join('\n').trim(), dlp, { forceRedact: true }).text.slice(0, 2400);
}

/**
 * Compacts session history into a durable structured snapshot (deterministic baseline + optional Model Pool polish).
 */
export async function compactSessionContext(opts: {
  store: AgentBridgeStore;
  sessionId: string;
  useModelPool?: boolean;
  modelPool?: ModelPoolRouter;
  providers?: ProviderRegistry;
  keepRecentCount?: number;
}): Promise<{ snapshot: SessionCompactionSnapshot; savedPct: number }> {
  const sess = opts.store.getSession(opts.sessionId);
  if (!sess) throw new Error(`会话不存在: ${opts.sessionId}`);

  const allMsgs = opts.store.listMessages({ sessionId: sess.id, limit: 300 });
  if (allMsgs.length === 0) {
    throw new Error('当前会话暂无可压缩的消息记录');
  }
  const keepRecent = Math.max(0, Math.min(8, opts.keepRecentCount ?? (allMsgs.length > 6 ? 4 : 0)));
  const targetMsgs = keepRecent > 0 && allMsgs.length > keepRecent ? allMsgs.slice(0, allMsgs.length - keepRecent) : allMsgs;
  const originalChars = targetMsgs.reduce((acc, m) => acc + m.content.length, 0);

  let summary = buildDeterministicSummary(opts.store, sess, targetMsgs);
  let mode: CompactionMode = 'deterministic';

  if (opts.useModelPool && opts.modelPool && opts.providers) {
    const routed =
      opts.modelPool.resolveEndpoint({ requiredCapabilities: ['fast'] }) ||
      opts.modelPool.resolveEndpoint({ requiredCapabilities: ['reasoning'] });
    const prov = routed.providerId ? opts.providers.get(routed.providerId) : null;
    if (prov) {
      try {
        const res = await prov.runTurn({
          prompt: `请将以下多智能体工程会话摘要进一步压缩为高密度状态备忘（保留核心目标、已改文件、验证结论与待办项，严格 <= 1200 字，不要虚构信息）：\n\n${summary}`,
          cwd: sess.workspaceDir || opts.store.getConfig().writePolicy.defaultWorkspace,
          config: opts.store.getConfig(),
          permissionTier: 'read_only',
          model: routed.model || undefined,
          timeoutMs: 25_000,
        });
        if (res.ok && res.text.trim().length >= 20) {
          const dlp = opts.store.security.getDlpPolicy();
          summary = scanAndRedactText(res.text.trim(), dlp, { forceRedact: true }).text.slice(0, 1800);
          mode = 'hybrid_pool';
        }
      } catch {
        // Silent fallback to deterministic summary
      }
    }
  }

  const lastCovered = targetMsgs[targetMsgs.length - 1]!;
  const snap = saveCompaction(opts.store, {
    id: uid('cmp'),
    sessionId: sess.id,
    upToMessageId: lastCovered.id,
    messageCount: targetMsgs.length,
    mode,
    summaryMarkdown: summary,
    originalChars,
    compactedChars: summary.length,
    createdAt: nowIso(),
  });

  const savedPct = originalChars > 0 ? Math.max(0, Math.round(((originalChars - snap.compactedChars) / originalChars) * 100)) : 0;
  return { snapshot: snap, savedPct };
}

/**
 * Synchronous deterministic auto-compaction trigger called during buildAgentContextPack()
 * when session grows past threshold (>= 14 messages & >= 18,000 chars, and >= 6 new messages since last snapshot).
 */
export function ensureAutoCompactionIfNeeded(
  store: AgentBridgeStore,
  sess: Session,
  allBefore: Message[],
  rawFullChars: number
): SessionCompactionSnapshot | null {
  const existing = getLatestSessionCompaction(store, sess.id);
  const needsAuto =
    allBefore.length >= 14 &&
    rawFullChars >= 18_000 &&
    (!existing || allBefore.length - existing.messageCount >= 6);

  if (!needsAuto) return existing;

  const targetMsgs = allBefore.slice(0, Math.max(1, allBefore.length - 4));
  const originalChars = targetMsgs.reduce((acc, m) => acc + m.content.length, 0);
  const summary = buildDeterministicSummary(store, sess, targetMsgs);
  const lastCovered = targetMsgs[targetMsgs.length - 1]!;

  return saveCompaction(store, {
    id: uid('cmp'),
    sessionId: sess.id,
    upToMessageId: lastCovered.id,
    messageCount: targetMsgs.length,
    mode: 'deterministic',
    summaryMarkdown: summary,
    originalChars,
    compactedChars: summary.length,
    createdAt: nowIso(),
  });
}

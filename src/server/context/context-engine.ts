import type { ContextStats, Message, Session, WriteProposal } from '../../shared/schemas.js';
import {
  formatGitContextBlock,
  formatGitDiffBlock,
  getGitDiffContext,
  getGitWorkspaceContext,
} from '../git/git-context.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso } from '../utils/ids.js';
import { matchSkillsForContext } from '../workflows/skill-loader.js';
import {
  ensureAutoCompactionIfNeeded,
  type SessionCompactionSnapshot,
} from './context-compactor.js';
import { buildWorkspaceRepoMap } from './repo-map.js';

export interface ContextSectionBreakdown {
  section: 'brief_pins' | 'compaction' | 'ledger' | 'pitfalls' | 'skills' | 'repo_map' | 'git_diff' | 'history';
  label: string;
  chars: number;
  estimatedTokens: number;
}

export interface AgentContextPack {
  mode: ContextStats['mode'];
  contextText: string;
  stats: ContextStats;
  breakdown: ContextSectionBreakdown[];
  compaction: SessionCompactionSnapshot | null;
}

const estimateTok = (chars: number) => Math.max(0, Math.ceil(chars / 3.2));

function addSection(
  sections: string[],
  breakdown: ContextSectionBreakdown[],
  section: ContextSectionBreakdown['section'],
  label: string,
  text: string
): void {
  const clean = text.trim();
  if (!clean) return;
  sections.push(clean);
  breakdown.push({ section, label, chars: clean.length, estimatedTokens: estimateTok(clean.length) });
}

export interface SessionBrief {
  goal: string;
  artifacts: Array<{ path: string; status: string; by: string; size: number }>;
  keyPoints: Array<{ by: string; text: string; messageId: string }>;
  messageCount: number;
  updatedAt: string;
}

function formatHistoryEntries(
  msgs: Message[],
  writesByMsg: Map<string, WriteProposal[]>,
  replyToId: string | null | undefined,
  budget: number
): { entries: string[]; foldedBlocks: number; remaining: number } {
  const entries: string[] = [];
  let foldedBlocks = 0;
  let remaining = budget;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]!;
    const isRecentOrRef = i >= msgs.length - 2 || m.id === replyToId;
    const folded = foldMessageContent(m.content, { maxLen: isRecentOrRef ? 1400 : 650, writeProposals: writesByMsg.get(m.id) || [] });
    const entry = `- @${m.senderId}: ${folded.text}`;
    if (entry.length > remaining && entries.length > 0) break;
    entries.unshift(entry);
    remaining -= entry.length + 1;
    foldedBlocks += folded.foldedBlocks;
  }
  return { entries, foldedBlocks, remaining };
}

function isValidContextMessage(allMsgs: Message[], msg: Message): boolean {
  if (!msg || !msg.content.trim()) return false;
  if (msg.deliveries.length > 0 && msg.senderId === 'you') {
    const allFailed = msg.deliveries.every((d) => d.status === 'failed' || d.status === 'aborted');
    if (allFailed && !allMsgs.some((m) => m.replyTo === msg.id)) {
      return false;
    }
  }
  return true;
}

export function foldMessageContent(
  content: string,
  {
    maxLen = 700,
    keepFull = false,
    writeProposals = [],
  }: { maxLen?: number; keepFull?: boolean; writeProposals?: WriteProposal[] } = {}
): { text: string; foldedBlocks: number } {
  let text = String(content || '').trim();
  let foldedBlocks = 0;

  if (!keepFull) {
    text = text.replace(/```([a-zA-Z0-9_-]*)[^\n]*\n([\s\S]*?)```/g, (full, lang: string, body: string) => {
      if (body.length <= 650) return full;
      foldedBlocks += 1;
      const kb = (Buffer.byteLength(body, 'utf8') / 1024).toFixed(1);
      const matched = writeProposals[foldedBlocks - 1] || writeProposals[0];
      const pathHint = matched?.targetPath
        ? `，已关联本地文件 ${matched.targetPath} (${matched.status === 'approved' || matched.status === 'auto_approved' ? '已落盘' : matched.status})`
        : '';
      const kind = lang || (/<!DOCTYPE html|<html/i.test(body) ? 'html' : /^\s*[[{]/.test(body) ? 'json' : 'code');
      return `[已折叠大段 ${kind} 内容 ~${kb}KB${pathHint}；如需原文请读取文件或查阅历史]`;
    });
  }

  text = text.replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > maxLen) {
    const headLen = Math.max(120, Math.floor(maxLen * 0.72));
    const tailLen = Math.max(80, maxLen - headLen - 28);
    text = `${text.slice(0, headLen).trim()}\n…(已省略 ${text.length - headLen - tailLen} 字)…\n${text.slice(-tailLen).trim()}`;
  }

  return { text, foldedBlocks };
}

export function buildSessionBrief(store: AgentBridgeStore, sess: Session): SessionBrief | null {
  const all = store.listMessages({ sessionId: sess.id, limit: 300 });
  const valid = all.filter((m) => isValidContextMessage(all, m));
  if (valid.length === 0) return null;

  const firstHuman = valid.find((m) => m.senderId === 'you') || valid[0]!;
  const goalFolded = foldMessageContent(firstHuman.content, { maxLen: 320 });

  // Directly reads SQLite write_proposals (fixes legacy pendingWrites vs writeProposals bug!)
  const sessionWrites = store.listWriteProposals({ sessionId: sess.id, limit: 50 });
  const writesByMsg = new Map<string, WriteProposal[]>();
  const artifactMap = new Map<string, { path: string; status: string; by: string; size: number }>();

  for (const prop of sessionWrites) {
    if (prop.messageId) {
      const arr = writesByMsg.get(prop.messageId) || [];
      arr.push(prop);
      writesByMsg.set(prop.messageId, arr);
    }
    if (prop.targetPath) {
      artifactMap.set(prop.targetPath, {
        path: prop.targetPath,
        status: prop.status,
        by: prop.requestedBy,
        size: prop.sizeBytes,
      });
    }
  }

  for (const m of valid) {
    const files = Array.isArray(m.payload?.files) ? (m.payload.files as unknown[]) : [];
    for (const f of files) {
      if (typeof f === 'string' && f.trim() && !artifactMap.has(f.trim())) {
        artifactMap.set(f.trim(), { path: f.trim(), status: 'attached', by: m.senderId, size: 0 });
      }
    }
  }

  const olderMsgs = valid.length > 4 ? valid.slice(1, -4) : [];
  const keyPoints: Array<{ by: string; text: string; messageId: string }> = [];
  for (const m of olderMsgs.slice(-10)) {
    const props = writesByMsg.get(m.id) || [];
    const folded = foldMessageContent(m.content, { maxLen: 150, writeProposals: props });
    const oneLine = folded.text.replace(/\s+/g, ' ').trim();
    if (oneLine.length < 6) continue;
    keyPoints.push({ by: m.senderId, text: oneLine, messageId: m.id });
  }

  return {
    goal: goalFolded.text.replace(/\s+/g, ' ').trim(),
    artifacts: Array.from(artifactMap.values()).slice(-8),
    keyPoints: keyPoints.slice(-6),
    messageCount: valid.length,
    updatedAt: nowIso(),
  };
}

function resolveSessionWorkspace(store: AgentBridgeStore, sess: Session): string {
  const cfg = store.getConfig();
  return (sess.workspaceDir || cfg.writePolicy.defaultWorkspace || cfg.writePolicy.allowedDirs[0] || '').trim();
}

async function formatSessionBriefText(
  store: AgentBridgeStore,
  brief: SessionBrief | null,
  sess: Session,
  queryHint = ''
): Promise<string> {
  const lines = ['【会话黑板 · 共享目标与进展】'];
  if (brief?.goal) lines.push(`- 初始目标: ${brief.goal}`);

  const pins = store.listBlackboardPins(sess.id);
  if (pins.length > 0) {
    lines.push('- 人工钉选共识/约束（最高优先级，必须遵守）:');
    for (const p of pins.slice(-8)) {
      const tag = p.kind === 'constraint' ? '约束' : p.kind === 'verification' ? '验证' : '共识';
      lines.push(`  ★ [${tag}] ${p.text}`);
    }
  }

  if (sess.autoVerifyCmd) {
    lines.push(`- 自动验证门禁: \`${sess.autoVerifyCmd}\`${sess.requireVerifyBeforeConsensus ? '（结案前强制 PASS）' : ''}`);
  }

  const verifs = store.listVerificationRuns(sess.id, 2);
  if (verifs.length > 0) {
    lines.push('- 最新本地验证结果:');
    for (const v of verifs) {
      const status = v.ok ? 'PASS' : `FAIL(exit=${v.exitCode})`;
      const snippet = String(v.stderr || v.stdout || '').replace(/\s+/g, ' ').slice(0, 220);
      lines.push(`  • \`${v.command}\` → ${status}${snippet ? ` | ${snippet}` : ''}`);
    }
  }

  const visualBlock = buildVisualVerifyBlock(store, sess);
  if (visualBlock) lines.push(visualBlock);

  const ws = resolveSessionWorkspace(store, sess);
  if (ws) {
    const gitInfo = await getGitWorkspaceContext(ws);
    const gitBlock = formatGitContextBlock(gitInfo);
    if (gitBlock) lines.push(gitBlock);

    const searchQuery = `${sess.title} ${sess.goal} ${queryHint}`.trim();
    const ftsHits = searchQuery ? store.searchLedger({ query: searchQuery, workspaceDir: ws, limit: 5 }) : [];
    const ledgerHits = ftsHits.length > 0 ? ftsHits : store.listLedger(ws, 4);
    if (ledgerHits.length > 0) {
      lines.push('- 项目级历史决策账本（FTS5 跨会话相关性召回）:');
      for (const l of ledgerHits) {
        const cat = l.category || 'decision';
        lines.push(`  ◆ [${cat}] ${l.title}: ${l.summary.slice(0, 140)}`);
      }
    }

    const pitfallBlock = buildRepoPitfallBlock(store, sess);
    if (pitfallBlock) lines.push(pitfallBlock);
  }

  if (brief && brief.artifacts.length > 0) {
    const artList = brief.artifacts.map((a) => {
      const kb = a.size ? ` (${(a.size / 1024).toFixed(1)}KB)` : '';
      return `${a.path} [${a.status}${kb}, @${a.by}]`;
    });
    lines.push(`- 关键产物/文件: ${artList.join('; ')}`);
  }

  if (brief && brief.keyPoints.length > 0) {
    lines.push('- 早期讨论要点:');
    for (const kp of brief.keyPoints) {
      lines.push(`  • @${kp.by}: ${kp.text}`);
    }
  }

  return lines.join('\n');
}

function buildVisualVerifyBlock(store: AgentBridgeStore, sess: Session): string {
  const runs = store.listVisualVerifyRuns(sess.id, 1);
  if (runs.length === 0) return '';
  const latest = runs[0]!;
  const status = latest.ok ? 'PASS' : 'FAIL';
  const shotUrl = latest.screenshotPath ? `/api/sessions/${sess.id}/visual-verify/${latest.id}/screenshot` : '(无截图)';
  return [
    '- 最新 Visual Verify 视觉门禁结果:',
    `  • ${latest.url} (${latest.viewport.width}x${latest.viewport.height}) → ${status} | ${latest.summary} | 截图: ${shotUrl}`,
    latest.reviewerPrompt ? `  • 多模态验收指引: ${latest.reviewerPrompt}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildRepoPitfallBlock(store: AgentBridgeStore, sess: Session): string {
  const ws = resolveSessionWorkspace(store, sess);
  const pitfallRepo = sess.worktree?.baseRepoDir || ws;
  if (!pitfallRepo) return '';
  const pitfalls = store.searchPitfalls(pitfallRepo, `${sess.title} ${sess.goal} ${sess.autoVerifyCmd}`, 3);
  if (pitfalls.length === 0) return '';
  const lines = ['- 仓库级历史避坑记忆 (Pitfall Memory，优先规避同类报错):'];
  for (const p of pitfalls) {
    const filesHint = p.files.length > 0 ? ` [${p.files.slice(0, 3).join(', ')}]` : '';
    lines.push(`  ⚠ (${p.hitCount}次) ${p.symptom.slice(0, 120)} → 修复经验: ${p.fixSummary.slice(0, 150)}${filesHint}`);
  }
  return lines.join('\n');
}

function buildRepoMapSection(
  store: AgentBridgeStore,
  sess: Session,
  queryHint: string,
  budgetChars: number,
  isFirstRound: boolean
): string {
  const shouldInject =
    isFirstRound || sess.debatePreset === 'dev_pipeline' || sess.debatePreset === 'code_review';
  if (!shouldInject) return '';
  const ws = resolveSessionWorkspace(store, sess);
  if (!ws) return '';
  try {
    const mapBudget = Math.min(1800, Math.max(400, budgetChars));
    const map = buildWorkspaceRepoMap(ws, {
      query: `${sess.title} ${sess.goal} ${queryHint}`.trim(),
      maxChars: mapBudget,
    });
    return map.text;
  } catch {
    return '';
  }
}

function buildInitialLedgerBlock(store: AgentBridgeStore, sess: Session, queryHint: string): string {
  const ws = resolveSessionWorkspace(store, sess);
  if (!ws) return '';
  const q = `${sess.title} ${sess.goal} ${queryHint}`.trim();
  const hits = q ? store.searchLedger({ query: q, workspaceDir: ws, limit: 5 }) : store.listLedger(ws, 4);
  if (hits.length === 0) return '';
  const lines = ['- 项目级跨会话决策记忆 (FTS5 召回):'];
  for (const l of hits) {
    lines.push(`  ◆ [${l.category || 'decision'}] ${l.title}: ${l.summary.slice(0, 140)}`);
  }
  return lines.join('\n');
}

async function buildLiveGitDiffSection(
  store: AgentBridgeStore,
  agentId: string,
  sess: Session,
  budgetChars: number
): Promise<string> {
  const shouldInject =
    agentId === 'gemini' || sess.debatePreset === 'dev_pipeline' || sess.debatePreset === 'code_review';
  if (!shouldInject) return '';
  const ws = resolveSessionWorkspace(store, sess);
  if (!ws) return '';
  const diffBudget = Math.min(agentId === 'gemini' ? 2400 : 1400, Math.max(500, budgetChars));
  const diffInfo = await getGitDiffContext(ws, { maxChars: diffBudget });
  return formatGitDiffBlock(diffInfo);
}

export async function buildAgentContextPack(
  store: AgentBridgeStore,
  agentId: string,
  sess: Session | null,
  currentMessage: Message | null,
  { isStateful = false, maxBudgetChars = 6500 }: { isStateful?: boolean; maxBudgetChars?: number } = {}
): Promise<AgentContextPack> {
  const emptyStats: ContextStats = {
    mode: 'empty',
    hasBrief: false,
    hasGitDiff: false,
    includedCount: 0,
    totalSessionMessages: 0,
    foldedBlocks: 0,
    contextChars: 0,
    estimatedFullChars: 0,
  };
  if (!sess) return { mode: 'empty', contextText: '', stats: emptyStats, breakdown: [], compaction: null };

  const allSessionMsgs = store.listMessages({ sessionId: sess.id, limit: 300 });
  const allBefore = allSessionMsgs.filter(
    (m) => m.id !== currentMessage?.id && isValidContextMessage(allSessionMsgs, m)
  );
  const rawFullChars = allBefore.reduce((acc, m) => acc + m.content.length + 16, 0);

  const queryHint = String(currentMessage?.content || '').slice(0, 400);
  const wsDirForSkills = resolveSessionWorkspace(store, sess);
  const explicitSkillIds = Array.isArray(currentMessage?.payload?.skillIds)
    ? (currentMessage!.payload!.skillIds as unknown[]).map((x) => String(x || '')).filter(Boolean)
    : [];
  const attachedChangedFiles = Array.isArray(currentMessage?.payload?.files)
    ? (currentMessage!.payload!.files as unknown[]).map((x) => String(x || '')).filter(Boolean)
    : [];
  const matchedSkills = currentMessage
    ? matchSkillsForContext({
        repoDir: wsDirForSkills,
        text: currentMessage.content,
        changedFiles: attachedChangedFiles,
        explicitIds: explicitSkillIds,
        maxAuto: 2,
        maxChars: 2400,
      })
    : { matched: [], promptBlock: '' };

  if (allBefore.length === 0) {
    const initialParts: string[] = [];
    const breakdown: ContextSectionBreakdown[] = [];
    const visBlock = buildVisualVerifyBlock(store, sess);
    const ledBlock = buildInitialLedgerBlock(store, sess, queryHint);
    const pitBlock = buildRepoPitfallBlock(store, sess);
    const briefBits = [visBlock, ledBlock, pitBlock].filter(Boolean);
    if (briefBits.length > 0) {
      initialParts.push(`【会话背景摘要（跨轮次自动压缩）】\n${briefBits.join('\n')}`);
      if (visBlock) breakdown.push({ section: 'brief_pins', label: '黑板/视觉', chars: visBlock.length, estimatedTokens: estimateTok(visBlock.length) });
      if (ledBlock) breakdown.push({ section: 'ledger', label: '决策账本', chars: ledBlock.length, estimatedTokens: estimateTok(ledBlock.length) });
      if (pitBlock) breakdown.push({ section: 'pitfalls', label: '避坑记忆', chars: pitBlock.length, estimatedTokens: estimateTok(pitBlock.length) });
    }
    if (matchedSkills.promptBlock) addSection(initialParts, breakdown, 'skills', 'Skills', matchedSkills.promptBlock);
    const repoMap = buildRepoMapSection(store, sess, queryHint, 1600, true);
    if (repoMap) addSection(initialParts, breakdown, 'repo_map', 'Repo Map', repoMap);
    const initialDiff = await buildLiveGitDiffSection(store, agentId, sess, 2000);
    if (initialDiff) addSection(initialParts, breakdown, 'git_diff', 'Git Diff', initialDiff);
    if (initialParts.length === 0) return { mode: 'empty', contextText: '', stats: emptyStats, breakdown: [], compaction: null };
    const combined = initialParts.join('\n\n');
    const mode = initialDiff && briefBits.length === 0 && !repoMap && !matchedSkills.promptBlock ? 'git_diff_only' : 'full_window';
    const hasBrief = briefBits.length > 0 || Boolean(repoMap) || Boolean(matchedSkills.promptBlock);
    return {
      mode,
      contextText: combined,
      breakdown,
      compaction: null,
      stats: {
        ...emptyStats,
        mode,
        hasBrief,
        hasGitDiff: Boolean(initialDiff),
        contextChars: combined.length,
        estimatedFullChars: combined.length,
      },
    };
  }

  const sessionWrites = store.listWriteProposals({ sessionId: sess.id, limit: 100 });
  const writesByMsg = new Map<string, WriteProposal[]>();
  for (const w of sessionWrites) {
    if (!w.messageId) continue;
    const arr = writesByMsg.get(w.messageId) || [];
    arr.push(w);
    writesByMsg.set(w.messageId, arr);
  }

  const brief = buildSessionBrief(store, sess);
  const compaction = ensureAutoCompactionIfNeeded(store, sess, allBefore, rawFullChars);
  const cursor = sess.agentCursors[agentId];
  const cursorIdx = cursor?.lastMessageId ? allBefore.findIndex((m) => m.id === cursor.lastMessageId) : -1;
  const useDelta = Boolean(isStateful && cursorIdx !== -1);

  let foldedBlocks = 0;
  const sections: string[] = [];
  const breakdown: ContextSectionBreakdown[] = [];
  let remainingBudget = Math.max(1500, maxBudgetChars);

  if (useDelta) {
    const deltaMsgs = allBefore.slice(cursorIdx + 1).filter((m) => m.senderId !== agentId);
    const pins = store.listBlackboardPins(sess.id);
    const liveDiffDelta = await buildLiveGitDiffSection(store, agentId, sess, Math.min(1800, Math.floor(remainingBudget * 0.4)));
    let hasGitDiff = false;

    if (deltaMsgs.length === 0 && pins.length === 0 && !liveDiffDelta) {
      return {
        mode: 'delta',
        contextText: '',
        breakdown: [],
        compaction,
        stats: {
          mode: 'delta',
          hasBrief: false,
          hasGitDiff: false,
          includedCount: 0,
          totalSessionMessages: allBefore.length,
          foldedBlocks: 0,
          contextChars: 0,
          estimatedFullChars: rawFullChars,
        },
      };
    }

    if (pins.length > 0) {
      const pinLines = pins
        .slice(-6)
        .map((p) => `  ★ [${p.kind === 'constraint' ? '约束' : p.kind === 'verification' ? '验证' : '共识'}] ${p.text}`);
      const pinBlock = `【当前黑板人工钉选（必须遵守）】\n${pinLines.join('\n')}`;
      addSection(sections, breakdown, 'brief_pins', '黑板/钉选', pinBlock);
      remainingBudget -= pinBlock.length + 2;
    }

    if (liveDiffDelta && remainingBudget > 400) {
      addSection(sections, breakdown, 'git_diff', 'Git Diff', liveDiffDelta);
      remainingBudget -= liveDiffDelta.length + 2;
      hasGitDiff = true;
    }

    const hist = formatHistoryEntries(deltaMsgs, writesByMsg, currentMessage?.replyTo, remainingBudget);
    foldedBlocks += hist.foldedBlocks;
    if (hist.entries.length > 0) {
      addSection(sections, breakdown, 'history', '近期对话', `【你上次发言后的群聊增量（共 ${hist.entries.length}/${deltaMsgs.length} 条）】\n${hist.entries.join('\n')}`);
    }
    const contextText = sections.join('\n\n');
    return {
      mode: 'delta',
      contextText,
      breakdown,
      compaction,
      stats: {
        mode: 'delta',
        hasBrief: pins.length > 0,
        hasGitDiff,
        includedCount: hist.entries.length,
        totalSessionMessages: allBefore.length,
        foldedBlocks,
        contextChars: contextText.length,
        estimatedFullChars: Math.max(rawFullChars, contextText.length),
      },
    };
  }

  // Full window mode (Layer 1 Blackboard + Compaction + RepoMap + Skills + GitDiff + Recent Window)
  const pins = store.listBlackboardPins(sess.id);
  const verifs = store.listVerificationRuns(sess.id, 1);
  const ledger = store.listLedger(resolveSessionWorkspace(store, sess), 1);
  let hasBrief = false;

  if (compaction && remainingBudget > 800) {
    const compBlock = `【历史滚动压缩快照 (${compaction.mode} · 覆盖前 ${compaction.messageCount} 条消息)】\n${compaction.summaryMarkdown}`.slice(0, 1800);
    addSection(sections, breakdown, 'compaction', '滚动压缩', compBlock);
    remainingBudget -= compBlock.length + 2;
    hasBrief = true;
  }

  if (
    brief &&
    (allBefore.length > 2 ||
      brief.artifacts.length > 0 ||
      pins.length > 0 ||
      verifs.length > 0 ||
      ledger.length > 0 ||
      Boolean(sess.autoVerifyCmd) ||
      sess.debatePreset === 'dev_pipeline')
  ) {
    const briefText = (await formatSessionBriefText(store, brief, sess, queryHint)).slice(0, compaction ? 1400 : 2200);
    addSection(sections, breakdown, 'brief_pins', '黑板/账本', briefText);
    remainingBudget -= briefText.length + 2;
    hasBrief = true;
  }

  const repoMapFull = buildRepoMapSection(store, sess, queryHint, Math.min(1400, Math.floor(remainingBudget * 0.3)), false);
  if (repoMapFull && remainingBudget > 700) {
    addSection(sections, breakdown, 'repo_map', 'Repo Map', repoMapFull);
    remainingBudget -= repoMapFull.length + 2;
    hasBrief = true;
  }

  if (matchedSkills.promptBlock && remainingBudget > 500) {
    const skBlock = matchedSkills.promptBlock.slice(0, Math.min(1800, Math.floor(remainingBudget * 0.4)));
    addSection(sections, breakdown, 'skills', 'Skills', skBlock);
    remainingBudget -= skBlock.length + 2;
    hasBrief = true;
  }

  const liveDiffFull = await buildLiveGitDiffSection(store, agentId, sess, Math.min(2400, Math.floor(remainingBudget * 0.45)));
  let hasGitDiff = false;
  if (liveDiffFull && remainingBudget > 400) {
    addSection(sections, breakdown, 'git_diff', 'Git Diff', liveDiffFull);
    remainingBudget -= liveDiffFull.length + 2;
    hasGitDiff = true;
  }

  let candidateRecent = allBefore.slice(-8);
  if (compaction) {
    const compIdx = allBefore.findIndex((m) => m.id === compaction.upToMessageId);
    if (compIdx >= 0) candidateRecent = allBefore.slice(compIdx + 1).slice(-6);
    else candidateRecent = allBefore.slice(-4);
  }
  const hist = formatHistoryEntries(candidateRecent, writesByMsg, currentMessage?.replyTo, remainingBudget);
  foldedBlocks += hist.foldedBlocks;
  if (hist.entries.length > 0) {
    addSection(sections, breakdown, 'history', '近期对话', `【当前会话最近讨论（最近 ${hist.entries.length}/${allBefore.length} 条）】\n${hist.entries.join('\n')}`);
  }

  const contextText = sections.join('\n\n');
  return {
    mode: 'full_window',
    contextText,
    breakdown,
    compaction,
    stats: {
      mode: 'full_window',
      hasBrief,
      hasGitDiff,
      includedCount: hist.entries.length,
      totalSessionMessages: allBefore.length,
      foldedBlocks,
      contextChars: contextText.length,
      estimatedFullChars: Math.max(rawFullChars, contextText.length),
    },
  };
}

export function formatContextTraceStats(stats: ContextStats): string {
  if (stats.mode === 'empty') return '首轮无历史';
  if (stats.mode === 'git_diff_only') return `实时Diff · ${stats.contextChars}字符`;
  if (stats.mode === 'delta') {
    const extras = [stats.hasBrief ? '黑板钉选' : '', stats.hasGitDiff ? 'GitDiff' : ''].filter(Boolean).join('+');
    return `游标增量: ${stats.includedCount}条${extras ? `+${extras}` : ''} · ${stats.contextChars}字符${stats.foldedBlocks ? ` · 折叠${stats.foldedBlocks}大块` : ''}`;
  }
  return `${stats.hasBrief ? '黑板+' : ''}${stats.hasGitDiff ? 'Diff+' : ''}最近${stats.includedCount}/${stats.totalSessionMessages}条 · ${stats.contextChars}字符${stats.foldedBlocks ? ` · 折叠${stats.foldedBlocks}大块` : ''}`;
}

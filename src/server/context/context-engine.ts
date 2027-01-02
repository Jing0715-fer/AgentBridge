import type { ContextStats, Message, Session, WriteProposal } from '../../shared/schemas.js';
import { formatGitDiffBlock, getGitDiffContext } from '../git/git-context.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { matchSkillsForContext } from '../workflows/skill-loader.js';
import {
  buildInitialLedgerBlock,
  buildRepoPitfallBlock,
  buildSessionBrief,
  buildVisualVerifyBlock,
  foldMessageContent,
  formatHistoryEntries,
  formatSessionBriefText,
  isValidContextMessage,
  resolveSessionWorkspace,
  type SessionBrief,
} from './context-brief.js';
import {
  ensureAutoCompactionIfNeeded,
  type SessionCompactionSnapshot,
} from './context-compactor.js';
import { buildWorkspaceRepoMap } from './repo-map.js';

export { buildSessionBrief, foldMessageContent, type SessionBrief };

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

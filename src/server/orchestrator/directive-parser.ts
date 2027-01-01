import { GEMINI_EXEC_MODE_PROMPTS, SESSION_MODE_PRESETS } from '../../shared/constants.js';
import type { HubConfig, Session } from '../../shared/schemas.js';

export function buildSessionSystemPrompt(cfg: HubConfig, sess: Session | null): string {
  const modeKey = sess?.sessionMode ?? 'multi_agent';
  const execKey = (sess?.geminiMode || cfg.geminiMode) === 'chat' ? 'chat' : 'task';
  const preset = SESSION_MODE_PRESETS[modeKey] || SESSION_MODE_PRESETS.multi_agent;
  const parts = [preset.prompt, GEMINI_EXEC_MODE_PROMPTS[execKey]];

  if (sess?.goal) parts.push(`【本会话目标】\n${sess.goal}`);
  if (sess?.systemPrompt?.trim()) parts.push(`【自定义系统提示词】\n${sess.systemPrompt.trim()}`);
  if (sess && sess.autoTitle && !sess.geminiPromptInjectedAt) {
    parts.push('【首轮自动命名】请在本次回复最末尾另起一行附带 `<!--TITLE: 8~16字简洁中文标题-->`。');
  }

  const ws = (
    sess?.workspaceDir ||
    cfg.writePolicy.defaultWorkspace ||
    cfg.writePolicy.allowedDirs[0] ||
    process.cwd()
  ).trim();
  parts.push(
    [
      '【本地文件写入与局部补丁协议】',
      `当前权限：${cfg.writePolicy.mode}；工作区目录：${ws}`,
      '优先使用局部补丁（避免整文件覆盖）：',
      `[PATCH-FILE path="${ws.replace(/[\\/]+$/, '')}\\example.ts" mode="search_replace"]`,
      '```text\n<<<<<<< SEARCH\n旧代码片段\n=======\n新代码片段\n>>>>>>> REPLACE\n```',
      '新建或完整覆写文件时使用：',
      `[WRITE-FILE path="${ws.replace(/[\\/]+$/, '')}\\new-file.md" mode="overwrite"]`,
      '```markdown\n完整内容\n```',
    ].join('\n')
  );
  return parts.join('\n\n');
}

export function deriveQuickTitle(text: string): string {
  const cleaned = String(text || '')
    .replace(/@[a-zA-Z0-9_-]+/g, '')
    .replace(/[`#*>_~[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 18 ? `${cleaned.slice(0, 18)}…` : cleaned;
}

export function extractAiTitle(replyText: string): { cleanText: string; aiTitle: string | null } {
  const raw = String(replyText || '');
  const re = /\r?\n?\s*<!--\s*TITLE\s*:\s*([^\r\n>]{2,40}?)\s*-->\s*/i;
  const match = raw.match(re);
  if (!match?.[1]) return { cleanText: raw, aiTitle: null };
  const aiTitle = match[1]
    .replace(/^["'「『《【\s]+|["'」』》】\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
  const cleanText = raw.replace(re, '').trim();
  return { cleanText: cleanText || raw, aiTitle: aiTitle || null };
}

/**
 * Extracts @mentions outside fenced/inline code blocks and excludes email addresses like foo@bar.com.
 */
export function extractMentions(content: string, knownHandles: Set<string>): string[] {
  const withoutCode = String(content || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]+`/g, ' ');
  const found = new Set<string>();
  const re = /(?:^|[\s([{\u4e00-\u9fa5，。！？：；、])@([a-zA-Z0-9_-]{2,24})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutCode)) !== null) {
    const h = m[1]!.toLowerCase();
    if (h === 'all' || knownHandles.has(h)) {
      found.add(h);
    }
  }
  return Array.from(found);
}

/**
 * Extracts structured routing & consensus metadata from an agent reply:
 * - `[CONSENSUS]` or `[CONSENSUS score=0.9]`
 * - `[NEXT: @codex]` or fenced ```route-json { "nextSpeaker": "codex", "consensusScore": 0.85 } ```
 */
export function parseOrchestrationDirectives(
  text: string,
  validParticipants: string[]
): {
  votedConsensus: boolean;
  consensusScore: number | null;
  nextSpeaker: string | null;
} {
  let votedConsensus = /\[CONSENSUS(?:\s+score=([0-9.]+))?\]/i.test(text);
  let consensusScore: number | null = null;
  let nextSpeaker: string | null = null;

  const scoreMatch = text.match(/\[CONSENSUS\s+score=([0-9.]+)\]/i);
  if (scoreMatch?.[1]) {
    const num = Number(scoreMatch[1]);
    if (Number.isFinite(num)) consensusScore = Math.max(0, Math.min(1, num));
  }

  const nextMatch = text.match(/\[NEXT\s*:\s*@?([a-zA-Z0-9_-]+)\]/i);
  if (nextMatch?.[1]) {
    const candidate = nextMatch[1].toLowerCase();
    if (validParticipants.includes(candidate)) nextSpeaker = candidate;
  }

  const jsonBlock = text.match(/```(?:route-json|orchestrator-json)\s*\r?\n([\s\S]*?)\r?\n```/i);
  if (jsonBlock?.[1]) {
    try {
      const parsed = JSON.parse(jsonBlock[1]) as Record<string, unknown>;
      if (typeof parsed.nextSpeaker === 'string') {
        const c = parsed.nextSpeaker.replace(/^@/, '').toLowerCase();
        if (validParticipants.includes(c)) nextSpeaker = c;
      }
      if (typeof parsed.consensusScore === 'number' && Number.isFinite(parsed.consensusScore)) {
        consensusScore = Math.max(0, Math.min(1, parsed.consensusScore));
        if (consensusScore >= 0.85) votedConsensus = true;
      }
      if (parsed.consensus === true) votedConsensus = true;
    } catch {}
  }

  return { votedConsensus, consensusScore, nextSpeaker };
}

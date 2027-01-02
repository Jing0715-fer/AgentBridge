import { GEMINI_EXEC_MODE_PROMPTS, SESSION_MODE_PRESETS } from '../../shared/constants.js';
import type { HubConfig, PendingPlanTask, Session } from '../../shared/schemas.js';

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

/**
 * Strips cyclic or unknown task dependencies so the Task DAG is guaranteed acyclic.
 */
export function sanitizeTaskDag(tasks: PendingPlanTask[], validParticipants: string[]): PendingPlanTask[] {
  const fallbackOwner = validParticipants[0] || 'codex';
  const normalized: PendingPlanTask[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < tasks.length && normalized.length < 20; i += 1) {
    const raw = tasks[i]!;
    const title = String(raw.title || '').trim().slice(0, 160);
    if (!title) continue;
    let id = String(raw.id || `t${normalized.length + 1}`)
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 40);
    if (!id || seenIds.has(id)) id = `t${normalized.length + 1}`;
    seenIds.add(id);

    const candidateOwner = String(raw.ownerAgent || '')
      .replace(/^@/, '')
      .trim()
      .toLowerCase();
    const ownerAgent = validParticipants.includes(candidateOwner)
      ? candidateOwner
      : validParticipants[normalized.length % Math.max(1, validParticipants.length)] || fallbackOwner;

    const files = Array.from(
      new Set(
        (Array.isArray(raw.files) ? raw.files : [])
          .map((f) => String(f || '').trim())
          .filter(Boolean)
      )
    ).slice(0, 12);

    normalized.push({
      id,
      title,
      description: String(raw.description || '').trim().slice(0, 1200),
      ownerAgent,
      dependsOn: Array.isArray(raw.dependsOn)
        ? raw.dependsOn.map((d) => String(d || '').trim()).filter((d) => d && d !== id)
        : [],
      files,
    });
  }

  const validIds = new Set(normalized.map((t) => t.id));
  for (const t of normalized) {
    t.dependsOn = Array.from(new Set(t.dependsOn.filter((d) => validIds.has(d))));
  }

  // Break any cycle greedily via DFS coloring (0 = unvisited, 1 = visiting, 2 = done)
  const byId = new Map(normalized.map((t) => [t.id, t]));
  const color = new Map<string, number>();
  const dfs = (id: string) => {
    color.set(id, 1);
    const task = byId.get(id);
    if (task) {
      const safeDeps: string[] = [];
      for (const dep of task.dependsOn) {
        const state = color.get(dep) ?? 0;
        if (state === 1) continue; // drop back-edge causing cycle
        safeDeps.push(dep);
        if (state === 0) dfs(dep);
      }
      task.dependsOn = safeDeps;
    }
    color.set(id, 2);
  };
  for (const t of normalized) {
    if ((color.get(t.id) ?? 0) === 0) dfs(t.id);
  }

  return normalized;
}

/**
 * Extracts structured plan summary and DAG subtasks from a Round-1 architect reply:
 * - Primary: fenced ```plan-json or ```tasks-json block
 * - Fallback: numbered / bullet checklist items with optional @agent owner hints
 */
export function parsePlanAndTasksBlock(
  text: string,
  validParticipants: string[]
): { summary: string; tasks: PendingPlanTask[] } {
  const raw = String(text || '').trim();
  const nonHuman = validParticipants.filter((p) => p !== 'you');
  const effectiveParticipants = nonHuman.length > 0 ? nonHuman : ['codex'];

  const jsonMatch = raw.match(/```(?:plan-json|tasks-json)\s*\r?\n([\s\S]*?)\r?\n```/i);
  if (jsonMatch?.[1]) {
    try {
      const parsed = JSON.parse(jsonMatch[1]) as Record<string, unknown>;
      const rawTasks = Array.isArray(parsed.tasks) ? parsed.tasks : Array.isArray(parsed) ? parsed : [];
      const mapped: PendingPlanTask[] = rawTasks
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `t${idx + 1}`,
          title: typeof item.title === 'string' ? item.title : String(item.name || `子任务 ${idx + 1}`),
          description: typeof item.description === 'string' ? item.description : '',
          ownerAgent: typeof item.ownerAgent === 'string' ? item.ownerAgent : String(item.owner || ''),
          dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.map(String) : [],
          files: Array.isArray(item.files) ? item.files.map(String) : [],
        }));
      const tasks = sanitizeTaskDag(mapped, effectiveParticipants);
      const summary =
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary.trim().slice(0, 1600)
          : raw.replace(jsonMatch[0], '').trim().slice(0, 500) || `共拆分 ${tasks.length} 项子任务`;
      if (tasks.length > 0) {
        return { summary, tasks };
      }
    } catch {
      // fall through to checklist parser
    }
  }

  // Fallback: extract numbered or checkbox lines
  const lines = raw.split(/\r?\n/);
  const extracted: PendingPlanTask[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*(?:\d+[.)]|[-*]\s+\[[ xX]?\])\s+(.+)$/);
    if (!m?.[1]) continue;
    const itemText = m[1].replace(/\*\*/g, '').trim();
    if (itemText.length < 4) continue;
    const mentionMatch = itemText.match(/@([a-zA-Z0-9_-]{2,24})/);
    const fileMatches = itemText.match(/`([^`\s]+\.[a-zA-Z0-9]{1,8})`/g) || [];
    extracted.push({
      id: `t${extracted.length + 1}`,
      title: itemText.slice(0, 120),
      description: itemText,
      ownerAgent: mentionMatch?.[1]?.toLowerCase() || '',
      dependsOn: [],
      files: fileMatches.map((f) => f.replace(/`/g, '')),
    });
    if (extracted.length >= 8) break;
  }

  const tasks = sanitizeTaskDag(extracted, effectiveParticipants);
  const firstPara =
    raw
      .split(/\r?\n\r?\n/)
      .map((p) => p.trim())
      .find((p) => p.length > 0 && !p.startsWith('```')) || raw.slice(0, 400);
  return {
    summary: firstPara.slice(0, 1200),
    tasks,
  };
}

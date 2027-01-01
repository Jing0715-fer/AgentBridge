import { getDebatePreset } from '../../shared/constants.js';
import type { Session, SessionDigest } from '../../shared/schemas.js';
import type { AgentBridgeStore } from '../storage/db.js';
import { nowIso } from '../utils/ids.js';

function extractBulletsByPattern(text: string, patterns: RegExp[], maxItems = 4): string[] {
  const lines = String(text || '').split(/\r?\n/);
  const hits: string[] = [];
  for (const raw of lines) {
    const line = raw.trim().replace(/^[-*•\d.)\s]+/, '').trim();
    if (line.length < 8 || line.length > 220) continue;
    if (line.startsWith('```') || line.startsWith('[自主讨论')) continue;
    if (patterns.some((re) => re.test(line))) {
      const clean = line.replace(/\*\*/g, '').replace(/\[CONSENSUS[^\]]*\]/gi, '').trim();
      if (clean && !hits.includes(clean)) hits.push(clean);
      if (hits.length >= maxItems) break;
    }
  }
  return hits;
}

export function buildSessionDigest(store: AgentBridgeStore, sess: Session): SessionDigest {
  const allMsgs = store.listMessages({ sessionId: sess.id, limit: 300 });
  const agentMsgs = allMsgs.filter((m) => m.senderId !== 'you' && m.sourceTransport !== 'system-banner');
  const pinned = store.listBlackboardPins(sess.id);
  const verifs = store.listVerificationRuns(sess.id, 5);

  const finalMsg = agentMsgs[agentMsgs.length - 1] ?? null;
  const allAgentText = agentMsgs.map((m) => m.content).join('\n');
  const finalText = finalMsg?.content ?? '';

  const consensus: string[] = [];
  for (const p of pinned.filter((x) => x.kind === 'consensus')) {
    if (p.text && !consensus.includes(p.text)) consensus.push(`[人工钉选] ${p.text}`);
  }
  for (const item of extractBulletsByPattern(finalText || allAgentText, [/共识|一致|采用|定稿|推荐|最终|确认|方案|保留|架构/i], 4)) {
    if (!consensus.includes(item) && consensus.length < 5) consensus.push(item);
  }
  if (consensus.length === 0 && finalText) {
    const firstPara = finalText
      .replace(/```[\s\S]*?```/g, '')
      .replace(/\[CONSENSUS[^\]]*\]/gi, '')
      .split(/\n+/)
      .map((s) => s.trim())
      .find((s) => s.length >= 16);
    if (firstPara) consensus.push(firstPara.slice(0, 180));
  }

  const openDivergences = extractBulletsByPattern(
    allAgentText,
    [/风险|隐患|分歧|权衡|注意|漏洞|前提|局限|待决|反驳|但是|缺点/i],
    4
  );
  const actionItems = extractBulletsByPattern(
    finalText || allAgentText,
    [/下一步|行动|实施|测试|验证|补充|新增|修复|落盘|步骤|优先/i],
    4
  );

  const spokeParticipants = Array.from(new Set(agentMsgs.map((m) => m.senderId)));
  // Fix legacy bug: fallback to sess.participants when spokeParticipants is empty []!
  const participants = spokeParticipants.length > 0 ? spokeParticipants : [...sess.participants];

  const digest: SessionDigest = {
    sessionId: sess.id,
    title: sess.title,
    goal: sess.goal || sess.title,
    debatePreset: sess.debatePreset,
    rounds: sess.currentRound || agentMsgs.length,
    maxRounds: sess.maxRounds,
    participants,
    consensusVotes: [...sess.consensusVotes],
    consensus: consensus.slice(0, 5),
    openDivergences: openDivergences.slice(0, 4),
    actionItems: actionItems.slice(0, 4),
    verifiedChecks: verifs.slice(-3).map((v) => ({
      command: v.command,
      exitCode: v.exitCode,
      passed: v.ok,
      at: v.at,
    })),
    generatedAt: nowIso(),
  };

  sess.digest = digest;
  sess.updatedAt = nowIso();
  store.upsertSession(sess);
  return digest;
}

export function buildAdrProposalContent(store: AgentBridgeStore, sess: Session): string {
  const digest = sess.digest ?? buildSessionDigest(store, sess);
  const dateStr = nowIso().slice(0, 10);
  const preset = getDebatePreset(sess.debatePreset);
  const cfg = store.getConfig();
  const participants = digest.participants.length > 0 ? digest.participants : sess.participants;

  const lines = [
    `# ADR: ${sess.title || '架构决策记录'}`,
    '',
    `- **日期**: ${dateStr}`,
    `- **会话 ID**: \`${sess.id}\``,
    `- **讨论阵型**: ${preset.label}`,
    `- **参与 Agent**: ${participants.map((id) => `@${id}`).join('、')}`,
    `- **讨论轮次**: ${sess.currentRound}/${sess.maxRounds}`,
    `- **工作区**: \`${sess.workspaceDir || cfg.writePolicy.defaultWorkspace || '默认工作区'}\``,
    '',
    '## 1. 背景与目标',
    sess.goal || sess.title || '（未填写）',
    '',
    '## 2. 达成共识与最终决策',
    ...(digest.consensus.length ? digest.consensus.map((c) => `- ${c}`) : ['- （见下方完整终局结论）']),
    '',
    '## 3. 关键分歧与风险权衡',
    ...(digest.openDivergences.length ? digest.openDivergences.map((d) => `- ${d}`) : ['- 暂无未决分歧']),
    '',
    '## 4. 下一步行动清单',
    ...(digest.actionItems.length
      ? digest.actionItems.map((a, i) => `${i + 1}. ${a}`)
      : ['1. 按终局方案进入实施与测试']),
  ];

  if (digest.verifiedChecks.length) {
    lines.push('', '## 5. 自动验证记录');
    for (const v of digest.verifiedChecks) {
      lines.push(`- \`${v.command}\` → ${v.passed ? '✅ PASS (exit 0)' : `❌ FAIL (exit ${v.exitCode})`} (${v.at})`);
    }
  }

  const msgs = store.listMessages({ sessionId: sess.id, limit: 300 }).filter((m) => m.senderId !== 'you');
  const finalMsg = msgs[msgs.length - 1];
  if (finalMsg?.content) {
    lines.push('', '## 6. 终局收敛原文', '', finalMsg.content.trim());
  }

  return `${lines.join('\n')}\n`;
}

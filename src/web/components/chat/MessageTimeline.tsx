import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { BookMarked, CheckCircle2, GitBranch, GitCommitHorizontal, Sparkles } from 'lucide-react';
import { PROMPT_TEMPLATES } from '@shared/constants';
import type { Agent, Message, Session, WriteProposal } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';
import { MessageCard } from './MessageCard';
import { SkillDistillModal, type SkillDraftState } from './SkillDistillModal';

const PlanApprovalBanner = lazy(() =>
  import('./PlanApprovalBanner').then((m) => ({ default: m.PlanApprovalBanner }))
);

export interface MessageTimelineProps {
  session: Session | null;
  messages: Message[];
  agentMap: Map<string, Agent>;
  writes: WriteProposal[];
  onSelectTemplate: (prompt: string) => void;
  onPreviewHtml: (code: string) => void;
  onOpenWrites: () => void;
  onCopy: (text: string) => void;
  onForkAtMessage: (messageId: string) => void;
  onOpenDeliver: (tab?: 'deliver' | 'worktree') => void;
}

export function MessageTimeline({
  session,
  messages,
  agentMap,
  writes,
  onSelectTemplate,
  onPreviewHtml,
  onOpenWrites,
  onCopy,
  onForkAtMessage,
  onOpenDeliver,
}: MessageTimelineProps) {
  const feedRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const pushToast = useAppStore((s) => s.pushToast);
  const [distilling, setDistilling] = useState(false);
  const [skillDraft, setSkillDraft] = useState<SkillDraftState | null>(null);

  const openSkillDistill = async () => {
    if (!session) return;
    setSkillDraft({ skillId: '', targetPath: '', markdown: '', loading: true, submitting: false });
    try {
      const res = await apiFetch<{ skillId: string; targetPath: string; markdown: string }>(
        '/api/skills/distill/preview',
        { method: 'POST', body: JSON.stringify({ sessionId: session.id, repoDir: session.workspaceDir || undefined }) }
      );
      setSkillDraft({ skillId: res.skillId, targetPath: res.targetPath, markdown: res.markdown, loading: false, submitting: false });
    } catch (err) {
      setSkillDraft(null);
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '蒸馏 Skill 预览失败' });
    }
  };

  const submitSkillDistill = async () => {
    if (!session || !skillDraft || skillDraft.submitting) return;
    setSkillDraft((prev) => (prev ? { ...prev, submitting: true } : prev));
    try {
      const res = await apiFetch<{ proposal: { status: string }; targetPath: string }>(
        '/api/skills/distill/propose',
        {
          method: 'POST',
          body: JSON.stringify({
            skillId: skillDraft.skillId,
            markdown: skillDraft.markdown,
            repoDir: session.workspaceDir || undefined,
            sessionId: session.id,
          }),
        }
      );
      setSkillDraft(null);
      const autoApplied = res.proposal.status === 'auto_approved' || res.proposal.status === 'approved';
      pushToast({
        level: 'success',
        message: autoApplied
          ? `已自动沉淀 Skill /${skillDraft.skillId} 并热重载`
          : `已生成 Skill 写入提案（/${skillDraft.skillId}），请前往「文件写入」审批`,
      });
      if (!autoApplied) onOpenWrites();
    } catch (err) {
      setSkillDraft((prev) => (prev ? { ...prev, submitting: false } : prev));
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '提交 Skill 提案失败' });
    }
  };

  const distillMemory = async () => {
    if (!session || distilling) return;
    setDistilling(true);
    try {
      const res = await apiFetch<{ created: unknown[]; skippedDuplicates: number }>(
        `/api/sessions/${session.id}/digest-to-ledger`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      pushToast({
        level: 'success',
        message:
          res.created.length > 0
            ? `已蒸馏 ${res.created.length} 条记忆到跨会话账本`
            : '当前会话结论已在决策账本中，无需重复沉淀',
      });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '沉淀记忆失败' });
    } finally {
      setDistilling(false);
    }
  };

  const handleScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  useEffect(() => {
    if (stickBottomRef.current && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [messages.length, session?.id]);

  const showDeliverBanner = Boolean(
    session &&
      (session.status === 'completed' ||
        session.worktree?.status === 'active' ||
        session.digest?.verifiedChecks?.some((c) => c.passed))
  );
  const hasGreenCheck = Boolean(session?.digest?.verifiedChecks?.some((c) => c.passed));

  return (
    <div ref={feedRef} onScroll={handleScroll} className="flex-1 overflow-y-auto px-4 sm:px-6 py-5">
      {messages.length === 0 ? (
        <div className="h-full flex flex-col items-center justify-center max-w-2xl mx-auto text-center py-8">
          <div className="relative mb-5">
            <div className="absolute -inset-6 rounded-full bg-accent/20 blur-2xl pointer-events-none" />
            <img src="/logo.png" alt="AgentBridge" className="relative w-12 h-12 rounded-2xl ring-1 ring-inset ring-white/12 shadow-popover" />
          </div>
          <h2 className="text-lg font-semibold tracking-tight text-fg">
            {session ? session.title : 'AgentBridge 多 Agent 协作工作台'}
          </h2>
          <p className="mt-2 text-ui text-fg-muted max-w-md leading-relaxed">
            {session?.goal ||
              '通过 @gemini、@codex、@workbuddy、@claude 实时路由协作，支持 Git Worktree 沙盒隔离、自动验证门禁与绿灯一键交付。'}
          </p>
          <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 gap-2.5 w-full">
            {PROMPT_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                onClick={() => onSelectTemplate(tpl.prompt)}
                className="card p-3.5 text-left transition-all duration-150 hover:border-accent/45 hover:bg-elevated/80 hover:-translate-y-px cursor-pointer"
              >
                <div className="text-ui font-semibold text-fg">{tpl.title}</div>
                <div className="mt-1 text-xs text-fg-muted line-clamp-2 leading-relaxed">{tpl.prompt}</div>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="max-w-3xl mx-auto space-y-1">
          {messages.map((m) => (
            <MessageCard
              key={m.id}
              msg={m}
              agent={agentMap.get(m.senderId)}
              relatedWrites={writes.filter((w) => w.messageId === m.id)}
              onPreviewHtml={onPreviewHtml}
              onOpenWrites={onOpenWrites}
              onCopy={onCopy}
              onForkHere={session ? onForkAtMessage : undefined}
            />
          ))}

          {session && session.status === 'awaiting_approval' && session.pendingPlan && (
            <Suspense fallback={null}>
              <PlanApprovalBanner session={session} />
            </Suspense>
          )}

          {showDeliverBanner && session && (
            <div className="mt-5 rounded-xl border border-success/30 bg-success/[0.06] px-4 py-3 flex flex-wrap items-center justify-between gap-3 animate-[slide-up_.2s_ease-out]">
              <div className="flex items-center gap-2.5 min-w-0">
                <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
                <div className="min-w-0">
                  <div className="text-ui font-semibold text-fg">
                    {hasGreenCheck ? '验证门禁已验绿 · 准备交付' : '会话已收尾 / 沙盒就绪'}
                  </div>
                  <div className="text-xs text-fg-muted truncate">
                    {session.worktree?.status === 'active'
                      ? `隔离分支 ${session.worktree.branchName} · 可预览 Conventional Commit、Draft PR 或一键合并`
                      : '可一键预览规范提交信息、变更文件清单与 Draft PR 正文'}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <button type="button" disabled={distilling} onClick={() => void distillMemory()} className="btn btn-secondary btn-sm" title="一键将本会话共识与结论蒸馏至跨会话 FTS5 决策账本">
                  <BookMarked className="w-3.5 h-3.5" /> {distilling ? '沉淀中...' : '沉淀记忆'}
                </button>
                <button type="button" onClick={() => void openSkillDistill()} className="btn btn-secondary btn-sm" title="将本会话共识、避坑经验与验绿命令蒸馏为可复用 .agentbridge/skills/SKILL.md">
                  <Sparkles className="w-3.5 h-3.5" /> 蒸馏为 Skill
                </button>
                {session.worktree?.status === 'active' && (
                  <button type="button" onClick={() => onOpenDeliver('worktree')} className="btn btn-secondary btn-sm">
                    <GitBranch className="w-3.5 h-3.5" /> Diff / 合并
                  </button>
                )}
                <button type="button" onClick={() => onOpenDeliver('deliver')} className="btn btn-primary btn-sm">
                  <GitCommitHorizontal className="w-3.5 h-3.5" /> 绿灯交付：提交 / PR 草稿
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {skillDraft && (
        <SkillDistillModal
          draft={skillDraft}
          onChange={(patch) => setSkillDraft((p) => (p ? { ...p, ...patch } : p))}
          onClose={() => setSkillDraft(null)}
          onSubmit={() => void submitSkillDistill()}
        />
      )}
    </div>
  );
}

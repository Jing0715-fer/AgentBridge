import { memo, useEffect, useMemo, useRef } from 'react';
import { CheckCircle2, Copy, Eye, FileCode2, GitBranch, GitCommitHorizontal, GitFork } from 'lucide-react';
import { PROMPT_TEMPLATES } from '@shared/constants';
import type { Agent, Message, Session, WriteProposal } from '@shared/schemas';
import { extractCodeBlocks, formatTimeShort, renderSafeMarkdown } from '@web/utils/markdown';

const MessageCard = memo(function MessageCard({
  msg,
  agent,
  relatedWrites,
  onPreviewHtml,
  onOpenWrites,
  onCopy,
  onForkHere,
}: {
  msg: Message;
  agent?: Agent;
  relatedWrites: WriteProposal[];
  onPreviewHtml: (code: string) => void;
  onOpenWrites: () => void;
  onCopy: (text: string) => void;
  onForkHere?: (messageId: string) => void;
}) {
  const html = useMemo(() => renderSafeMarkdown(msg.content), [msg.content]);
  const codeBlocks = useMemo(() => extractCodeBlocks(msg.content), [msg.content]);
  const htmlBlocks = codeBlocks.filter((b) => b.isHtml);
  const images = Array.isArray(msg.payload?.images)
    ? (msg.payload.images as Array<{ path?: string; url?: string; name?: string }>)
    : [];
  const isHuman = msg.senderId === 'you';
  const isBanner = msg.sourceTransport === 'system-banner';

  if (isBanner) {
    return (
      <div className="my-3 rounded-xl border border-line bg-elevated/60 px-4 py-2.5 text-xs text-fg-2">
        <div className="md-prose" dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    );
  }

  const renderDeliveries = (alignEnd = false) => {
    if (msg.deliveries.length === 0) return null;
    const hasAlert = msg.deliveries.some(
      (d) => d.status === 'failed' || d.status === 'aborted' || d.status === 'interrupted'
    );
    return (
      <div
        className={`mt-2 flex flex-wrap gap-1.5 ${alignEnd ? 'justify-end' : ''} ${
          hasAlert ? 'opacity-100' : 'opacity-65 group-hover:opacity-100 transition-opacity'
        }`}
      >
        {msg.deliveries.map((d) => {
          const isFailed = d.status === 'failed';
          const isStopped = d.status === 'aborted' || d.status === 'interrupted';
          const isDone = d.status === 'delivered';
          const tone = isFailed
            ? 'tone-danger'
            : isStopped
              ? 'tone-warning'
              : isDone
                ? 'tone-neutral'
                : 'tone-accent';
          const dotColor = isFailed
            ? 'bg-danger'
            : isStopped
              ? 'bg-warning'
              : isDone
                ? 'bg-success'
                : 'bg-accent animate-pulse';
          return (
            <span key={d.id} className={`chip font-mono tabular-nums ${tone}`} title={d.error || undefined}>
              <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
              <span>
                @{d.targetAgentId}: {d.status}
              </span>
              {d.durationMs ? <span className="opacity-75">{(d.durationMs / 1000).toFixed(1)}s</span> : null}
            </span>
          );
        })}
      </div>
    );
  };

  if (isHuman) {
    return (
      <article data-msg-id={msg.id} className="group my-3 flex flex-col items-end animate-[slide-up_.18s_ease-out]">
        <div className="max-w-[85%] rounded-2xl rounded-br-md border border-accent/22 bg-accent-soft px-4 py-2.5 shadow-card">
          <div className="md-prose" dangerouslySetInnerHTML={{ __html: html }} />
        </div>

        <div className="mt-1 flex items-center gap-2 px-1 text-2xs text-fg-faint tabular-nums opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          {msg.roundNumber ? <span className="font-mono">R{msg.roundNumber}</span> : null}
          <span className="font-mono">{formatTimeShort(msg.createdAt)}</span>
          {onForkHere && (
            <button
              type="button"
              onClick={() => onForkHere(msg.id)}
              aria-label="从此处分叉会话"
              title="从此处分叉会话"
              className="p-0.5 rounded hover:bg-hover hover:text-fg transition-colors"
            >
              <GitFork className="w-3 h-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => onCopy(msg.content)}
            aria-label="复制消息"
            title="复制全文"
            className="p-0.5 rounded hover:bg-hover hover:text-fg transition-colors"
          >
            <Copy className="w-3 h-3" />
          </button>
        </div>

        {renderDeliveries(true)}
      </article>
    );
  }

  return (
    <article
      data-msg-id={msg.id}
      className="group relative flex gap-3.5 rounded-xl px-3.5 py-3.5 -mx-3.5 hover:bg-hover/40 transition-colors animate-[slide-up_.22s_ease-out]"
    >
      <span
        className="w-7 h-7 mt-0.5 rounded-lg flex items-center justify-center text-2xs font-semibold text-white shrink-0 ring-1 ring-inset ring-white/12 shadow-xs"
        style={{ backgroundColor: agent?.color || 'var(--accent)' }}
      >
        {agent?.avatar || msg.senderId.slice(0, 2).toUpperCase()}
      </span>

      <div className="min-w-0 flex-1">
        <header className="flex items-center justify-between gap-2 mb-1.5">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-ui font-semibold text-fg truncate">{agent?.name || `@${msg.senderId}`}</span>
            <span className="text-xs font-mono text-fg-faint truncate">@{msg.senderId}</span>
            {msg.roundNumber ? <span className="chip tone-neutral font-mono tabular-nums">R{msg.roundNumber}</span> : null}
          </div>
          <div className="flex items-center gap-1.5 text-2xs text-fg-faint tabular-nums shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
            {typeof msg.payload?.durationMs === 'number' && (
              <span className="font-mono">{(Number(msg.payload.durationMs) / 1000).toFixed(1)}s</span>
            )}
            <span className="font-mono">{formatTimeShort(msg.createdAt)}</span>
            {onForkHere && (
              <button
                type="button"
                onClick={() => onForkHere(msg.id)}
                aria-label="从此处分叉会话"
                title="从此处分叉会话"
                className="p-1 rounded-md hover:bg-elevated hover:text-fg transition-colors"
              >
                <GitFork className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onCopy(msg.content)}
              aria-label="复制消息"
              title="复制全文"
              className="p-1 rounded-md hover:bg-elevated hover:text-fg transition-colors"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          </div>
        </header>

        <div className="md-prose" dangerouslySetInnerHTML={{ __html: html }} />

        {htmlBlocks.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {htmlBlocks.map((b, idx) => (
              <button
                key={b.index}
                type="button"
                onClick={() => onPreviewHtml(b.code)}
                className="btn btn-secondary btn-sm text-success border-success/30 hover:border-success/50"
              >
                <Eye className="w-3.5 h-3.5" /> 安全沙箱预览 HTML {htmlBlocks.length > 1 ? `#${idx + 1}` : ''}
              </button>
            ))}
          </div>
        )}

        {images.length > 0 && (
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {images.map((img, i) => {
              const src = img.path
                ? `/api/local-image?path=${encodeURIComponent(img.path)}`
                : img.url && /^https?:\/\//i.test(img.url)
                  ? img.url
                  : null;
              if (!src) return null;
              return (
                <figure key={i} className="rounded-xl border border-line overflow-hidden bg-elevated shadow-card">
                  <img
                    src={src}
                    alt={img.name || 'Generated image'}
                    className="w-full max-h-72 object-contain"
                    loading="lazy"
                  />
                </figure>
              );
            })}
          </div>
        )}

        {relatedWrites.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {relatedWrites.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={onOpenWrites}
                className="inline-flex items-center gap-2 rounded-lg border border-line-strong bg-elevated px-2.5 h-7 text-xs hover:border-accent/50 transition-colors cursor-pointer"
              >
                <FileCode2 className="w-3.5 h-3.5 text-accent-text shrink-0" />
                <span className="font-mono text-fg-2 truncate max-w-[240px]">
                  {w.targetPath.split(/[\\/]/).pop()}
                </span>
                <span className="chip tone-neutral">{w.status}</span>
              </button>
            ))}
          </div>
        )}

        {renderDeliveries(false)}
      </div>
    </article>
  );
});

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
            <img
              src="/logo.png"
              alt="AgentBridge"
              className="relative w-12 h-12 rounded-2xl ring-1 ring-inset ring-white/12 shadow-popover"
            />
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

          {/* M2 Green-Light Delivery & M1 Worktree Banner */}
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
              <div className="flex items-center gap-2 shrink-0">
                {session.worktree?.status === 'active' && (
                  <button
                    type="button"
                    onClick={() => onOpenDeliver('worktree')}
                    className="btn btn-secondary btn-sm"
                  >
                    <GitBranch className="w-3.5 h-3.5" /> Diff / 合并
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenDeliver('deliver')}
                  className="btn btn-primary btn-sm"
                >
                  <GitCommitHorizontal className="w-3.5 h-3.5" /> 绿灯交付：提交 / PR 草稿
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

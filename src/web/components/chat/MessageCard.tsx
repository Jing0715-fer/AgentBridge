import { memo, useMemo, useState } from 'react';
import { ArrowRightLeft, Copy, Eye, FileCode2, GitFork } from 'lucide-react';
import type { Agent, Message, WriteProposal } from '@shared/schemas';
import { extractCodeBlocks, formatTimeShort, renderSafeMarkdown } from '@web/utils/markdown';

function handleDelegatedCodeCopy(e: React.MouseEvent<HTMLDivElement>, onCopy: (text: string) => void) {
  const target = e.target as HTMLElement | null;
  const btn = target?.closest('button[data-copy-code]') as HTMLButtonElement | null;
  if (!btn) return;
  const wrapper = btn.closest('.code-block');
  const codeEl = wrapper?.querySelector('pre code');
  const rawCode = codeEl?.textContent ?? '';
  if (!rawCode) return;
  e.preventDefault();
  e.stopPropagation();
  onCopy(rawCode);
  btn.setAttribute('data-copied', '1');
  btn.textContent = '已复制';
  setTimeout(() => {
    btn.removeAttribute('data-copied');
    btn.textContent = '复制';
  }, 1600);
}

export const MessageCard = memo(function MessageCard({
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
  const attachments = Array.isArray(msg.payload?.attachments)
    ? (msg.payload.attachments as Array<{ id: string; fileName?: string; url?: string }>)
    : [];
  const [lightboxUrl, setLightboxUrl] = useState<{ url: string; name: string } | null>(null);
  const failover =
    msg.payload?.failover && typeof msg.payload.failover === 'object'
      ? (msg.payload.failover as { fromProvider?: string; toProvider?: string; reason?: string })
      : null;
  const isHuman = msg.senderId === 'you';
  const isBanner = msg.sourceTransport === 'system-banner';

  if (isBanner) {
    return (
      <div className="my-3 rounded-xl border border-line bg-elevated/60 px-4 py-2.5 text-xs text-fg-2">
        <div
          className="md-prose"
          onClick={(e) => handleDelegatedCodeCopy(e, onCopy)}
          dangerouslySetInnerHTML={{ __html: html }}
        />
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
          const tone = isFailed ? 'tone-danger' : isStopped ? 'tone-warning' : isDone ? 'tone-neutral' : 'tone-accent';
          const dotColor = isFailed ? 'bg-danger' : isStopped ? 'bg-warning' : isDone ? 'bg-success' : 'bg-accent animate-pulse';
          return (
            <span key={d.id} className={`chip font-mono tabular-nums ${tone}`} title={d.error || undefined}>
              <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
              <span>@{d.targetAgentId}: {d.status}</span>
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
        <div className="max-w-[85%] rounded-2xl rounded-br-md border border-accent/22 bg-accent-soft px-4 py-2.5 shadow-card space-y-2">
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {attachments.map((att) => {
                const src = att.url || `/api/attachments/${att.id}`;
                return (
                  <button
                    key={att.id}
                    type="button"
                    onClick={() => setLightboxUrl({ url: src, name: att.fileName || 'screenshot' })}
                    className="rounded-lg overflow-hidden border border-line bg-surface hover:border-accent/60 transition-colors cursor-pointer"
                  >
                    <img src={src} alt={att.fileName || 'attachment'} className="max-h-36 max-w-[220px] object-cover" loading="lazy" />
                  </button>
                );
              })}
            </div>
          )}
          <div className="md-prose" onClick={(e) => handleDelegatedCodeCopy(e, onCopy)} dangerouslySetInnerHTML={{ __html: html }} />
        </div>
        {lightboxUrl && (
          <div className="overlay z-50" role="dialog" aria-modal="true" onClick={() => setLightboxUrl(null)}>
            <div className="max-w-4xl max-h-[88vh] p-2 rounded-2xl bg-surface border border-line-strong shadow-popover">
              <img src={lightboxUrl.url} alt={lightboxUrl.name} className="max-h-[80vh] w-auto object-contain rounded-xl" />
              <div className="text-center text-xs font-mono text-fg-muted mt-1.5">{lightboxUrl.name}</div>
            </div>
          </div>
        )}
        <div className="mt-1 flex items-center gap-2 px-1 text-2xs text-fg-faint tabular-nums opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          {msg.roundNumber ? <span className="font-mono">R{msg.roundNumber}</span> : null}
          <span className="font-mono">{formatTimeShort(msg.createdAt)}</span>
          {onForkHere && (
            <button type="button" onClick={() => onForkHere(msg.id)} aria-label="从此处分叉会话" title="从此处分叉会话" className="p-0.5 rounded hover:bg-hover hover:text-fg transition-colors">
              <GitFork className="w-3 h-3" />
            </button>
          )}
          <button type="button" onClick={() => onCopy(msg.content)} aria-label="复制消息" title="复制全文" className="p-0.5 rounded hover:bg-hover hover:text-fg transition-colors">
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
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <span className="text-ui font-semibold text-fg truncate">{agent?.name || `@${msg.senderId}`}</span>
            <span className="text-xs font-mono text-fg-faint truncate">@{msg.senderId}</span>
            {msg.roundNumber ? <span className="chip tone-neutral font-mono tabular-nums">R{msg.roundNumber}</span> : null}
            {failover?.fromProvider && failover?.toProvider && (
              <span className="chip tone-warning font-mono" title={failover.reason ? `原 Provider 故障原因: ${failover.reason}` : '跨 Provider 单轮自动降级接管'}>
                <ArrowRightLeft className="w-3 h-3 shrink-0" />
                降级接管: {failover.fromProvider} → {failover.toProvider}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-2xs text-fg-faint tabular-nums shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
            {typeof msg.payload?.durationMs === 'number' && <span className="font-mono">{(Number(msg.payload.durationMs) / 1000).toFixed(1)}s</span>}
            <span className="font-mono">{formatTimeShort(msg.createdAt)}</span>
            {onForkHere && (
              <button type="button" onClick={() => onForkHere(msg.id)} aria-label="从此处分叉会话" title="从此处分叉会话" className="p-1 rounded-md hover:bg-elevated hover:text-fg transition-colors">
                <GitFork className="w-3.5 h-3.5" />
              </button>
            )}
            <button type="button" onClick={() => onCopy(msg.content)} aria-label="复制消息" title="复制全文" className="p-1 rounded-md hover:bg-elevated hover:text-fg transition-colors">
              <Copy className="w-3.5 h-3.5" />
            </button>
          </div>
        </header>

        <div className="md-prose" onClick={(e) => handleDelegatedCodeCopy(e, onCopy)} dangerouslySetInnerHTML={{ __html: html }} />

        {htmlBlocks.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {htmlBlocks.map((b, idx) => (
              <button key={b.index} type="button" onClick={() => onPreviewHtml(b.code)} className="btn btn-secondary btn-sm text-success border-success/30 hover:border-success/50">
                <Eye className="w-3.5 h-3.5" /> 安全沙箱预览 HTML {htmlBlocks.length > 1 ? `#${idx + 1}` : ''}
              </button>
            ))}
          </div>
        )}

        {images.length > 0 && (
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {images.map((img, i) => {
              const src = img.path ? `/api/local-image?path=${encodeURIComponent(img.path)}` : img.url && /^https?:\/\//i.test(img.url) ? img.url : null;
              if (!src) return null;
              return (
                <figure key={i} className="rounded-xl border border-line overflow-hidden bg-elevated shadow-card">
                  <img src={src} alt={img.name || 'Generated image'} className="w-full max-h-72 object-contain" loading="lazy" />
                </figure>
              );
            })}
          </div>
        )}

        {relatedWrites.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {relatedWrites.map((w) => (
              <button key={w.id} type="button" onClick={onOpenWrites} className="inline-flex items-center gap-2 rounded-lg border border-line-strong bg-elevated px-2.5 h-7 text-xs hover:border-accent/50 transition-colors cursor-pointer">
                <FileCode2 className="w-3.5 h-3.5 text-accent-text shrink-0" />
                <span className="font-mono text-fg-2 truncate max-w-[240px]">{w.targetPath.split(/[\\/]/).pop()}</span>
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

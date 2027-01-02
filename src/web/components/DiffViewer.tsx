import { useMemo, useState } from 'react';
import { MessageSquarePlus, Send, Trash2 } from 'lucide-react';
import type { DiffSummary } from '@shared/schemas';

export interface InlineDiffComment {
  lineNumber: number;
  lineText: string;
  body: string;
}

interface SplitRow {
  left: { text: string; kind: 'ctx' | 'del' | 'empty' };
  right: { text: string; kind: 'ctx' | 'add' | 'empty' };
}

function buildSplitRows(diffText: string): SplitRow[] {
  const lines = diffText.split('\n');
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@')) {
      rows.push({ left: { text: line, kind: 'ctx' }, right: { text: line, kind: 'ctx' } });
      i += 1;
      continue;
    }
    if (line.startsWith('-')) {
      const dels: string[] = [];
      const adds: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('-')) {
        dels.push(lines[i]!.slice(1));
        i += 1;
      }
      while (i < lines.length && lines[i]!.startsWith('+')) {
        adds.push(lines[i]!.slice(1));
        i += 1;
      }
      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k += 1) {
        rows.push({
          left: k < dels.length ? { text: dels[k]!, kind: 'del' } : { text: '', kind: 'empty' },
          right: k < adds.length ? { text: adds[k]!, kind: 'add' } : { text: '', kind: 'empty' },
        });
      }
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ left: { text: '', kind: 'empty' }, right: { text: line.slice(1), kind: 'add' } });
      i += 1;
      continue;
    }
    const clean = line.startsWith(' ') ? line.slice(1) : line;
    rows.push({ left: { text: clean, kind: 'ctx' }, right: { text: clean, kind: 'ctx' } });
    i += 1;
  }
  return rows;
}

export function DiffViewer({
  diff,
  compact = false,
  filePath,
  onSubmitReviewComments,
}: {
  diff: DiffSummary | null;
  compact?: boolean;
  filePath?: string;
  onSubmitReviewComments?: (formattedPrompt: string, comments: InlineDiffComment[]) => void;
}) {
  const [mode, setMode] = useState<'unified' | 'split'>('unified');
  const [comments, setComments] = useState<InlineDiffComment[]>([]);
  const [draftLine, setDraftLine] = useState<number | null>(null);
  const [draftText, setDraftText] = useState('');

  const lines = useMemo(() => (diff?.diffText ? diff.diffText.split('\n') : []), [diff?.diffText]);
  const splitRows = useMemo(
    () => (mode === 'split' && diff?.diffText ? buildSplitRows(diff.diffText) : []),
    [mode, diff?.diffText]
  );

  if (!diff || !diff.diffText) return null;

  const canReview = !compact && Boolean(onSubmitReviewComments);

  const addComment = (lineNumber: number, lineText: string) => {
    const clean = draftText.trim();
    if (!clean) return;
    setComments((prev) => [...prev, { lineNumber, lineText, body: clean }]);
    setDraftText('');
    setDraftLine(null);
  };

  const submitAllComments = () => {
    if (!onSubmitReviewComments || comments.length === 0) return;
    const header = `[行内 Diff 评审批注返工${filePath ? ` · ${filePath}` : ''}]`;
    const body = comments
      .map(
        (c, idx) =>
          `${idx + 1}. 第 ${c.lineNumber} 行 \`${c.lineText.trim().slice(0, 120)}\`\n   评审要求：${c.body}`
      )
      .join('\n');
    onSubmitReviewComments(`${header}\n请按以下行内评审意见修正代码并重新验证：\n${body}`, comments);
    setComments([]);
  };

  return (
    <div className="rounded-xl border border-line bg-[var(--code-bg)] overflow-hidden text-xs font-mono">
      <div className="flex items-center justify-between gap-2 flex-wrap px-3 py-1.5 bg-elevated border-b border-line">
        <div className="flex items-center gap-2 tabular-nums">
          <span className="text-success font-medium">+{diff.added}</span>
          <span className="text-danger font-medium">-{diff.removed}</span>
          <span className="text-fg-faint">{diff.isNewFile ? '新文件' : `${diff.hunks} hunks`}</span>
          {canReview && comments.length > 0 && (
            <button
              type="button"
              onClick={submitAllComments}
              className="btn btn-primary btn-sm h-6 px-2 font-sans"
            >
              <Send className="w-3 h-3" /> 打包 {comments.length} 条批注发回返工
            </button>
          )}
        </div>
        {!compact && (
          <div className="flex items-center gap-0.5 rounded-md bg-canvas/80 p-0.5">
            <button
              type="button"
              onClick={() => setMode('unified')}
              className={`px-2 py-0.5 rounded text-2xs font-sans font-medium transition-all cursor-pointer ${
                mode === 'unified' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
              }`}
            >
              内联 Diff
            </button>
            <button
              type="button"
              onClick={() => setMode('split')}
              className={`px-2 py-0.5 rounded text-2xs font-sans font-medium transition-all cursor-pointer ${
                mode === 'split' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
              }`}
            >
              并排对照
            </button>
          </div>
        )}
      </div>

      {mode === 'unified' ? (
        <div className="max-h-72 overflow-auto py-1.5 leading-relaxed">
          {lines.map((line, i) => {
            const lineNum = i + 1;
            const cls = line.startsWith('@@')
              ? 'text-info bg-info/10'
              : line.startsWith('+') && !line.startsWith('+++')
                ? 'text-success bg-success/10'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'text-danger bg-danger/10'
                  : 'text-fg-2';
            const lineComments = comments.filter((c) => c.lineNumber === lineNum);
            return (
              <div key={i}>
                <div className={`group flex items-start whitespace-pre px-3 ${cls}`}>
                  <span className="w-8 shrink-0 select-none text-right pr-2 text-2xs text-fg-faint tabular-nums">
                    {lineNum}
                  </span>
                  {canReview && (
                    <button
                      type="button"
                      onClick={() => {
                        setDraftLine(draftLine === lineNum ? null : lineNum);
                        setDraftText('');
                      }}
                      title="在此行添加评审批注"
                      aria-label={`批注第 ${lineNum} 行`}
                      className="mr-1.5 mt-0.5 opacity-0 group-hover:opacity-100 focus:opacity-100 text-accent-text hover:text-fg transition-opacity shrink-0 cursor-pointer"
                    >
                      <MessageSquarePlus className="w-3 h-3" />
                    </button>
                  )}
                  <span className="flex-1">{line || ' '}</span>
                </div>
                {lineComments.map((c, cIdx) => (
                  <div
                    key={cIdx}
                    className="mx-6 my-1 rounded-lg border border-accent/35 bg-accent-soft px-2.5 py-1.5 font-sans text-xs text-fg flex items-center justify-between gap-2"
                  >
                    <span>批注：{c.body}</span>
                    <button
                      type="button"
                      onClick={() => setComments((prev) => prev.filter((x) => x !== c))}
                      aria-label="删除批注"
                      className="text-fg-faint hover:text-danger cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
                {draftLine === lineNum && (
                  <div className="mx-6 my-1 rounded-lg border border-line-strong bg-surface p-2 font-sans flex items-center gap-2">
                    <input
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addComment(lineNum, line);
                        }
                      }}
                      placeholder={`针对第 ${lineNum} 行的修改建议...`}
                      className="input h-7 text-xs flex-1"
                      autoFocus
                    />
                    <button
                      type="button"
                      onClick={() => addComment(lineNum, line)}
                      className="btn btn-primary btn-sm h-7"
                    >
                      添加
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="max-h-72 overflow-auto py-1.5 leading-relaxed">
          {splitRows.map((row, i) => (
            <div key={i} className="grid grid-cols-2 divide-x divide-line">
              <div
                className={`px-3 whitespace-pre-wrap break-all ${
                  row.left.kind === 'del' ? 'text-danger bg-danger/10' : 'text-fg-2'
                }`}
              >
                {row.left.text || ' '}
              </div>
              <div
                className={`px-3 whitespace-pre-wrap break-all ${
                  row.right.kind === 'add' ? 'text-success bg-success/10' : 'text-fg-2'
                }`}
              >
                {row.right.text || ' '}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

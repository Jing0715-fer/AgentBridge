import { useMemo, useState } from 'react';
import type { DiffSummary } from '@shared/schemas';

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
      rows.push({
        left: { text: line, kind: 'ctx' },
        right: { text: line, kind: 'ctx' },
      });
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
      rows.push({
        left: { text: '', kind: 'empty' },
        right: { text: line.slice(1), kind: 'add' },
      });
      i += 1;
      continue;
    }
    const clean = line.startsWith(' ') ? line.slice(1) : line;
    rows.push({
      left: { text: clean, kind: 'ctx' },
      right: { text: clean, kind: 'ctx' },
    });
    i += 1;
  }
  return rows;
}

export function DiffViewer({ diff, compact = false }: { diff: DiffSummary | null; compact?: boolean }) {
  const [mode, setMode] = useState<'unified' | 'split'>('unified');
  const lines = useMemo(() => (diff?.diffText ? diff.diffText.split('\n') : []), [diff?.diffText]);
  const splitRows = useMemo(
    () => (mode === 'split' && diff?.diffText ? buildSplitRows(diff.diffText) : []),
    [mode, diff?.diffText]
  );

  if (!diff || !diff.diffText) return null;

  return (
    <div className="rounded-xl border border-line bg-[var(--code-bg)] overflow-hidden text-xs font-mono">
      <div className="flex items-center justify-between px-3 py-1.5 bg-elevated border-b border-line">
        <div className="flex items-center gap-2 tabular-nums">
          <span className="text-success font-medium">+{diff.added}</span>
          <span className="text-danger font-medium">-{diff.removed}</span>
          <span className="text-fg-faint">{diff.isNewFile ? '新文件' : `${diff.hunks} hunks`}</span>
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
            const cls = line.startsWith('@@')
              ? 'text-info bg-info/10'
              : line.startsWith('+') && !line.startsWith('+++')
                ? 'text-success bg-success/10'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'text-danger bg-danger/10'
                  : 'text-fg-2';
            return (
              <div key={i} className={`flex whitespace-pre px-3 ${cls}`}>
                <span className="w-8 shrink-0 select-none text-right pr-3 text-2xs text-fg-faint tabular-nums">
                  {i + 1}
                </span>
                <span className="flex-1">{line || ' '}</span>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="max-h-72 overflow-auto grid grid-cols-2 divide-x divide-line leading-relaxed">
          <div>
            {splitRows.map((r, i) => (
              <div
                key={i}
                className={`px-2.5 whitespace-pre overflow-x-hidden text-ellipsis ${
                  r.left.kind === 'del'
                    ? 'bg-danger/12 text-danger'
                    : r.left.kind === 'empty'
                      ? 'bg-elevated/40 text-transparent'
                      : 'text-fg-2'
                }`}
              >
                {r.left.text || ' '}
              </div>
            ))}
          </div>
          <div>
            {splitRows.map((r, i) => (
              <div
                key={i}
                className={`px-2.5 whitespace-pre overflow-x-hidden text-ellipsis ${
                  r.right.kind === 'add'
                    ? 'bg-success/12 text-success'
                    : r.right.kind === 'empty'
                      ? 'bg-elevated/40 text-transparent'
                      : 'text-fg-2'
                }`}
              >
                {r.right.text || ' '}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { ArrowUp, Check, FileText, Folder, X } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { formatBytes } from '@web/utils/markdown';

interface Entry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

export function WorkspaceFilePicker({
  open,
  initialDir,
  selected,
  onToggleFile,
  onClose,
}: {
  open: boolean;
  initialDir: string;
  selected: string[];
  onToggleFile: (filePath: string) => void;
  onClose: () => void;
}) {
  const [dir, setDir] = useState(initialDir);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const loadDir = async (targetDir: string) => {
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch<{ dir: string; entries: Entry[] }>(
        `/api/workspace/files?dir=${encodeURIComponent(targetDir)}`
      );
      setDir(res.dir);
      setEntries(res.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取目录失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void loadDir(initialDir);
  }, [open, initialDir]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const goParent = () => {
    const clean = dir.replace(/[\\/]+$/, '');
    const idx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'));
    if (idx > 2) void loadDir(clean.slice(0, idx));
  };

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="选择工作区文件"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="panel w-full max-w-xl max-h-[78vh] flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-line shrink-0">
          <span className="text-sm font-semibold tracking-tight text-fg">工作区文件选择器</span>
          <button type="button" onClick={onClose} aria-label="关闭" className="btn btn-ghost btn-icon-sm">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-2.5 px-4 py-2 border-b border-line bg-elevated/60 shrink-0">
          <button type="button" onClick={goParent} className="btn btn-secondary btn-sm shrink-0">
            <ArrowUp className="w-3.5 h-3.5" /> 上级
          </button>
          <span className="font-mono text-xs text-fg-2 truncate flex-1">{dir}</span>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-0.5 text-ui">
          {loading ? (
            <div className="py-12 text-center text-xs text-fg-muted">加载目录中...</div>
          ) : error ? (
            <div className="py-10 px-4 text-center text-xs text-danger">{error}</div>
          ) : entries.length === 0 ? (
            <div className="py-10 text-center text-xs text-fg-muted">空目录</div>
          ) : (
            entries.map((ent) => {
              const isSelected = selected.includes(ent.path);
              return (
                <button
                  key={ent.path}
                  type="button"
                  onClick={() => (ent.isDir ? void loadDir(ent.path) : onToggleFile(ent.path))}
                  className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 h-8 text-left transition-colors cursor-pointer ${
                    isSelected ? 'bg-accent-soft text-fg' : 'hover:bg-hover/70 text-fg-2'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    {ent.isDir ? (
                      <Folder className="w-4 h-4 text-warning shrink-0" />
                    ) : (
                      <FileText className="w-4 h-4 text-fg-faint shrink-0" />
                    )}
                    <span className="truncate font-mono text-xs">{ent.name}</span>
                  </span>
                  <span className="flex items-center gap-2 shrink-0 text-2xs font-mono tabular-nums text-fg-faint">
                    {!ent.isDir && formatBytes(ent.size)}
                    {isSelected && <Check className="w-3.5 h-3.5 text-accent-text" />}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="shrink-0 px-4 py-2.5 border-t border-line bg-elevated/40 flex items-center justify-between text-xs">
          <span className="text-fg-muted tabular-nums">已附加 {selected.length} 个文件</span>
          <button type="button" onClick={onClose} className="btn btn-primary btn-sm">
            完成
          </button>
        </div>
      </div>
    </div>
  );
}

import { useMemo, useRef, useState } from 'react';
import { FolderOpen, ImagePlus, Paperclip, Send, Sparkles, X } from 'lucide-react';
import type { Agent } from '@shared/schemas';
import { WorkspaceFilePicker } from '../WorkspaceFilePicker';

export interface UploadedImageItem {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
}

export interface ComposerSkillHint {
  id: string;
  name: string;
  description: string;
}

export interface ComposerDockProps {
  agents: Agent[];
  input: string;
  onInputChange: (val: string) => void;
  senderId: string;
  onSenderChange: (id: string) => void;
  attachedFiles: string[];
  onToggleFile: (filePath: string) => void;
  onRemoveFile: (filePath: string) => void;
  attachedImages?: UploadedImageItem[];
  onUploadImages?: (files: File[]) => void;
  onRemoveImage?: (id: string) => void;
  uploadingImages?: boolean;
  skills?: ComposerSkillHint[];
  initialWorkspaceDir: string;
  sending: boolean;
  onSend: () => void;
}

export function ComposerDock({
  agents,
  input,
  onInputChange,
  senderId,
  onSenderChange,
  attachedFiles,
  onToggleFile,
  onRemoveFile,
  attachedImages = [],
  onUploadImages,
  onRemoveImage,
  uploadingImages = false,
  skills = [],
  initialWorkspaceDir,
  sending,
  onSend,
}: ComposerDockProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const slashMatch = useMemo(() => {
    const m = input.match(/(?:^|\s)\/([a-zA-Z0-9_-]*)$/);
    if (!m || skills.length === 0) return null;
    const q = (m[1] || '').toLowerCase();
    const matched = skills
      .filter((s) => !q || s.id.toLowerCase().includes(q) || s.name.toLowerCase().includes(q))
      .slice(0, 6);
    return matched.length > 0 ? { query: m[1] || '', matched } : null;
  }, [input, skills]);

  const applySkill = (skillId: string) => {
    onInputChange(input.replace(/(^|\s)\/[a-zA-Z0-9_-]*$/, `$1/${skillId} `));
  };

  const handleImageFiles = (list: FileList | File[] | null) => {
    if (!list || !onUploadImages) return;
    const imgs = Array.from(list).filter((f) => f.type.startsWith('image/'));
    if (imgs.length > 0) onUploadImages(imgs);
  };

  const canSend = (Boolean(input.trim()) || attachedImages.length > 0) && !sending && !uploadingImages;

  return (
    <>
      <div className="shrink-0 px-4 sm:px-6 pb-4 pt-2 bg-gradient-to-t from-canvas via-canvas/95 to-transparent">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (e.dataTransfer.types.includes('Files')) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            handleImageFiles(e.dataTransfer.files);
          }}
          className={`relative max-w-3xl mx-auto rounded-2xl border bg-elevated shadow-card transition-[border-color,box-shadow] duration-150 focus-within:border-accent/55 focus-within:ring-3 focus-within:ring-accent/15 ${
            dragOver ? 'border-accent ring-3 ring-accent/25' : 'border-line-strong'
          }`}
        >
          {slashMatch && (
            <div
              data-testid="skill-slash-menu"
              className="absolute bottom-full left-3 right-3 mb-2 rounded-xl border border-line-strong bg-surface shadow-popover p-1.5 z-30 space-y-0.5"
            >
              <div className="px-2 py-1 text-2xs font-medium text-fg-faint flex items-center gap-1.5">
                <Sparkles className="w-3 h-3 text-accent-text" />
                <span>插入项目 Skill（自动注入上下文规范）</span>
              </div>
              {slashMatch.matched.map((sk) => (
                <button
                  key={sk.id}
                  type="button"
                  onClick={() => applySkill(sk.id)}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-hover flex items-center justify-between gap-2 cursor-pointer"
                >
                  <span className="font-mono text-xs font-medium text-accent-text">/{sk.id}</span>
                  <span className="text-xs text-fg-muted truncate flex-1">{sk.description || sk.name}</span>
                </button>
              ))}
            </div>
          )}

          {(attachedFiles.length > 0 || attachedImages.length > 0) && (
            <div className="px-3.5 pt-2.5 flex flex-wrap items-center gap-2">
              {attachedImages.map((img) => (
                <div
                  key={img.id}
                  className="relative group rounded-lg border border-line-strong bg-surface p-1 flex items-center gap-1.5 pr-6"
                >
                  <img
                    src={img.url}
                    alt={img.fileName}
                    className="w-8 h-8 rounded object-cover border border-line shrink-0"
                  />
                  <span className="text-2xs font-mono text-fg-2 max-w-[120px] truncate">{img.fileName}</span>
                  {onRemoveImage && (
                    <button
                      type="button"
                      onClick={() => onRemoveImage(img.id)}
                      aria-label="移除截图"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 text-fg-faint hover:text-danger transition-colors cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              ))}
              {attachedFiles.map((f) => (
                <span
                  key={f}
                  className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-surface px-2 h-6 text-xs font-mono text-fg-2"
                >
                  <Paperclip className="w-3 h-3 text-accent-text shrink-0" />
                  <span className="max-w-[200px] truncate">{f.split(/[\\/]/).pop()}</span>
                  <button
                    type="button"
                    onClick={() => onRemoveFile(f)}
                    aria-label="移除附件"
                    className="text-fg-faint hover:text-danger transition-colors cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            rows={2}
            value={input}
            onChange={(e) => onInputChange(e.target.value)}
            onPaste={(e) => {
              const items = e.clipboardData?.items;
              if (!items) return;
              const imgs: File[] = [];
              for (const it of Array.from(items)) {
                if (it.type.startsWith('image/')) {
                  const file = it.getAsFile();
                  if (file) imgs.push(file);
                }
              }
              if (imgs.length > 0) {
                e.preventDefault();
                handleImageFiles(imgs);
              }
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Tab' && slashMatch?.matched[0]) {
                e.preventDefault();
                applySkill(slashMatch.matched[0].id);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder="输入消息（支持 @agent、/skill 指令、Ctrl+V 粘贴或拖拽截图，Enter 发送）..."
            className="w-full bg-transparent px-3.5 pt-3 pb-2 text-ui text-fg placeholder:text-fg-faint resize-none max-h-40 focus:outline-none focus-visible:shadow-none"
          />

          <div className="flex items-center justify-between gap-2 flex-wrap px-2.5 pb-2.5 pt-1.5 border-t border-line/70">
            <div className="flex items-center gap-1 flex-wrap">
              {agents
                .filter((a) => a.id !== 'you')
                .map((ag) => (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() =>
                      onInputChange(
                        input.includes(`@${ag.handle}`) ? input : `${input ? input + ' ' : ''}@${ag.handle} `
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-md px-2 h-6 text-xs font-mono text-fg-muted hover:bg-hover hover:text-fg transition-colors cursor-pointer"
                  >
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: ag.color }} />
                    <span>@{ag.handle}</span>
                  </button>
                ))}
            </div>

            <div className="flex items-center gap-1.5">
              {onUploadImages && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      handleImageFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={uploadingImages}
                    onClick={() => fileInputRef.current?.click()}
                    className="btn btn-ghost btn-sm h-7 px-2"
                    title="上传截图（支持 Ctrl+V 粘贴或拖拽）"
                  >
                    <ImagePlus className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">{uploadingImages ? '上传中...' : '截图'}</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                className="btn btn-ghost btn-sm h-7 px-2"
                title="附加工作区文件"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">文件</span>
              </button>
              <select
                aria-label="发言身份"
                value={senderId}
                onChange={(e) => onSenderChange(e.target.value)}
                className="select h-7 text-xs bg-surface/80 border-line"
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    以 @{a.handle} 发言
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={onSend}
                disabled={!canSend}
                className="btn btn-primary btn-sm h-7 px-3"
              >
                <Send className="w-3 h-3" />
                <span>发送</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <WorkspaceFilePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        selected={attachedFiles}
        onToggleFile={onToggleFile}
        initialDir={initialWorkspaceDir}
      />
    </>
  );
}

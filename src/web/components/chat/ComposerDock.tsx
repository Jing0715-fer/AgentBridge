import { useState } from 'react';
import { FolderOpen, Paperclip, Send, X } from 'lucide-react';
import type { Agent } from '@shared/schemas';
import { WorkspaceFilePicker } from '../WorkspaceFilePicker';

export interface ComposerDockProps {
  agents: Agent[];
  input: string;
  onInputChange: (val: string) => void;
  senderId: string;
  onSenderChange: (id: string) => void;
  attachedFiles: string[];
  onToggleFile: (filePath: string) => void;
  onRemoveFile: (filePath: string) => void;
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
  initialWorkspaceDir,
  sending,
  onSend,
}: ComposerDockProps) {
  const [pickerOpen, setPickerOpen] = useState(false);

  return (
    <>
      <div className="shrink-0 px-4 sm:px-6 pb-4 pt-2 bg-gradient-to-t from-canvas via-canvas/95 to-transparent">
        <div className="max-w-3xl mx-auto rounded-2xl border border-line-strong bg-elevated shadow-card transition-[border-color,box-shadow] duration-150 focus-within:border-accent/55 focus-within:ring-3 focus-within:ring-accent/15">
          {attachedFiles.length > 0 && (
            <div className="px-3.5 pt-2.5 flex flex-wrap gap-1.5">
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
                    className="text-fg-faint hover:text-danger transition-colors"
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
            onKeyDown={(e) => {
              // CJK IME safety guard: never submit while composing Pinyin/Wubi!
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder="输入消息（支持 @gemini / @codex / @workbuddy / @claude，Enter 发送，Shift+Enter 换行）..."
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
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                className="btn btn-ghost btn-sm h-7 px-2"
                title="附加工作区文件"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">附件</span>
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
                disabled={sending || !input.trim()}
                onClick={onSend}
                className="btn btn-primary btn-sm h-7 px-3"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{sending ? '发送中' : '发送'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <WorkspaceFilePicker
        open={pickerOpen}
        initialDir={initialWorkspaceDir}
        selected={attachedFiles}
        onToggleFile={onToggleFile}
        onClose={() => setPickerOpen(false)}
      />
    </>
  );
}

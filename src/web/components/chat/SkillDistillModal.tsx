import { Sparkles, X } from 'lucide-react';

export interface SkillDraftState {
  skillId: string;
  targetPath: string;
  markdown: string;
  loading: boolean;
  submitting: boolean;
}

export function SkillDistillModal({
  draft,
  onChange,
  onClose,
  onSubmit,
}: {
  draft: SkillDraftState;
  onChange: (patch: Partial<SkillDraftState>) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <div className="overlay z-50" role="dialog" aria-modal="true" onClick={onClose}>
      <div
        className="w-full max-w-2xl rounded-2xl border border-line-strong bg-surface p-4 shadow-popover space-y-3"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-accent-text shrink-0" />
            <h3 className="text-sm font-semibold text-fg truncate">自进化 Skill 蒸馏预览</h3>
          </div>
          <button type="button" onClick={onClose} className="btn btn-ghost btn-icon" aria-label="关闭">
            <X className="w-4 h-4" />
          </button>
        </div>
        {draft.loading ? (
          <div className="py-10 text-center text-xs text-fg-muted">正在汇总本会话共识、避坑记录与验绿门禁...</div>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="space-y-1 text-xs">
                <span className="text-fg-muted">Skill ID（斜杠触发名）</span>
                <input
                  value={draft.skillId}
                  onChange={(e) => onChange({ skillId: e.target.value })}
                  className="input font-mono"
                />
              </label>
              <div className="space-y-1 text-xs min-w-0">
                <span className="text-fg-muted">目标路径（经写盘审批队列落盘）</span>
                <div className="input font-mono text-fg-muted truncate" title={draft.targetPath}>
                  .agentbridge/skills/{draft.skillId || 'skill'}/SKILL.md
                </div>
              </div>
            </div>
            <label className="block space-y-1 text-xs">
              <span className="text-fg-muted">SKILL.md 正文（已自动执行 DLP 脱敏，可编辑后提交）</span>
              <textarea
                rows={12}
                value={draft.markdown}
                onChange={(e) => onChange({ markdown: e.target.value })}
                className="input font-mono text-xs h-auto py-2 leading-relaxed"
              />
            </label>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className="btn btn-ghost btn-sm">
                取消
              </button>
              <button
                type="button"
                disabled={draft.submitting || !draft.skillId.trim() || !draft.markdown.trim()}
                onClick={onSubmit}
                className="btn btn-primary btn-sm"
              >
                {draft.submitting ? '提交中...' : '提交至写盘审批队列'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

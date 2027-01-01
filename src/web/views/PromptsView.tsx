import { Play, Sparkles } from 'lucide-react';
import { DEBATE_PRESETS, PROMPT_TEMPLATES } from '@shared/constants';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export function PromptsView() {
  const templates = useAppStore((s) => (s.promptTemplates.length > 0 ? s.promptTemplates : PROMPT_TEMPLATES));
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const pushToast = useAppStore((s) => s.pushToast);

  const launchTemplate = async (tpl: { title: string; preset: string; prompt: string }) => {
    try {
      const sess = await apiFetch<{ id: string }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({
          title: tpl.title,
          goal: tpl.prompt,
          debatePreset: tpl.preset,
          participants: ['gemini', 'codex', 'workbuddy'],
          executionEngine: 'autonomous',
          sessionMode: 'multi_agent',
        }),
      });
      setActiveSessionId(sess.id);
      pushToast({ level: 'success', message: `已基于模板创建会话「${tpl.title}」` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建失败' });
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="px-5 py-3.5 border-b border-line bg-surface/70 shrink-0">
        <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-accent-text" />
          <span>协作模板与讨论阵型库</span>
        </h1>
        <p className="text-xs text-fg-muted mt-0.5">一键启动标准化的多 Agent 协作会话</p>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {templates.map((tpl) => (
            <div
              key={tpl.id}
              className="card p-4 flex flex-col justify-between gap-4 transition-all duration-150 hover:border-accent/45 hover:-translate-y-px"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold tracking-tight text-fg">{tpl.title}</span>
                  <span className="chip tone-accent">{tpl.category}</span>
                </div>
                <p className="mt-2 text-ui text-fg-2 leading-relaxed">{tpl.prompt}</p>
              </div>
              <div className="flex justify-end">
                <button type="button" onClick={() => void launchTemplate(tpl)} className="btn btn-primary btn-sm">
                  <Play className="w-3 h-3 fill-current" /> 基于此模板新建会话
                </button>
              </div>
            </div>
          ))}
        </div>

        <div className="space-y-3">
          <h2 className="section-label px-0.5">内置 5 套多 Agent 角色阵型</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {Object.values(DEBATE_PRESETS).map((p) => (
              <div key={p.id} className="card p-4 space-y-1.5">
                <div className="text-ui font-semibold text-fg">{p.label}</div>
                <div className="text-xs text-fg-muted leading-relaxed">{p.desc}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

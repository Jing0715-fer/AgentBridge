import { Suspense, lazy, useState } from 'react';
import { BookOpen, Play, Sparkles, Workflow } from 'lucide-react';
import { DEBATE_PRESETS, PROMPT_TEMPLATES } from '@shared/constants';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

const SkillsWorkflowsPanel = lazy(() =>
  import('@web/components/SkillsWorkflowsPanel').then((m) => ({ default: m.SkillsWorkflowsPanel }))
);

export function PromptsView() {
  const templates = useAppStore((s) => (s.promptTemplates.length > 0 ? s.promptTemplates : PROMPT_TEMPLATES));
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const setView = useAppStore((s) => s.setView);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<'templates' | 'skills' | 'workflows'>('templates');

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
      setView('chat');
      pushToast({ level: 'success', message: `已基于模板创建会话「${tpl.title}」` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建失败' });
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="px-5 py-3.5 border-b border-line bg-surface/70 shrink-0 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-accent-text" />
            <span>模板 · 项目 Skills · Workflow 流水线中心</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5">
            一键启动协作模板、管理工作区 SKILL.md 规范与多阶段 Playbook 门禁流水线
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-lg bg-elevated p-1" role="tablist">
          {[
            { id: 'templates', label: '快捷模板', icon: <Sparkles className="w-3.5 h-3.5" /> },
            { id: 'skills', label: '项目 Skills', icon: <BookOpen className="w-3.5 h-3.5" /> },
            { id: 'workflows', label: 'Workflow Playbooks', icon: <Workflow className="w-3.5 h-3.5" /> },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id as typeof tab)}
              className={`inline-flex items-center gap-1.5 px-3 h-7 rounded-md text-xs font-medium cursor-pointer transition-all ${
                tab === t.id ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
              }`}
            >
              <span className={tab === t.id ? 'text-accent-text' : ''}>{t.icon}</span>
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-6">
        {tab === 'templates' ? (
          <>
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
          </>
        ) : (
          <Suspense fallback={<div className="py-12 text-center text-xs text-fg-muted">加载工作流模块中...</div>}>
            <SkillsWorkflowsPanel mode={tab} />
          </Suspense>
        )}
      </div>
    </div>
  );
}

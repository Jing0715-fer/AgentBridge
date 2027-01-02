import { useState } from 'react';
import { Bot, Plus, Trash2 } from 'lucide-react';
import type { Agent } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export interface CustomAgentsSectionProps {
  endpoints: Array<{ id: string; providerId: string; name: string; defaultModel: string }>;
  customAgents: Agent[];
  onChanged: () => Promise<void>;
}

export function CustomAgentsSection({ endpoints, customAgents, onChanged }: CustomAgentsSectionProps) {
  const pushToast = useAppStore((s) => s.pushToast);
  const refreshState = useAppStore((s) => s.refreshState);
  const [form, setForm] = useState({
    handle: '',
    name: '',
    role: '专精代码与架构分析的模型池成员',
    providerId: 'pool:auto:coding',
    color: '#38bdf8',
  });

  const addCustomAgent = async () => {
    if (!form.handle.trim() || !form.name.trim()) {
      pushToast({ level: 'warn', message: '请填写虚拟 Agent 的 @handle 与名称' });
      return;
    }
    try {
      await apiFetch('/api/agents/custom', {
        method: 'POST',
        body: JSON.stringify({
          handle: form.handle.trim().toLowerCase(),
          name: form.name.trim(),
          role: form.role.trim(),
          providerId: form.providerId,
          color: form.color,
        }),
      });
      setForm((p) => ({ ...p, handle: '', name: '' }));
      pushToast({ level: 'success', message: '已创建自定义虚拟 Agent，立即可在聊天中 @提及' });
      await Promise.all([onChanged(), refreshState()]);
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建失败' });
    }
  };

  return (
    <div className="card p-4 space-y-3">
      <div className="flex items-center gap-1.5 text-ui font-semibold text-fg">
        <Bot className="w-4 h-4 text-accent-text" />
        <span>自定义虚拟 @agent（绑定固定端点或自动智能路由）</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <input
          value={form.handle}
          onChange={(e) => setForm((p) => ({ ...p, handle: e.target.value }))}
          placeholder="handle（如 deepseek / vision）"
          className="input font-mono text-xs"
        />
        <input
          value={form.name}
          onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
          placeholder="显示名（如 DeepSeek Reviewer）"
          className="input text-xs"
        />
        <select
          value={form.providerId}
          onChange={(e) => setForm((p) => ({ ...p, providerId: e.target.value }))}
          className="select text-xs font-mono"
        >
          <option value="pool:auto:coding">auto:coding（自动编码路由）</option>
          <option value="pool:auto:vision">auto:vision（自动视觉路由）</option>
          <option value="pool:auto:reasoning">auto:reasoning（自动推理路由）</option>
          <option value="pool:auto:fast">auto:fast（自动极速路由）</option>
          {endpoints.map((ep) => (
            <option key={ep.id} value={ep.providerId}>
              {ep.name} ({ep.defaultModel})
            </option>
          ))}
        </select>
      </div>
      <div className="flex items-center gap-2">
        <input
          value={form.role}
          onChange={(e) => setForm((p) => ({ ...p, role: e.target.value }))}
          placeholder="角色定位提示词"
          className="input flex-1 text-xs"
        />
        <button type="button" onClick={() => void addCustomAgent()} className="btn btn-primary btn-sm shrink-0">
          <Plus className="w-3.5 h-3.5" /> 创建 @agent
        </button>
      </div>

      {customAgents.length > 0 && (
        <div className="flex flex-wrap gap-2 pt-1">
          {customAgents.map((ag) => (
            <span
              key={ag.id}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-elevated px-2.5 h-7 text-xs"
            >
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: ag.color }} />
              <span className="font-mono font-medium text-fg">@{ag.handle}</span>
              <span className="text-fg-faint font-mono text-2xs">({ag.providerId})</span>
              <button
                type="button"
                onClick={async () => {
                  await apiFetch(`/api/agents/custom/${ag.id}`, { method: 'DELETE' });
                  await Promise.all([onChanged(), refreshState()]);
                }}
                aria-label={`删除 ${ag.handle}`}
                className="text-fg-faint hover:text-danger ml-0.5 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

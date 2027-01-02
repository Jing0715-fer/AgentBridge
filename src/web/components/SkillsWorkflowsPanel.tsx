import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, FolderGit2, Layers, Play, RotateCcw, Sparkles, Square, Workflow } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

interface SkillItem {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  globs: string[];
  recommendedAgent: string | null;
  capabilityTag: string | null;
  source: 'builtin' | 'workspace';
}

interface WorkflowDef {
  id: string;
  name: string;
  description: string;
  source: 'builtin' | 'workspace';
  isolateWorktree: boolean;
  stages: Array<{ id: string; name: string; gate: string; skillIds: string[]; capabilityTag?: string }>;
}

interface WorkflowRunBundle {
  run: {
    id: string;
    workflowId: string;
    workflowName: string;
    sessionId: string;
    status: string;
    currentStageIndex: number;
    totalStages: number;
    inputPrompt: string;
    error: string | null;
    createdAt: string;
  };
  stages: Array<{
    id: string;
    stageIndex: number;
    stageName: string;
    resolvedProvider: string | null;
    gate: string;
    status: string;
    attempts: number;
    outputSummary: string | null;
  }>;
}

export function SkillsWorkflowsPanel({ mode }: { mode: 'skills' | 'workflows' }) {
  const config = useAppStore((s) => s.config);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const setView = useAppStore((s) => s.setView);
  const pushToast = useAppStore((s) => s.pushToast);

  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowDef[]>([]);
  const [runs, setRuns] = useState<WorkflowRunBundle[]>([]);
  const [selectedWfId, setSelectedWfId] = useState('');
  const [wfInput, setWfInput] = useState('');
  const [isolateWt, setIsolateWt] = useState(false);
  const [starting, setStarting] = useState(false);
  const [gateNote, setGateNote] = useState('');

  const repoDir = config?.writePolicy.defaultWorkspace || '';

  const loadData = useCallback(async () => {
    const q = repoDir ? `?repoDir=${encodeURIComponent(repoDir)}` : '';
    try {
      const [skRes, wfRes, runRes] = await Promise.all([
        apiFetch<{ skills: SkillItem[] }>(`/api/skills${q}`),
        apiFetch<{ workflows: WorkflowDef[] }>(`/api/workflows${q}`),
        apiFetch<{ runs: WorkflowRunBundle[] }>('/api/workflows/runs?limit=15'),
      ]);
      setSkills(skRes.skills || []);
      const wfList = wfRes.workflows || [];
      setWorkflows(wfList);
      if (!selectedWfId && wfList[0]) setSelectedWfId(wfList[0].id);
      setRuns(runRes.runs || []);
    } catch {}
  }, [repoDir, selectedWfId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const startWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWfId || !wfInput.trim()) {
      pushToast({ level: 'warn', message: '请选择 Playbook 并输入任务描述' });
      return;
    }
    setStarting(true);
    try {
      const res = await apiFetch<WorkflowRunBundle>(`/api/workflows/${selectedWfId}/run`, {
        method: 'POST',
        body: JSON.stringify({ input: wfInput.trim(), repoDir, isolateWorktree: isolateWt }),
      });
      setWfInput('');
      pushToast({ level: 'success', message: `已启动 Workflow「${res.run.workflowName}」` });
      await loadData();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '启动失败' });
    } finally {
      setStarting(false);
    }
  };

  if (mode === 'skills') {
    return (
      <div className="space-y-4">
        <div className="card p-3.5 flex items-center justify-between gap-2 flex-wrap">
          <div className="text-xs text-fg-muted">
            自动扫描工作区 <code className="font-mono text-fg-2">.agentbridge/skills/*/SKILL.md</code> 与内置技能，可在聊天框键入{' '}
            <code className="font-mono text-accent-text">/skill-id</code> 显式调用或按文件路径自动召回。
          </div>
          <span className="chip tone-accent font-mono">共 {skills.length} 项 Skill</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {skills.map((sk) => (
            <div key={sk.id} className="card p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Sparkles className="w-3.5 h-3.5 text-accent-text shrink-0" />
                  <span className="text-ui font-semibold text-fg truncate">{sk.name}</span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="chip tone-neutral font-mono">/{sk.id}</span>
                  <span className={`chip ${sk.source === 'workspace' ? 'tone-success' : 'tone-info'}`}>
                    {sk.source === 'workspace' ? '工作区' : '内置'}
                  </span>
                </div>
              </div>
              <p className="text-xs text-fg-2 leading-relaxed">{sk.description || '无描述'}</p>
              <div className="flex flex-wrap gap-1.5 text-2xs font-mono">
                {sk.capabilityTag && <span className="chip tone-accent">tag:{sk.capabilityTag}</span>}
                {sk.triggers.slice(0, 5).map((t) => (
                  <span key={t} className="chip tone-neutral">
                    {t}
                  </span>
                ))}
                {sk.globs.slice(0, 2).map((g) => (
                  <span key={g} className="chip tone-neutral">
                    {g}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Launcher */}
      <form onSubmit={(e) => void startWorkflow(e)} className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-ui font-semibold text-fg">
            <Workflow className="w-4 h-4 text-accent-text" />
            <span>启动分阶段 Workflow Playbook（.agentbridge/workflows/*.json）</span>
          </div>
          <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={isolateWt}
              onChange={(e) => setIsolateWt(e.target.checked)}
              className="rounded accent-[var(--accent)]"
            />
            <FolderGit2 className="w-3.5 h-3.5 text-fg-muted" />
            <span>派生独立 Worktree</span>
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          <select
            value={selectedWfId}
            onChange={(e) => setSelectedWfId(e.target.value)}
            className="select text-xs"
          >
            {workflows.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} ({w.stages.length} 阶段 · {w.source === 'workspace' ? '工作区' : '内置'})
              </option>
            ))}
          </select>
          <input
            value={wfInput}
            onChange={(e) => setWfInput(e.target.value)}
            placeholder="输入本次 Playbook 要解决的问题、PR 链接或重构目标..."
            className="input md:col-span-2 text-xs"
          />
        </div>

        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex flex-wrap gap-1.5">
            {workflows
              .find((w) => w.id === selectedWfId)
              ?.stages.map((st, idx) => (
                <span key={st.id} className="chip tone-neutral font-mono">
                  {idx + 1}. {st.name}
                  {st.gate !== 'none' ? ` [${st.gate}]` : ''}
                </span>
              ))}
          </div>
          <button type="submit" disabled={starting} className="btn btn-primary btn-sm">
            <Play className="w-3 h-3 fill-current" /> {starting ? '启动中...' : '运行 Playbook'}
          </button>
        </div>
      </form>

      {/* Active & Historical Workflow Runs */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="section-label">近期 Workflow 运行与门禁审批</h2>
          <button type="button" onClick={() => void loadData()} className="btn btn-ghost btn-sm">
            <RotateCcw className="w-3 h-3" /> 刷新
          </button>
        </div>

        {runs.length === 0 ? (
          <div className="card p-8 text-center text-xs text-fg-muted">暂无 Workflow 运行记录</div>
        ) : (
          runs.map(({ run, stages }) => (
            <div key={run.id} className="card p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-ui font-semibold text-fg">{run.workflowName}</span>
                    <span
                      className={`chip font-mono ${
                        run.status === 'completed'
                          ? 'tone-success'
                          : run.status === 'awaiting_gate'
                            ? 'tone-warning'
                            : run.status === 'failed' || run.status === 'aborted'
                              ? 'tone-danger'
                              : 'tone-accent'
                      }`}
                    >
                      {run.status}
                    </span>
                    <span className="text-2xs font-mono text-fg-faint tabular-nums">
                      阶段 {Math.min(run.currentStageIndex + 1, run.totalStages)}/{run.totalStages}
                    </span>
                  </div>
                  <div className="text-xs text-fg-muted truncate mt-0.5">{run.inputPrompt}</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setActiveSessionId(run.sessionId);
                      setView('chat');
                    }}
                    className="btn btn-secondary btn-sm"
                  >
                    <Layers className="w-3 h-3" /> 查看会话
                  </button>
                  {(run.status === 'running' || run.status === 'awaiting_gate') && (
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch(`/api/workflows/runs/${run.id}/abort`, { method: 'POST' });
                        await loadData();
                      }}
                      className="btn btn-danger btn-sm"
                    >
                      <Square className="w-3 h-3" /> 中止
                    </button>
                  )}
                </div>
              </div>

              {/* Stage Progress Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                {stages.map((st) => (
                  <div key={st.id} className="rounded-lg border border-line bg-elevated/60 p-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-medium text-fg truncate">
                        {st.stageIndex + 1}. {st.stageName}
                      </span>
                      <span
                        className={`chip font-mono ${
                          st.status === 'passed'
                            ? 'tone-success'
                            : st.status === 'awaiting_gate'
                              ? 'tone-warning'
                              : st.status === 'failed'
                                ? 'tone-danger'
                                : 'tone-neutral'
                        }`}
                      >
                        {st.status}
                      </span>
                    </div>
                    <div className="text-2xs font-mono text-fg-faint truncate">
                      {st.resolvedProvider || '待选路'} · gate:{st.gate}
                    </div>
                  </div>
                ))}
              </div>

              {run.error && <div className="text-xs text-danger break-words">{run.error}</div>}

              {run.status === 'awaiting_gate' && (
                <div className="rounded-lg border border-warning/35 bg-warning/[0.06] p-3 flex flex-wrap items-center gap-2">
                  <input
                    value={gateNote}
                    onChange={(e) => setGateNote(e.target.value)}
                    placeholder="可选：补充指令或驳回修改意见..."
                    className="input flex-1 min-w-[180px] h-8 text-xs"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/api/workflows/runs/${run.id}/approve`, {
                        method: 'POST',
                        body: JSON.stringify({ note: gateNote, sync: false }),
                      });
                      setGateNote('');
                      pushToast({ level: 'success', message: '门禁已放行，正在推进下一阶段' });
                      await loadData();
                    }}
                    className="btn btn-primary btn-sm"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> 放行下一阶段
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/api/workflows/runs/${run.id}/reject`, {
                        method: 'POST',
                        body: JSON.stringify({ feedback: gateNote || '请重新完善本阶段方案', sync: false }),
                      });
                      setGateNote('');
                      pushToast({ level: 'info', message: '已携带反馈重跑当前阶段' });
                      await loadData();
                    }}
                    className="btn btn-secondary btn-sm"
                  >
                    带反馈重跑
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { DEBATE_PRESETS, SESSION_MODE_PRESETS } from '@shared/constants';
import {
  DEFAULT_BUDGET_POLICY,
  type DebatePresetId,
  type ExecutionEngine,
  type IsolationMode,
  type Session,
  type SessionModeId,
} from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

export function SessionModal() {
  const { open, editing } = useAppStore((s) => s.sessionModalState);
  const close = useAppStore((s) => s.closeSessionModal);
  const agents = useAppStore((s) => s.agents);
  const config = useAppStore((s) => s.config);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const pushToast = useAppStore((s) => s.pushToast);

  const nonHumanAgents = agents.filter((a) => a.id !== 'you');

  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [sessionMode, setSessionMode] = useState<SessionModeId>('multi_agent');
  const [debatePreset, setDebatePreset] = useState<DebatePresetId>('balanced');
  const [executionEngine, setExecutionEngine] = useState<ExecutionEngine>('autonomous');
  const [participants, setParticipants] = useState<string[]>(['gemini', 'codex', 'workbuddy']);
  const [maxRounds, setMaxRounds] = useState(6);
  const [cooldownSec, setCooldownSec] = useState(3);
  const [autoVerifyCmd, setAutoVerifyCmd] = useState('');
  const [requireVerify, setRequireVerify] = useState(false);
  const [requirePlanApproval, setRequirePlanApproval] = useState(false);
  const [silentContract, setSilentContract] = useState(false);
  const [geminiModel, setGeminiModel] = useState('Helium');
  const [geminiMode, setGeminiMode] = useState<'task' | 'chat'>('task');
  const [isolationMode, setIsolationMode] = useState<IsolationMode>('shared');
  const [maxDurationSec, setMaxDurationSec] = useState(DEFAULT_BUDGET_POLICY.maxTotalDurationSec);
  const [maxTokens, setMaxTokens] = useState(DEFAULT_BUDGET_POLICY.maxEstimatedTokens);
  const [maxFailures, setMaxFailures] = useState(DEFAULT_BUDGET_POLICY.maxConsecutiveFailures);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [autoStart, setAutoStart] = useState(false);
  const [saving, setSaving] = useState(false);

  // Hydrate ONLY when modal opens or target session ID changes (immune to background polling!)
  useEffect(() => {
    if (!open) return;
    if (editing) {
      setTitle(editing.title);
      setGoal(editing.goal);
      setWorkspaceDir(editing.workspaceDir);
      setSessionMode(editing.sessionMode);
      setDebatePreset(editing.debatePreset);
      setExecutionEngine(editing.executionEngine);
      setParticipants([...editing.participants]);
      setMaxRounds(editing.maxRounds);
      setCooldownSec(editing.cooldownSec);
      setAutoVerifyCmd(editing.autoVerifyCmd);
      setRequireVerify(editing.requireVerifyBeforeConsensus);
      setRequirePlanApproval(Boolean(editing.requirePlanApproval));
      setSilentContract(Boolean(editing.silentContract));
      setGeminiModel(editing.geminiModel);
      setGeminiMode(editing.geminiMode);
      setIsolationMode(editing.isolationMode || 'shared');
      setMaxDurationSec(editing.budgetPolicy?.maxTotalDurationSec ?? DEFAULT_BUDGET_POLICY.maxTotalDurationSec);
      setMaxTokens(editing.budgetPolicy?.maxEstimatedTokens ?? DEFAULT_BUDGET_POLICY.maxEstimatedTokens);
      setMaxFailures(editing.budgetPolicy?.maxConsecutiveFailures ?? DEFAULT_BUDGET_POLICY.maxConsecutiveFailures);
      setSystemPrompt(editing.systemPrompt);
      setAutoStart(false);
    } else {
      setTitle('');
      setGoal('');
      setWorkspaceDir(config?.writePolicy.defaultWorkspace || '');
      setSessionMode('multi_agent');
      setDebatePreset('balanced');
      setExecutionEngine('autonomous');
      setParticipants(['gemini', 'codex', 'workbuddy']);
      setMaxRounds(6);
      setCooldownSec(3);
      setAutoVerifyCmd('');
      setRequireVerify(false);
      setRequirePlanApproval(false);
      setSilentContract(false);
      setGeminiModel(config?.geminiModel || 'Helium');
      setGeminiMode(config?.geminiMode || 'task');
      setIsolationMode('shared');
      setMaxDurationSec(DEFAULT_BUDGET_POLICY.maxTotalDurationSec);
      setMaxTokens(DEFAULT_BUDGET_POLICY.maxEstimatedTokens);
      setMaxFailures(DEFAULT_BUDGET_POLICY.maxConsecutiveFailures);
      setSystemPrompt('');
      setAutoStart(false);
    }
  }, [open, editing?.id, config?.writePolicy.defaultWorkspace, config?.geminiModel, config?.geminiMode]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, saving, close]);

  if (!open) return null;

  const toggleParticipant = (id: string) => {
    setParticipants((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (participants.length === 0) {
      pushToast({ level: 'warn', message: '请至少选择 1 个参与协作的 Agent' });
      return;
    }
    setSaving(true);
    try {
      const payload = {
        title: title.trim() || undefined,
        goal: goal.trim(),
        workspaceDir: workspaceDir.trim(),
        sessionMode,
        debatePreset,
        executionEngine,
        participants,
        maxRounds,
        cooldownSec,
        autoVerifyCmd: autoVerifyCmd.trim(),
        requireVerifyBeforeConsensus: requireVerify,
        requirePlanApproval,
        silentContract,
        geminiModel,
        geminiMode,
        isolationMode,
        budgetPolicy: {
          maxTotalDurationSec: Math.max(30, Math.min(7200, maxDurationSec)),
          maxEstimatedTokens: Math.max(2000, Math.min(2_000_000, maxTokens)),
          maxConsecutiveFailures: Math.max(1, Math.min(10, maxFailures)),
        },
        systemPrompt: systemPrompt.trim(),
        ...(editing ? {} : { autoStart }),
      };

      if (editing) {
        await apiFetch<Session>(`/api/sessions/${editing.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        pushToast({ level: 'success', message: '会话配置已保存' });
      } else {
        const created = await apiFetch<Session>('/api/sessions', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setActiveSessionId(created.id);
        pushToast({ level: 'success', message: `已创建会话「${created.title}」` });
      }
      close();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label={editing ? '编辑会话配置' : '新建协作会话'}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) close();
      }}
    >
      <div className="panel w-full max-w-2xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-line shrink-0">
          <h2 className="text-sm font-semibold tracking-tight text-fg">
            {editing ? `编辑会话 · ${editing.title}` : '新建多 Agent 协作会话'}
          </h2>
          <button type="button" onClick={close} aria-label="关闭" className="btn btn-ghost btn-icon-sm">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form id="session-modal-form" onSubmit={(e) => void handleSubmit(e)} className="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-ui">
          {/* Quick Engineering Templates (v3.2) */}
          {!editing && (
            <div className="space-y-1.5">
              <div className="section-label">一键高频工程模板</div>
              <div className="flex flex-wrap gap-2">
                {[
                  {
                    label: '修单测',
                    title: '修复失败单元测试',
                    goal: '定位失败单元测试根因，输出最小精准补丁并跑通全部测试。',
                    preset: 'dev_pipeline' as DebatePresetId,
                    isolation: 'git_worktree' as IsolationMode,
                    verifyCmd: 'npm test',
                    requireV: true,
                    silent: true,
                    rounds: 6,
                  },
                  {
                    label: '修 Lint / TS',
                    title: '修复 TypeScript 与 Lint 告警',
                    goal: '消除所有类型检查与 ESLint 报错，不引入功能回归。',
                    preset: 'dev_pipeline' as DebatePresetId,
                    isolation: 'git_worktree' as IsolationMode,
                    verifyCmd: 'npm run typecheck && npm run lint',
                    requireV: true,
                    silent: true,
                    rounds: 5,
                  },
                  {
                    label: '补回归测试',
                    title: '补充边界条件与回归测试',
                    goal: '针对核心路径补充覆盖率与边界用例，并确保全量测试通过。',
                    preset: 'dev_pipeline' as DebatePresetId,
                    isolation: 'git_worktree' as IsolationMode,
                    verifyCmd: 'npm test',
                    requireV: true,
                    silent: true,
                    rounds: 6,
                  },
                  {
                    label: 'PR 审查',
                    title: '变更 Diff 安全与质量审查',
                    goal: '按高风险到低风险列出阻塞缺陷、最小修复补丁与回归检查项。',
                    preset: 'code_review' as DebatePresetId,
                    isolation: 'shared' as IsolationMode,
                    verifyCmd: '',
                    requireV: false,
                    silent: true,
                    rounds: 4,
                  },
                ].map((tpl) => (
                  <button
                    key={tpl.label}
                    type="button"
                    onClick={() => {
                      setTitle(tpl.title);
                      setGoal(tpl.goal);
                      setDebatePreset(tpl.preset);
                      setIsolationMode(tpl.isolation);
                      setAutoVerifyCmd(tpl.verifyCmd);
                      setRequireVerify(tpl.requireV);
                      setSilentContract(tpl.silent);
                      setMaxRounds(tpl.rounds);
                    }}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Basic Info */}
          <div className="space-y-2.5">
            <div className="section-label">基础信息</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">会话标题（留空则自动命名）</span>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：架构评审与重构方案"
                  className="input"
                />
              </label>
              <label className="block space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-fg-2 font-medium">专属工作区路径（Project Space）</span>
                  <button
                    type="button"
                    onClick={async () => {
                      const dir = workspaceDir.trim();
                      if (!dir) return;
                      try {
                        const res = await apiFetch<{
                          hasRepoConfig: boolean;
                          config: { defaultVerifyCmd?: string };
                        }>(`/api/workspaces/discover?repoDir=${encodeURIComponent(dir)}`);
                        if (res.hasRepoConfig && res.config.defaultVerifyCmd) {
                          setAutoVerifyCmd(res.config.defaultVerifyCmd);
                          pushToast({ level: 'success', message: '已从 .agentbridge.json 载入默认验证配置' });
                        } else {
                          pushToast({ level: 'info', message: '该目录未发现 .agentbridge.json 配置文件' });
                        }
                      } catch {
                        pushToast({ level: 'warn', message: '无法探测该工作区配置' });
                      }
                    }}
                    className="text-2xs text-accent-text hover:underline cursor-pointer"
                  >
                    发现 .agentbridge.json
                  </button>
                </div>
                <input
                  type="text"
                  value={workspaceDir}
                  onChange={(e) => setWorkspaceDir(e.target.value)}
                  placeholder={config?.writePolicy.defaultWorkspace || 'D:\\path\\to\\project'}
                  className="input font-mono text-xs"
                />
              </label>
            </div>

            <label className="block space-y-1.5">
              <span className="text-xs text-fg-2 font-medium">核心目标 / 讨论议题</span>
              <textarea
                rows={2}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder="清晰描述本会话的目标、约束与验收标准..."
                className="textarea resize-y"
              />
            </label>
          </div>

          {/* Participants */}
          <div className="space-y-2">
            <div className="section-label">参与 Agent（点击勾选）</div>
            <div className="flex flex-wrap gap-2">
              {nonHumanAgents.map((ag) => {
                const checked = participants.includes(ag.id);
                return (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => toggleParticipant(ag.id)}
                    className={`inline-flex items-center gap-2 rounded-lg border px-3 h-8 text-xs font-medium transition-all cursor-pointer ${
                      checked
                        ? 'border-accent/60 bg-accent-soft text-fg shadow-card'
                        : 'border-line-strong bg-elevated/50 text-fg-muted hover:bg-hover hover:text-fg-2'
                    }`}
                  >
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: ag.color }} />
                    <span className="font-mono">@{ag.handle}</span>
                    <span className="text-fg-muted">· {ag.name}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Orchestration & Model Parameters */}
          <div className="space-y-2.5">
            <div className="section-label">编排与运行参数</div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">编排引擎</span>
                <select
                  value={executionEngine}
                  onChange={(e) => setExecutionEngine(e.target.value as ExecutionEngine)}
                  className="select w-full"
                >
                  <option value="autonomous">经典多轮轮转 (autonomous)</option>
                  <option value="parallel_blind">并行盲审 + 裁判综合</option>
                  <option value="dynamic_router">动态主控路由 (dynamic_router)</option>
                  <option value="mcp_inbox">MCP 收件箱协作</option>
                  <option value="sandbox">沙箱快速演示</option>
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">讨论阵型 Preset</span>
                <select
                  value={debatePreset}
                  onChange={(e) => setDebatePreset(e.target.value as DebatePresetId)}
                  className="select w-full"
                >
                  {Object.values(DEBATE_PRESETS).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">会话角色模式</span>
                <select
                  value={sessionMode}
                  onChange={(e) => setSessionMode(e.target.value as SessionModeId)}
                  className="select w-full"
                >
                  {Object.values(SESSION_MODE_PRESETS).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">最大轮数</span>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={maxRounds}
                  onChange={(e) => setMaxRounds(Number(e.target.value) || 6)}
                  className="input font-mono tabular-nums"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">轮间冷却 (s)</span>
                <input
                  type="number"
                  min={1}
                  max={120}
                  value={cooldownSec}
                  onChange={(e) => setCooldownSec(Number(e.target.value) || 3)}
                  className="input font-mono tabular-nums"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">Gemini 模型</span>
                <select
                  value={geminiModel}
                  onChange={(e) => setGeminiModel(e.target.value)}
                  className="select w-full"
                >
                  <option value="Helium">Helium</option>
                  <option value="Neon">Neon</option>
                  <option value="Carbon">Carbon</option>
                  <option value="auto">auto</option>
                </select>
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">Gemini 模式</span>
                <select
                  value={geminiMode}
                  onChange={(e) => setGeminiMode(e.target.value as 'task' | 'chat')}
                  className="select w-full"
                >
                  <option value="task">Task (交付)</option>
                  <option value="chat">Chat (快聊)</option>
                </select>
              </label>
            </div>
          </div>

          {/* Verification, Sandbox & Budget */}
          <div className="space-y-2.5">
            <div className="section-label">隔离沙盒、预算硬熔断与验证门禁</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">代码隔离模式</span>
                <select
                  value={isolationMode}
                  disabled={Boolean(editing?.worktree)}
                  onChange={(e) => setIsolationMode(e.target.value as IsolationMode)}
                  className="select w-full"
                >
                  <option value="shared">共享工作区</option>
                  <option value="git_worktree">Git Worktree 沙盒</option>
                </select>
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">预算耗时上限 (s)</span>
                <input
                  type="number"
                  min={30}
                  max={7200}
                  value={maxDurationSec}
                  onChange={(e) => setMaxDurationSec(Number(e.target.value) || 900)}
                  className="input font-mono tabular-nums"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">估算 Token 上限</span>
                <input
                  type="number"
                  min={2000}
                  max={2000000}
                  step={5000}
                  value={maxTokens}
                  onChange={(e) => setMaxTokens(Number(e.target.value) || 150000)}
                  className="input font-mono tabular-nums"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">连续失败熔断</span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={maxFailures}
                  onChange={(e) => setMaxFailures(Number(e.target.value) || 3)}
                  className="input font-mono tabular-nums"
                />
              </label>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <label className="block sm:col-span-2 space-y-1.5">
                <span className="text-xs text-fg-2 font-medium">自动验证门禁命令（可选）</span>
                <input
                  type="text"
                  value={autoVerifyCmd}
                  onChange={(e) => setAutoVerifyCmd(e.target.value)}
                  placeholder="例如：npm test 或 npm run typecheck"
                  className="input font-mono text-xs"
                />
              </label>
              <label className="flex items-center gap-2 h-8 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={requireVerify}
                  onChange={(e) => setRequireVerify(e.target.checked)}
                  className="rounded accent-[var(--accent)]"
                />
                <span className="text-xs text-fg-2">结案前强制验证通过</span>
              </label>
            </div>

            <label className="flex items-center gap-2 cursor-pointer select-none pt-1">
              <input
                type="checkbox"
                checked={requirePlanApproval}
                onChange={(e) => setRequirePlanApproval(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              <span className="text-xs text-fg-2">
                第 1 轮方案人工审批门禁 (Plan Approval Gate) — 研发流水线先拆解 Task DAG 并挂起，经人工批准后再编码落盘
              </span>
            </label>

            <label className="flex items-center gap-2 cursor-pointer select-none pt-1">
              <input
                type="checkbox"
                checked={silentContract}
                onChange={(e) => setSilentContract(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              <span className="text-xs text-fg-2">
                启用静默契约模式 (Silent Contract) — 禁止寒暄与散文复述，仅输出补丁、验证命令与阻塞根因
              </span>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs text-fg-2 font-medium">自定义系统提示词（可选）</span>
              <textarea
                rows={2}
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                placeholder="追加给所有参与 Agent 的补充约束..."
                className="textarea"
              />
            </label>

            {!editing && (
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoStart}
                  onChange={(e) => setAutoStart(e.target.checked)}
                  className="rounded accent-[var(--accent)]"
                />
                <span className="text-xs text-fg-2">创建后立即启动无人值守协作</span>
              </label>
            )}
          </div>
        </form>

        {/* Sticky Footer */}
        <div className="shrink-0 px-5 py-3 border-t border-line bg-elevated/40 flex justify-end gap-2">
          <button type="button" onClick={close} disabled={saving} className="btn btn-secondary">
            取消
          </button>
          <button type="submit" form="session-modal-form" disabled={saving} className="btn btn-primary">
            {saving ? '保存中...' : editing ? '保存修改' : '创建会话'}
          </button>
        </div>
      </div>
    </div>
  );
}

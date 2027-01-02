import type { IsolationMode, Session } from '@shared/schemas';

export interface SessionModalAdvancedProps {
  editing: Session | null;
  isolationMode: IsolationMode;
  setIsolationMode: (v: IsolationMode) => void;
  maxDurationSec: number;
  setMaxDurationSec: (v: number) => void;
  maxTokens: number;
  setMaxTokens: (v: number) => void;
  maxFailures: number;
  setMaxFailures: (v: number) => void;
  autoVerifyCmd: string;
  setAutoVerifyCmd: (v: string) => void;
  requireVerify: boolean;
  setRequireVerify: (v: boolean) => void;
  requirePlanApproval: boolean;
  setRequirePlanApproval: (v: boolean) => void;
  silentContract: boolean;
  setSilentContract: (v: boolean) => void;
  systemPrompt: string;
  setSystemPrompt: (v: string) => void;
  autoStart: boolean;
  setAutoStart: (v: boolean) => void;
}

export function SessionModalAdvancedSection(props: SessionModalAdvancedProps) {
  const {
    editing,
    isolationMode,
    setIsolationMode,
    maxDurationSec,
    setMaxDurationSec,
    maxTokens,
    setMaxTokens,
    maxFailures,
    setMaxFailures,
    autoVerifyCmd,
    setAutoVerifyCmd,
    requireVerify,
    setRequireVerify,
    requirePlanApproval,
    setRequirePlanApproval,
    silentContract,
    setSilentContract,
    systemPrompt,
    setSystemPrompt,
    autoStart,
    setAutoStart,
  } = props;

  return (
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
  );
}

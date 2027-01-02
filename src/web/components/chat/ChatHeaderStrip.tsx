import {
  FilePlus2,
  GitBranch,
  GitCommitHorizontal,
  PanelRight,
  Pause,
  Play,
  Settings2,
  SkipForward,
  Square,
  Swords,
} from 'lucide-react';
import { DEBATE_PRESETS } from '@shared/constants';
import type { Session } from '@shared/schemas';

export interface ChatHeaderStripProps {
  session: Session | null;
  isRunning: boolean;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onEditSession: (session: Session) => void;
  onSessionAction: (action: 'start' | 'pause' | 'resume' | 'stop' | 'step') => void;
  onCreateArena: () => void;
  onProposeAdr: () => void;
  onProvisionWorktree: () => void;
  onOpenDeliver: (tab?: 'deliver' | 'worktree') => void;
  provisioningWorktree?: boolean;
}

export function ChatHeaderStrip({
  session,
  isRunning,
  inspectorOpen,
  onToggleInspector,
  onEditSession,
  onSessionAction,
  onCreateArena,
  onProposeAdr,
  onProvisionWorktree,
  onOpenDeliver,
  provisioningWorktree = false,
}: ChatHeaderStripProps) {
  const hasActiveWorktree = Boolean(session?.worktree && session.worktree.status === 'active');

  return (
    <div className="h-12 shrink-0 flex items-center justify-between gap-2 px-4 border-b border-line bg-surface/60">
      <div className="flex items-center gap-2 min-w-0">
        <h1 className="truncate text-sm font-semibold tracking-tight text-fg">
          {session ? session.title : '开始新对话'}
        </h1>
        {session && (
          <>
            <span className="hidden sm:inline-flex chip tone-neutral">
              {DEBATE_PRESETS[session.debatePreset]?.badge || session.debatePreset}
            </span>
            <span className="chip tone-neutral font-mono tabular-nums">
              {session.currentRound}/{session.maxRounds}
            </span>
            {session.status === 'awaiting_approval' && (
              <span className="chip tone-warning font-medium">待审批方案</span>
            )}
            {typeof session.budgetPolicy?.maxEstimatedUsd === 'number' && (
              <span
                title={`USD 硬熔断预算上限: $${session.budgetPolicy.maxEstimatedUsd.toFixed(2)}`}
                className="hidden sm:inline-flex chip tone-neutral font-mono tabular-nums"
              >
                ≤${session.budgetPolicy.maxEstimatedUsd.toFixed(2)}
              </span>
            )}
            {hasActiveWorktree ? (
              <button
                type="button"
                onClick={() => onOpenDeliver('worktree')}
                title={`隔离 Worktree 分支: ${session.worktree!.branchName}（点击查看 Diff / 合并）`}
                className="hidden md:inline-flex chip tone-success font-mono hover:brightness-110 transition cursor-pointer"
              >
                <GitBranch className="w-3 h-3 shrink-0" />
                <span className="max-w-[130px] truncate">{session.worktree!.branchName}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={provisioningWorktree}
                onClick={onProvisionWorktree}
                title="为当前会话派生独立 Git Worktree 沙盒"
                className="hidden lg:inline-flex chip tone-neutral hover:bg-hover hover:text-fg transition cursor-pointer"
              >
                <GitBranch className="w-3 h-3 shrink-0" />
                <span>{provisioningWorktree ? '派生中...' : '沙盒'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onEditSession(session)}
              title="会话设置（含隔离模式与预算策略）"
              aria-label="编辑会话配置"
              className="btn btn-ghost btn-icon-sm"
            >
              <Settings2 className="w-3.5 h-3.5" />
            </button>
          </>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {session && (
          <>
            {!isRunning ? (
              <button
                type="button"
                onClick={() => onSessionAction(session.status === 'paused' ? 'resume' : 'start')}
                className="btn btn-primary btn-sm"
              >
                <Play className="w-3 h-3 fill-current" />
                <span>{session.status === 'paused' ? '继续' : '自主协作'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onSessionAction('pause')}
                className="btn btn-secondary btn-sm"
              >
                <Pause className="w-3.5 h-3.5 text-warning" />
                <span>暂停</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onSessionAction('step')}
              disabled={isRunning}
              title="严格单步执行 1 轮后自动暂停"
              className="hidden md:inline-flex btn btn-secondary btn-sm"
            >
              <SkipForward className="w-3.5 h-3.5" />
              <span>单步</span>
            </button>
            {isRunning && (
              <button
                type="button"
                onClick={() => onSessionAction('stop')}
                title="终止会话并取消所有运行中进程"
                className="btn btn-danger btn-sm"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                <span>终止</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenDeliver('deliver')}
              title="绿灯交付：预览 Conventional Commit、PR 草稿或合并 Worktree"
              className="hidden lg:inline-flex btn btn-secondary btn-sm"
            >
              <GitCommitHorizontal className="w-3.5 h-3.5 text-success" />
              <span>交付</span>
            </button>
            <button
              type="button"
              onClick={onCreateArena}
              title="分叉为 A/B 竞技场双分支"
              className="hidden xl:inline-flex btn btn-ghost btn-sm"
            >
              <Swords className="w-3.5 h-3.5" />
              <span>A/B</span>
            </button>
            <button
              type="button"
              onClick={onProposeAdr}
              title="一键生成 ADR 架构决策记录"
              className="hidden xl:inline-flex btn btn-ghost btn-sm"
            >
              <FilePlus2 className="w-3.5 h-3.5" />
              <span>ADR</span>
            </button>
          </>
        )}

        <button
          type="button"
          onClick={onToggleInspector}
          aria-label="切换右侧检查面板"
          title="实时追踪 / 共享黑板 / Agent"
          className={`btn btn-icon-sm ${
            inspectorOpen ? 'bg-elevated text-fg border border-line-strong shadow-card' : 'btn-ghost'
          }`}
        >
          <PanelRight className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

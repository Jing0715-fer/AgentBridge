import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarClock,
  Check,
  CheckCircle2,
  GitBranch,
  GitMerge,
  Monitor,
  Moon,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Sun,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type { WriteProposal } from '@shared/schemas';
import { ApiError, apiFetch } from '@web/api/client';
import { DiffViewer } from '@web/components/DiffViewer';
import { useAppStore } from '@web/store/useAppStore';
import { formatBytes } from '@web/utils/markdown';

interface MobileDeliveryQueueEntry {
  sessionId: string;
  title: string;
  goal: string;
  status: string;
  currentRound: number;
  maxRounds: number;
  riskTier?: 'low' | 'medium' | 'high';
  riskReasons?: string[];
  worktree: {
    baseRepoDir: string;
    worktreePath: string;
    branchName: string;
    baseCommit: string;
    status: string;
  };
  latestVerification: {
    ok: boolean;
    command: string;
    exitCode: number;
    durationMs: number;
    at: string;
  } | null;
  diff: {
    aheadCount: number;
    dirtyCount: number;
    files: Array<{ status: string; path: string }>;
    stat: string;
    hasConflicts: boolean;
    conflicts: string[];
    diffText: string;
  } | null;
}

/**
 * Unified Responsive Mobile Console (`/mobile`):
 * Shares live SSE updates, dark/light theme, DiffViewer, and MANDATORY ConfirmDialog
 * before executing file writes, rollbacks, or Worktree merges/discards.
 */
export function MobileConsoleView() {
  const writes = useAppStore((s) => s.writes);
  const sessions = useAppStore((s) => s.sessions);
  const sseStatus = useAppStore((s) => s.sseStatus);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const setView = useAppStore((s) => s.setView);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<'writes' | 'deliveries' | 'digests'>('writes');
  const [queue, setQueue] = useState<MobileDeliveryQueueEntry[]>([]);
  const [loadingQueue, setLoadingQueue] = useState(false);
  const [govSummary, setGovSummary] = useState<{ usd: number; backups: number; failedHooks: number } | null>(null);
  const [schedList, setSchedList] = useState<
    Array<{ id: string; name: string; enabled: boolean; jobType: string; lastStatus: string | null }>
  >([]);
  const [schedSummary, setSchedSummary] = useState<{ enabled: number; pausedByBreaker: number }>({
    enabled: 0,
    pausedByBreaker: 0,
  });
  const [schedExpanded, setSchedExpanded] = useState(false);

  const pendingWrites = useMemo(() => writes.filter((w) => w.status === 'pending' || w.status === 'failed'), [writes]);
  const recentApplied = useMemo(
    () => writes.filter((w) => (w.status === 'approved' || w.status === 'auto_approved') && !w.rolledBackAt).slice(0, 10),
    [writes]
  );

  const loadDeliveryQueue = useCallback(async () => {
    setLoadingQueue(true);
    try {
      const [res, ca, dbh, deliv, sched] = await Promise.all([
        apiFetch<{ queue: MobileDeliveryQueueEntry[] }>('/api/control-plane/delivery-queue'),
        apiFetch<{ totalEstimatedUsd?: number }>('/api/benchmarks/cost-attribution').catch(() => null),
        apiFetch<{ backupCount?: number }>('/api/ops/db/health').catch(() => null),
        apiFetch<{ deliveries?: Array<{ ok: boolean; dryRun: boolean }> }>(
          '/api/control-plane/outbound-webhooks/deliveries?limit=20'
        ).catch(() => null),
        apiFetch<{
          schedules?: Array<{ id: string; name: string; enabled: boolean; jobType: string; lastStatus: string | null }>;
          summary?: { enabled: number; pausedByBreaker: number };
        }>('/api/control-plane/schedules').catch(() => null),
      ]);
      setQueue(res.queue || []);
      const failedHooks = (deliv?.deliveries || []).filter((d) => !d.ok && !d.dryRun).length;
      setGovSummary({
        usd: Number(ca?.totalEstimatedUsd || 0),
        backups: Number(dbh?.backupCount || 0),
        failedHooks,
      });
      if (sched) {
        setSchedList(sched.schedules || []);
        if (sched.summary) {
          setSchedSummary({
            enabled: Number(sched.summary.enabled || 0),
            pausedByBreaker: Number(sched.summary.pausedByBreaker || 0),
          });
        }
      }
    } catch {
      // ignore transient network errors
    } finally {
      setLoadingQueue(false);
    }
  }, []);

  useEffect(() => {
    void loadDeliveryQueue();
  }, [loadDeliveryQueue, sessions.length]);

  const doApprove = (w: WriteProposal) => {
    askConfirm({
      title: '确认批准落盘',
      description: `即将修改本地文件：\n${w.targetPath}\n方式：${w.kind}（${formatBytes(w.sizeBytes)}）`,
      confirmLabel: '确认写入',
      onConfirm: async () => {
        await apiFetch(`/api/writes/${w.id}/approve`, { method: 'POST', body: JSON.stringify({}) });
        pushToast({ level: 'success', message: '写入已执行' });
      },
    });
  };

  const doReject = (w: WriteProposal) => {
    askConfirm({
      title: '确认拒绝提案',
      description: `拒绝写入 ${w.targetPath}？`,
      confirmLabel: '确认拒绝',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/writes/${w.id}/reject`, {
          method: 'POST',
          body: JSON.stringify({ reason: '移动端审阅拒绝' }),
        });
        pushToast({ level: 'info', message: '已拒绝' });
      },
    });
  };

  const doRollback = (w: WriteProposal, force = false) => {
    askConfirm({
      title: force ? '强行回滚（覆盖外部修改）' : '确认回滚文件',
      description: force
        ? `目标文件落盘后已被外部改动，确认强行恢复至写前快照？\n${w.targetPath}`
        : `将 ${w.targetPath} 恢复至写入前状态？`,
      confirmLabel: force ? '强行回滚' : '确认回滚',
      danger: true,
      onConfirm: async () => {
        try {
          await apiFetch(`/api/writes/${w.id}/rollback`, { method: 'POST', body: JSON.stringify({ force }) });
          pushToast({ level: 'warn', message: '已安全回滚' });
        } catch (err) {
          if (err instanceof ApiError && err.code === 'EXTERNAL_MODIFICATION' && !force) {
            doRollback(w, true);
          } else {
            pushToast({ level: 'error', message: err instanceof Error ? err.message : '回滚失败' });
          }
        }
      },
    });
  };

  const doMergeWorktree = (item: MobileDeliveryQueueEntry) => {
    askConfirm({
      title: '批准合并到主分支',
      description: `将隔离分支 ${item.worktree.branchName} 以 Squash 方式合并回：\n${item.worktree.baseRepoDir}\n并在合并后自动清理临时 Worktree。`,
      confirmLabel: '确认合并',
      onConfirm: async () => {
        const res = await apiFetch<{ commitHash: string }>(`/api/sessions/${item.sessionId}/worktree/merge`, {
          method: 'POST',
          body: JSON.stringify({ strategy: 'squash', cleanup: true, confirmed: true }),
        });
        pushToast({ level: 'success', message: `已合并回主分支 @ ${res.commitHash.slice(0, 8)}` });
        await loadDeliveryQueue();
      },
    });
  };

  const eligibleLowRisk = useMemo(
    () => queue.filter((item) => item.riskTier === 'low' && item.latestVerification?.ok && !item.diff?.hasConflicts),
    [queue]
  );

  const doBatchMergeLowRisk = () => {
    if (eligibleLowRisk.length === 0) return;
    askConfirm({
      title: `批量合并 ${eligibleLowRisk.length} 个低风险绿灯分支`,
      description: [
        '仅合并风险等级为 LOW、验证 PASS 且无冲突的分支：',
        ...eligibleLowRisk.map((i) => `• ${i.worktree.branchName}`),
      ].join('\n'),
      confirmLabel: '确认批量合并',
      onConfirm: async () => {
        const res = await apiFetch<{ merged: Array<{ branchName: string }>; skipped: Array<{ reason: string }> }>(
          '/api/control-plane/delivery-queue/batch-merge',
          {
            method: 'POST',
            body: JSON.stringify({
              confirmed: true,
              sessionIds: eligibleLowRisk.map((i) => i.sessionId),
            }),
          }
        );
        pushToast({
          level: 'success',
          message: `已批量合并 ${res.merged.length} 个低风险分支${res.skipped.length ? `（跳过 ${res.skipped.length} 个）` : ''}`,
        });
        await loadDeliveryQueue();
      },
    });
  };

  const doDiscardWorktree = (item: MobileDeliveryQueueEntry) => {
    askConfirm({
      title: '一键丢弃 Worktree',
      description: `确认销毁隔离分支 ${item.worktree.branchName} 与工作树？未合并代码将永久清除。`,
      confirmLabel: '确认丢弃',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/sessions/${item.sessionId}/worktree?deleteBranch=true&status=abandoned`, {
          method: 'DELETE',
        });
        pushToast({ level: 'info', message: `已丢弃隔离分支 ${item.worktree.branchName}` });
        await loadDeliveryQueue();
      },
    });
  };

  const sseDot =
    sseStatus === 'connected'
      ? 'bg-success shadow-[0_0_0_3px_color-mix(in_oklab,var(--success)_22%,transparent)]'
      : sseStatus === 'reconnecting'
        ? 'bg-warning animate-pulse'
        : 'bg-danger';

  return (
    <div data-testid="mobile-console" className="min-h-screen flex flex-col bg-canvas text-fg">
      <header
        data-testid="mobile-header"
        className="sticky top-0 z-20 flex items-center justify-between px-4 h-13 border-b border-line bg-surface/85 backdrop-blur-xl"
      >
        <div className="flex items-center gap-2.5">
          <img src="/logo.png" alt="AgentBridge" className="w-6 h-6 rounded-md ring-1 ring-inset ring-white/10" />
          <span className="text-sm font-semibold tracking-tight text-fg">移动审批台</span>
          <span data-testid="mobile-sse-dot" data-sse-status={sseStatus} className={`w-2 h-2 rounded-full ${sseDot}`} />
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="mobile-theme-toggle"
            onClick={toggleTheme}
            aria-label="切换主题"
            className="btn btn-secondary btn-icon h-9 w-9"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            data-testid="mobile-switch-desktop"
            onClick={() => {
              try {
                window.history.replaceState(null, '', '/');
              } catch {}
              setView('chat');
            }}
            className="btn btn-secondary h-9 px-3"
          >
            <Monitor className="w-3.5 h-3.5" /> 完整版
          </button>
        </div>
      </header>

      {govSummary && (
        <div
          data-testid="mobile-governance-strip"
          className="px-3 py-2 border-b border-line bg-surface/40 text-2xs text-fg-muted space-y-2"
        >
          <div className="max-w-2xl mx-auto flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums min-w-0">
            <span className="truncate min-w-0">FinOps ${govSummary.usd.toFixed(4)}</span>
            <span className="truncate min-w-0">快照 {govSummary.backups}</span>
            <span className={`truncate min-w-0 ${govSummary.failedHooks > 0 ? 'text-danger' : 'text-fg-muted'}`}>
              Hook 异常 {govSummary.failedHooks}
            </span>
            <button
              type="button"
              data-testid="mobile-schedules-pill"
              onClick={() => setSchedExpanded((v) => !v)}
              className={`chip min-w-0 max-w-full truncate cursor-pointer ${
                schedSummary.pausedByBreaker > 0 ? 'tone-danger' : 'tone-accent'
              }`}
            >
              <CalendarClock className="w-3 h-3 shrink-0" />
              <span className="truncate">
                活跃 {schedSummary.enabled} · 熔断 {schedSummary.pausedByBreaker}
              </span>
            </button>
          </div>
          {schedExpanded && (
            <div className="max-w-2xl mx-auto space-y-1.5 pt-1 border-t border-line">
              {schedList.length === 0 ? (
                <div className="text-2xs text-fg-muted text-center py-1">暂无定时任务</div>
              ) : (
                schedList.slice(0, 8).map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-2 rounded-lg bg-elevated px-2.5 py-1.5 min-w-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-sans font-medium text-fg truncate">{s.name}</div>
                      <div className="text-2xs font-mono text-fg-faint truncate">
                        {s.jobType} · {s.lastStatus || (s.enabled ? '就绪' : '已暂停')}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await apiFetch(`/api/control-plane/schedules/${s.id}/run`, { method: 'POST', body: '{}' });
                            pushToast({ level: 'success', message: `已触发 ${s.name}` });
                            await loadDeliveryQueue();
                          } catch (err) {
                            pushToast({ level: 'error', message: err instanceof Error ? err.message : '触发失败' });
                          }
                        }}
                        aria-label="立即运行"
                        className="btn btn-secondary btn-sm h-7 px-2"
                      >
                        <Play className="w-3 h-3 fill-current" />
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await apiFetch(`/api/control-plane/schedules/${s.id}/toggle`, {
                              method: 'POST',
                              body: '{}',
                            });
                            await loadDeliveryQueue();
                          } catch (err) {
                            pushToast({ level: 'error', message: err instanceof Error ? err.message : '切换失败' });
                          }
                        }}
                        aria-label={s.enabled ? '暂停任务' : '恢复任务'}
                        className="btn btn-secondary btn-sm h-7 px-2"
                      >
                        {s.enabled ? <Pause className="w-3 h-3 text-warning" /> : <Play className="w-3 h-3 text-success" />}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      <div className="p-3 border-b border-line bg-surface/60">
        <div
          role="tablist"
          aria-label="移动审批台导航"
          data-testid="mobile-tablist"
          className="grid grid-cols-3 gap-1 rounded-xl bg-elevated p-1 max-w-2xl mx-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'writes'}
            data-testid="mobile-tab-writes"
            onClick={() => setTab('writes')}
            className={`h-9 rounded-lg text-xs font-medium transition-all tabular-nums ${
              tab === 'writes' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'
            }`}
          >
            写入审批 ({pendingWrites.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'deliveries'}
            data-testid="mobile-tab-deliveries"
            onClick={() => {
              setTab('deliveries');
              void loadDeliveryQueue();
            }}
            className={`h-9 rounded-lg text-xs font-medium transition-all tabular-nums ${
              tab === 'deliveries' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'
            }`}
          >
            交付审批 ({queue.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'digests'}
            data-testid="mobile-tab-digests"
            onClick={() => setTab('digests')}
            className={`h-9 rounded-lg text-xs font-medium transition-all tabular-nums ${
              tab === 'digests' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted'
            }`}
          >
            会话结论 ({sessions.filter((s) => s.digest).length})
          </button>
        </div>
      </div>

      <main data-testid="mobile-main" className="flex-1 p-3.5 space-y-3.5 max-w-2xl w-full mx-auto">
        {tab === 'writes' && (
          <>
            {pendingWrites.length === 0 ? (
              <div data-testid="mobile-writes-empty" className="py-12 text-center text-xs text-fg-muted">
                暂无待审批写入
              </div>
            ) : (
              pendingWrites.map((w) => (
                <div key={w.id} data-testid="mobile-write-card" className="card p-4 space-y-3">
                  <div className="font-mono text-ui font-semibold text-fg break-all">{w.targetPath}</div>
                  <div className="text-xs text-fg-muted font-mono tabular-nums">
                    @{w.requestedBy} · {w.kind} · {formatBytes(w.sizeBytes)}
                  </div>
                  <DiffViewer diff={w.diff} compact />
                  <div className="grid grid-cols-2 gap-2.5 pt-1">
                    <button
                      type="button"
                      data-testid="mobile-write-approve"
                      onClick={() => doApprove(w)}
                      className="btn btn-primary h-10"
                    >
                      <Check className="w-4 h-4" /> 批准落盘
                    </button>
                    <button
                      type="button"
                      data-testid="mobile-write-reject"
                      onClick={() => doReject(w)}
                      className="btn btn-danger h-10"
                    >
                      <X className="w-4 h-4" /> 拒绝
                    </button>
                  </div>
                </div>
              ))
            )}

            {recentApplied.length > 0 && (
              <div className="pt-2 space-y-2.5">
                <div className="section-label px-1">近期已落盘（支持安全回滚）</div>
                {recentApplied.map((w) => (
                  <div key={w.id} data-testid="mobile-applied-card" className="card p-3.5 flex items-center justify-between gap-2.5">
                    <div className="min-w-0">
                      <div className="font-mono text-ui text-fg truncate">{w.targetPath.split(/[\\/]/).pop()}</div>
                      <div className="text-xs text-fg-muted font-mono tabular-nums">
                        {w.status} · {formatBytes(w.bytesWritten || w.sizeBytes)}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid="mobile-write-rollback"
                      onClick={() => doRollback(w)}
                      className="btn btn-secondary h-9 text-warning border-warning/35 shrink-0"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> 回滚
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {tab === 'deliveries' && (
          <div className="space-y-3.5">
            <div className="flex items-center justify-between gap-2 px-0.5">
              <span className="section-label">隔离 Worktree 交付审批队列</span>
              <div className="flex items-center gap-1.5">
                {eligibleLowRisk.length > 0 && (
                  <button
                    type="button"
                    data-testid="mobile-delivery-batch-low"
                    onClick={doBatchMergeLowRisk}
                    className="btn btn-primary btn-sm"
                  >
                    <GitMerge className="w-3.5 h-3.5" /> 批量合并低风险 ({eligibleLowRisk.length})
                  </button>
                )}
                <button
                  type="button"
                  data-testid="mobile-deliveries-refresh"
                  onClick={() => void loadDeliveryQueue()}
                  disabled={loadingQueue}
                  className="btn btn-secondary btn-sm"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingQueue ? 'animate-spin' : ''}`} /> 刷新
                </button>
              </div>
            </div>

            {queue.length === 0 ? (
              <div data-testid="mobile-deliveries-empty" className="py-12 text-center text-xs text-fg-muted">
                暂无待审批的隔离 Worktree 分支
              </div>
            ) : (
              queue.map((item) => (
                <div key={item.sessionId} data-testid="mobile-delivery-card" className="card p-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-fg">{item.title}</div>
                      <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                        <span className="chip tone-accent font-mono">
                          <GitBranch className="w-3 h-3" /> {item.worktree.branchName}
                        </span>
                        {item.latestVerification ? (
                          <span className={`chip font-mono ${item.latestVerification.ok ? 'tone-success' : 'tone-danger'}`}>
                            {item.latestVerification.ok ? (
                              <CheckCircle2 className="w-3 h-3" />
                            ) : (
                              <XCircle className="w-3 h-3" />
                            )}
                            {item.latestVerification.ok ? '验证 PASS' : `FAIL (${item.latestVerification.exitCode})`}
                          </span>
                        ) : (
                          <span className="chip tone-neutral">尚未运行验证</span>
                        )}
                        {item.riskTier && (
                          <span
                            data-testid="mobile-delivery-risk"
                            data-risk-tier={item.riskTier}
                            className={`chip ${
                              item.riskTier === 'high'
                                ? 'tone-danger'
                                : item.riskTier === 'low'
                                  ? 'tone-success'
                                  : 'tone-warning'
                            }`}
                          >
                            风险: {item.riskTier.toUpperCase()}
                          </span>
                        )}
                        {item.diff && (
                          <span className={`chip ${item.diff.hasConflicts ? 'tone-danger' : 'tone-success'}`}>
                            {item.diff.hasConflicts ? '存在合并冲突' : '冲突预检通过'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {item.diff?.stat && (
                    <pre className="rounded-lg border border-line bg-canvas p-2.5 font-mono text-2xs text-fg-2 overflow-x-auto">
                      {item.diff.stat}
                    </pre>
                  )}

                  {item.diff?.diffText && (
                    <DiffViewer
                      diff={{
                        isNewFile: false,
                        added: (item.diff.diffText.match(/^\+[^+]/gm) || []).length,
                        removed: (item.diff.diffText.match(/^-[^-]/gm) || []).length,
                        hunks: (item.diff.diffText.match(/^@@/gm) || []).length,
                        truncated: false,
                        diffText: item.diff.diffText,
                      }}
                      compact
                    />
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                    <button
                      type="button"
                      data-testid="mobile-delivery-merge"
                      disabled={Boolean(item.diff?.hasConflicts)}
                      onClick={() => doMergeWorktree(item)}
                      className="btn btn-primary h-10"
                    >
                      <GitMerge className="w-4 h-4" /> 批准合并主分支
                    </button>
                    <button
                      type="button"
                      data-testid="mobile-delivery-keep"
                      onClick={() =>
                        pushToast({
                          level: 'info',
                          message: `已保留分支 ${item.worktree.branchName}，可在桌面端继续审阅`,
                        })
                      }
                      className="btn btn-secondary h-10"
                    >
                      保留分支待桌面处理
                    </button>
                    <button
                      type="button"
                      data-testid="mobile-delivery-discard"
                      onClick={() => doDiscardWorktree(item)}
                      className="btn btn-danger h-10"
                    >
                      <Trash2 className="w-4 h-4" /> 丢弃 Worktree
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'digests' && (
          <div className="space-y-3">
            {sessions.filter((s) => s.digest).length === 0 ? (
              <div data-testid="mobile-digests-empty" className="py-12 text-center text-xs text-fg-muted">
                暂无已生成的会话终局摘要
              </div>
            ) : (
              sessions
                .filter((s) => s.digest)
                .map((s) => (
                  <div key={s.id} data-testid="mobile-digest-card" className="card p-4 space-y-2.5 text-ui">
                    <div className="font-semibold text-sm text-fg">{s.title}</div>
                    <div className="text-xs font-mono tabular-nums text-fg-muted">
                      {s.currentRound}/{s.maxRounds} 轮 · {s.status}
                    </div>
                    {s.digest!.consensus.length > 0 && (
                      <div>
                        <div className="text-xs font-semibold text-success mb-1">达成共识</div>
                        <ul className="list-disc pl-4 space-y-1 text-fg-2">
                          {s.digest!.consensus.map((c, i) => (
                            <li key={i}>{c}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {s.digest!.openDivergences.length > 0 && (
                      <div>
                        <div className="text-xs font-semibold text-warning mb-1">关键分歧 / 风险</div>
                        <ul className="list-disc pl-4 space-y-1 text-fg-2">
                          {s.digest!.openDivergences.map((d, i) => (
                            <li key={i}>{d}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ))
            )}
          </div>
        )}
      </main>
    </div>
  );
}

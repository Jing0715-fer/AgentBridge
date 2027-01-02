import { Suspense, lazy, useState } from 'react';
import { ArrowUpRight, FlaskConical, GitBranch, Plus, Scale, Swords, Trash2, Trophy } from 'lucide-react';
import { DEBATE_PRESETS } from '@shared/constants';
import type { DebatePresetId } from '@shared/schemas';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

const EvalLabPanel = lazy(() =>
  import('@web/components/EvalLabPanel').then((m) => ({ default: m.EvalLabPanel }))
);

export function ArenaView() {
  const arenas = useAppStore((s) => s.arenas);
  const sessions = useAppStore((s) => s.sessions);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const refreshState = useAppStore((s) => s.refreshState);
  const askConfirm = useAppStore((s) => s.askConfirm);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<'arena' | 'eval'>('arena');
  const [sourceId, setSourceId] = useState(sessions[0]?.id || '');
  const [labelA, setLabelA] = useState('红蓝对抗方案');
  const [presetA, setPresetA] = useState<DebatePresetId>('red_blue');
  const [labelB, setLabelB] = useState('均衡协作方案');
  const [presetB, setPresetB] = useState<DebatePresetId>('balanced');
  const [isolateWorktrees, setIsolateWorktrees] = useState(true);
  const [creating, setCreating] = useState(false);
  const [judgingId, setJudgingId] = useState<string | null>(null);
  const [judgeNotes, setJudgeNotes] = useState<Record<string, { winner: string; scoreA: number; scoreB: number; reasoning: string }>>({});

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = sourceId || sessions[0]?.id;
    if (!target) {
      pushToast({ level: 'warn', message: '请先创建一个源会话' });
      return;
    }
    setCreating(true);
    try {
      await apiFetch(`/api/sessions/${target}/arena`, {
        method: 'POST',
        body: JSON.stringify({ labelA, presetA, labelB, presetB, isolateWorktrees }),
      });
      await refreshState();
      pushToast({
        level: 'success',
        message: isolateWorktrees
          ? '已创建线程与 Git Worktree 双重隔离的 A/B 竞技场'
          : '已创建线程隔离的 A/B 竞技场双分支',
      });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建失败' });
    } finally {
      setCreating(false);
    }
  };

  const setWinner = async (arenaId: string, winner: 'A' | 'B' | 'tie') => {
    try {
      await apiFetch(`/api/arenas/${arenaId}`, {
        method: 'PATCH',
        body: JSON.stringify({ winner }),
      });
      pushToast({ level: 'success', message: `已标定胜出方案：${winner === 'tie' ? '平局' : `分支 ${winner}`}` });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '更新失败' });
    }
  };

  const removeArena = (id: string) => {
    askConfirm({
      title: '删除竞技场记录',
      description: '仅删除对比记录，不会删除已生成的分支会话。',
      confirmLabel: '删除',
      danger: true,
      onConfirm: async () => {
        await apiFetch(`/api/arenas/${id}`, { method: 'DELETE' });
        await refreshState();
      },
    });
  };

  const runAutoJudge = async (arenaId: string) => {
    setJudgingId(arenaId);
    try {
      const res = await apiFetch<{
        recommendedWinner: 'A' | 'B' | 'tie';
        scoreA: number;
        scoreB: number;
        reasoning: string;
      }>(`/api/arenas/${arenaId}/auto-judge`, {
        method: 'POST',
        body: JSON.stringify({ applyWinner: false }),
      });
      setJudgeNotes((prev) => ({
        ...prev,
        [arenaId]: {
          winner: res.recommendedWinner,
          scoreA: res.scoreA,
          scoreB: res.scoreB,
          reasoning: res.reasoning,
        },
      }));
      pushToast({
        level: 'success',
        message: `自动裁决完成：推荐 ${res.recommendedWinner === 'tie' ? '平局' : `分支 ${res.recommendedWinner}`} (A=${res.scoreA} / B=${res.scoreB})`,
      });
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '自动裁决失败' });
    } finally {
      setJudgingId(null);
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="px-5 py-3.5 border-b border-line bg-surface/70 shrink-0 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <Swords className="w-4 h-4 text-accent-text" />
            <span>A/B 分叉竞技场 &amp; 自动化 Eval 实验室</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5">
            线程与 Worktree 双重隔离对照、一键自动裁决，以及多模型批量回归评测与 Pareto 前沿分析。
          </p>
        </div>
        <div className="flex items-center gap-1 rounded-lg bg-elevated p-1" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'arena'}
            onClick={() => setTab('arena')}
            className={`inline-flex items-center gap-1.5 px-3 h-7 rounded-md text-xs font-medium cursor-pointer transition-all ${
              tab === 'arena' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
            }`}
          >
            <Swords className="w-3.5 h-3.5" /> A/B 竞技场
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'eval'}
            onClick={() => setTab('eval')}
            className={`inline-flex items-center gap-1.5 px-3 h-7 rounded-md text-xs font-medium cursor-pointer transition-all ${
              tab === 'eval' ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg-2'
            }`}
          >
            <FlaskConical className="w-3.5 h-3.5" /> Eval 实验室
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-5">
        {tab === 'eval' ? (
          <Suspense fallback={<div className="py-12 text-center text-xs text-fg-muted">加载 Eval 实验室中...</div>}>
            <EvalLabPanel />
          </Suspense>
        ) : (
          <>
        {/* Creator Card */}
        <form onSubmit={(e) => void handleCreate(e)} className="card p-4 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
          <label className="md:col-span-2 space-y-1.5">
            <span className="text-xs text-fg-muted font-medium">源会话</span>
            <select
              value={sourceId || sessions[0]?.id || ''}
              onChange={(e) => setSourceId(e.target.value)}
              className="select w-full"
            >
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1.5">
            <span className="text-xs text-fg-muted font-medium">分支 A 阵型</span>
            <select
              value={presetA}
              onChange={(e) => setPresetA(e.target.value as DebatePresetId)}
              className="select w-full"
            >
              {Object.values(DEBATE_PRESETS).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.badge}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1.5">
            <span className="text-xs text-fg-muted font-medium">分支 A 标签</span>
            <input value={labelA} onChange={(e) => setLabelA(e.target.value)} className="input" />
          </label>
          <label className="space-y-1.5">
            <span className="text-xs text-fg-muted font-medium">分支 B 阵型</span>
            <select
              value={presetB}
              onChange={(e) => setPresetB(e.target.value as DebatePresetId)}
              className="select w-full"
            >
              {Object.values(DEBATE_PRESETS).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.badge}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1.5">
            <span className="text-xs text-fg-muted font-medium">分支 B 标签</span>
            <input value={labelB} onChange={(e) => setLabelB(e.target.value)} className="input" />
          </label>
          <label className="md:col-span-4 flex items-center gap-2 text-xs text-fg-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={isolateWorktrees}
              onChange={(e) => setIsolateWorktrees(e.target.checked)}
              className="rounded accent-[var(--accent)]"
            />
            <GitBranch className="w-3.5 h-3.5 text-accent-text shrink-0" />
            <span>为 A/B 双分支自动派生独立 Git Worktree 代码沙盒（真改代码 + 独立单测互不覆盖）</span>
          </label>
          <button type="submit" disabled={creating || sessions.length === 0} className="md:col-span-2 btn btn-primary">
            <Plus className="w-4 h-4" /> 创建 A/B 对比
          </button>
        </form>

        {/* Arena Comparisons */}
        {arenas.length === 0 ? (
          <div className="py-16 text-center text-xs text-fg-muted">
            暂无 A/B 竞技场记录，在上方选择会话即可创建
          </div>
        ) : (
          <div className="space-y-4">
            {arenas.map((a) => (
              <div key={a.id} className="card p-4 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-ui font-semibold text-fg">{a.goal || 'A/B 对比实验'}</div>
                    <div className="text-2xs font-mono text-fg-faint mt-0.5">ID: {a.id}</div>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      disabled={judgingId === a.id}
                      onClick={() => void runAutoJudge(a.id)}
                      className="btn btn-secondary btn-sm"
                    >
                      <Scale className="w-3 h-3" /> {judgingId === a.id ? '裁决中...' : '自动裁决'}
                    </button>
                    {(['A', 'B', 'tie'] as const).map((w) => (
                      <button
                        key={w}
                        type="button"
                        onClick={() => void setWinner(a.id, w)}
                        className={`btn btn-sm ${
                          a.winner === w
                            ? 'bg-warning/15 border border-warning/45 text-warning'
                            : 'btn-secondary'
                        }`}
                      >
                        <Trophy className="w-3 h-3" /> {w === 'tie' ? '平局' : `胜出 ${w}`}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => removeArena(a.id)}
                      aria-label="删除记录"
                      className="btn btn-ghost btn-icon-sm hover:text-danger"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {judgeNotes[a.id] && (
                  <div className="rounded-lg border border-accent/35 bg-accent-soft/60 px-3 py-2 text-xs flex items-center justify-between gap-2 flex-wrap">
                    <div className="text-fg-2 min-w-0">
                      <span className="font-semibold text-fg mr-1.5">
                        自动裁决推荐：{judgeNotes[a.id]!.winner === 'tie' ? '平局' : `分支 ${judgeNotes[a.id]!.winner}`}
                      </span>
                      <span className="font-mono text-2xs text-fg-muted">{judgeNotes[a.id]!.reasoning}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void setWinner(a.id, judgeNotes[a.id]!.winner as 'A' | 'B' | 'tie')}
                      className="btn btn-primary btn-sm shrink-0"
                    >
                      采纳推荐
                    </button>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {[
                    { key: 'A', label: a.branchALabel, sid: a.branchASessionId, stats: a.statsA, bar: 'bg-accent' },
                    { key: 'B', label: a.branchBLabel, sid: a.branchBSessionId, stats: a.statsB, bar: 'bg-info' },
                  ].map((br) => {
                    const isWinner = a.winner === br.key;
                    return (
                      <div
                        key={br.key}
                        className={`relative overflow-hidden rounded-xl border p-4 space-y-3 ${
                          isWinner
                            ? 'border-warning/45 bg-warning/[0.04]'
                            : 'border-line bg-canvas/70'
                        }`}
                      >
                        <div
                          aria-hidden="true"
                          className={`absolute inset-x-0 top-0 h-[2px] ${isWinner ? 'bg-warning' : br.bar}`}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-ui font-semibold text-fg flex items-center gap-2">
                            <span>
                              分支 {br.key} · {br.label}
                            </span>
                            {isWinner && <span className="chip tone-warning">胜出</span>}
                          </span>
                          <button
                            type="button"
                            onClick={() => setActiveSessionId(br.sid)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-accent-text hover:underline cursor-pointer"
                          >
                            打开会话 <ArrowUpRight className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        {br.stats ? (
                          <div className="grid grid-cols-3 gap-2">
                            <div className="rounded-lg bg-elevated p-2.5">
                              <div className="text-2xs text-fg-faint">状态 / 轮次</div>
                              <div className="font-mono text-xs font-semibold tabular-nums text-fg mt-0.5">
                                {br.stats.status} ({br.stats.rounds}/{br.stats.maxRounds})
                              </div>
                            </div>
                            <div className="rounded-lg bg-elevated p-2.5">
                              <div className="text-2xs text-fg-faint">回复 / 耗时</div>
                              <div className="font-mono text-xs font-semibold tabular-nums text-fg mt-0.5">
                                {br.stats.agentReplies} 条 · {(br.stats.totalDurationMs / 1000).toFixed(1)}s
                              </div>
                            </div>
                            <div className="rounded-lg bg-elevated p-2.5">
                              <div className="text-2xs text-fg-faint">验证通过</div>
                              <div className="font-mono text-xs font-semibold tabular-nums text-fg mt-0.5">
                                {br.stats.verificationPassed}/{br.stats.verificationTotal}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="text-xs text-fg-muted">分支会话已删除</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
          </>
        )}
      </div>
    </div>
  );
}

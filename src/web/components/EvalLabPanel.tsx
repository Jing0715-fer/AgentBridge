import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { Award, CheckCircle2, FolderSync, Play, Plus, RefreshCw, Trash2, XCircle } from 'lucide-react';
import { apiFetch } from '@web/api/client';
import { useAppStore } from '@web/store/useAppStore';

const CanaryExperimentsTab = lazy(() =>
  import('./CanaryExperimentsTab').then((m) => ({ default: m.CanaryExperimentsTab }))
);
const FlywheelCard = lazy(() =>
  import('./FlywheelCard').then((m) => ({ default: m.FlywheelCard }))
);
const RepoLeaderboardCard = lazy(() =>
  import('./RepoLeaderboardCard').then((m) => ({ default: m.RepoLeaderboardCard }))
);

interface EvalSuiteDto {
  id: string;
  name: string;
  description: string;
  source: 'manual' | 'repo_config';
  cases: Array<{ id: string; name: string; prompt: string }>;
  candidates: Array<{ id: string; label: string; providerId: string; model?: string }>;
  rubric: Array<{ id: string; name: string; weight: number }>;
  judgeProviderId: string | null;
}

interface EvalRunDto {
  id: string;
  suiteId: string;
  suiteName: string;
  status: string;
  totalTasks: number;
  completedTasks: number;
  summary: {
    candidates: Array<{
      candidateId: string;
      label: string;
      providerId: string;
      model: string;
      totalCases: number;
      passedCases: number;
      passRatePct: number;
      avgDeterministicScore: number;
      avgJudgeScore: number | null;
      avgFinalScore: number;
      p95LatencyMs: number;
      totalEstimatedUsd: number;
    }>;
    paretoFrontier: string[];
    overallPassRatePct: number;
  };
  startedAt: string;
}

interface EvalCaseResultDto {
  id: string;
  caseId: string;
  candidateId: string;
  passed: boolean;
  deterministicScore: number;
  judgeScore: number | null;
  finalScore: number;
  latencyMs: number;
  assertions: Array<{ kind: string; ok: boolean; detail: string }>;
  error: string | null;
}

export function EvalLabPanel() {
  const config = useAppStore((s) => s.config);
  const pushToast = useAppStore((s) => s.pushToast);

  const [subTab, setSubTab] = useState<'suites' | 'canary'>('suites');
  const [suites, setSuites] = useState<EvalSuiteDto[]>([]);
  const [runs, setRuns] = useState<EvalRunDto[]>([]);
  const [activeRun, setActiveRun] = useState<{ run: EvalRunDto; results: EvalCaseResultDto[] } | null>(null);
  const [runningSuiteId, setRunningSuiteId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [form, setForm] = useState({
    name: '',
    prompt: '请输出包含 keys: summary, steps 的 JSON 方案，说明如何优化 SQLite 查询性能。',
    regexMatch: 'summary',
    providerA: 'pool:auto:coding',
    providerB: 'pool:auto:fast',
  });

  const loadData = useCallback(async () => {
    try {
    const res = await apiFetch<{ suites: EvalSuiteDto[]; recentRuns: EvalRunDto[] }>('/api/evals/suites');
    setSuites(res.suites || []);
    setRuns(res.recentRuns || []);
    } catch {}
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const syncRepo = async () => {
    try {
      const res = await apiFetch<{ count: number }>('/api/evals/suites/sync-repo', {
        method: 'POST',
        body: JSON.stringify({ repoDir: config?.writePolicy.defaultWorkspace }),
      });
      pushToast({ level: 'success', message: `已从 .agentbridge/evals/ 同步 ${res.count} 套评测套件` });
      await loadData();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '同步失败' });
    }
  };

  const createQuickSuite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim() || !form.prompt.trim()) {
      pushToast({ level: 'warn', message: '请填写套件名称与评测题目' });
      return;
    }
    setCreating(true);
    try {
      await apiFetch('/api/evals/suites', {
        method: 'POST',
        body: JSON.stringify({
          name: form.name.trim(),
          cases: [{ id: 'case-1', name: '核心验证', prompt: form.prompt.trim(), assertions: { regexMatch: form.regexMatch.trim() ? [form.regexMatch.trim()] : [] } }],
          candidates: [
            { id: 'cand-a', label: `候选 A (${form.providerA})`, providerId: form.providerA },
            { id: 'cand-b', label: `候选 B (${form.providerB})`, providerId: form.providerB },
          ],
        }),
      });
      setForm((p) => ({ ...p, name: '' }));
      pushToast({ level: 'success', message: '已创建自动化评测套件' });
      await loadData();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '创建失败' });
    } finally {
      setCreating(false);
    }
  };

  const runSuite = async (suiteId: string) => {
    setRunningSuiteId(suiteId);
    try {
      const detail = await apiFetch<{ run: EvalRunDto; results: EvalCaseResultDto[] }>(
        `/api/evals/suites/${suiteId}/run?sync=true`,
        { method: 'POST', body: JSON.stringify({ sync: true }) }
      );
      setActiveRun(detail);
      pushToast({
        level: 'success',
        message: `评测完成：总通过率 ${detail.run.summary.overallPassRatePct}%`,
      });
      await loadData();
    } catch (err) {
      pushToast({ level: 'error', message: err instanceof Error ? err.message : '评测执行失败' });
    } finally {
      setRunningSuiteId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2 border-b border-border/60 pb-2">
        <button type="button" onClick={() => setSubTab('suites')} className={`btn btn-sm ${subTab === 'suites' ? 'btn-primary' : 'btn-ghost'}`}>
          Eval 基准套件
        </button>
        <button type="button" onClick={() => setSubTab('canary')} className={`btn btn-sm ${subTab === 'canary' ? 'btn-primary' : 'btn-ghost'}`}>
          金丝雀灰度实验 (v4.6)
        </button>
      </div>
      {subTab === 'canary' ? (
        <Suspense fallback={<div className="text-xs text-fg-muted p-4">加载金丝雀面板...</div>}>
          <CanaryExperimentsTab />
        </Suspense>
      ) : (
      <>
      {/* Top Action & Quick Suite Creator */}
      <form onSubmit={(e) => void createQuickSuite(e)} className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <div className="text-ui font-semibold text-fg">创建或同步自动化 Eval 评测套件</div>
            <div className="text-xs text-fg-muted">
              支持确定性断言（命令验绿 / 正则 / JSON 契约 / 成本延迟）与可选 LLM-as-a-Judge Rubric 评分
            </div>
          </div>
          <button type="button" onClick={() => void syncRepo()} className="btn btn-secondary btn-sm">
            <FolderSync className="w-3.5 h-3.5" /> 同步 .agentbridge/evals/
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
          <input value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} placeholder="套件名称（如 SQL 优化多模型横评）" className="input text-xs" />
          <input value={form.providerA} onChange={(e) => setForm((p) => ({ ...p, providerA: e.target.value }))} placeholder="候选 A providerId" className="input font-mono text-xs" />
          <input value={form.providerB} onChange={(e) => setForm((p) => ({ ...p, providerB: e.target.value }))} placeholder="候选 B providerId" className="input font-mono text-xs" />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
          <input value={form.prompt} onChange={(e) => setForm((p) => ({ ...p, prompt: e.target.value }))} placeholder="评测 Prompt" className="input md:col-span-3 text-xs" />
          <div className="flex gap-2">
            <input value={form.regexMatch} onChange={(e) => setForm((p) => ({ ...p, regexMatch: e.target.value }))} placeholder="必含正则" className="input flex-1 font-mono text-xs" />
            <button type="submit" disabled={creating} className="btn btn-primary btn-sm shrink-0">
              <Plus className="w-3.5 h-3.5" /> 新建
            </button>
          </div>
        </div>
      </form>

      {/* Suite List */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="section-label">评测套件 ({suites.length})</h2>
          <button type="button" onClick={() => void loadData()} className="btn btn-ghost btn-sm">
            <RefreshCw className="w-3 h-3" /> 刷新
          </button>
        </div>

        {suites.length === 0 ? (
          <div className="card p-8 text-center text-xs text-fg-muted">
            暂无 Eval 套件，可在上方新建或同步仓库 `.agentbridge/evals/*.json`
          </div>
        ) : (
          suites.map((s) => (
            <div key={s.id} className="card p-3.5 flex items-center justify-between gap-3 flex-wrap">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-ui font-semibold text-fg">{s.name}</span>
                  <span className={`chip ${s.source === 'repo_config' ? 'tone-success' : 'tone-neutral'}`}>
                    {s.source === 'repo_config' ? 'Repo 配置' : '手动创建'}
                  </span>
                  <span className="chip tone-info font-mono tabular-nums">
                    {s.cases.length} 用例 × {s.candidates.length} 候选
                  </span>
                  {s.judgeProviderId && <span className="chip tone-accent font-mono">Judge:{s.judgeProviderId}</span>}
                </div>
                {s.description && <div className="text-xs text-fg-muted truncate">{s.description}</div>}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={runningSuiteId === s.id}
                  onClick={() => void runSuite(s.id)}
                  className="btn btn-primary btn-sm"
                >
                  <Play className="w-3 h-3 fill-current" /> {runningSuiteId === s.id ? '评测中...' : '运行评测'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await apiFetch(`/api/evals/suites/${s.id}`, { method: 'DELETE' });
                    await loadData();
                  }}
                  aria-label="删除套件"
                  className="btn btn-ghost btn-icon-sm text-fg-faint hover:text-danger"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Recent Runs & Active Comparison Matrix */}
      {runs.length > 0 && (
        <div className="space-y-2.5">
          <h2 className="section-label">历史评测报告 ({runs.length})</h2>
          <div className="flex flex-wrap gap-2">
            {runs.slice(0, 8).map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={async () => {
                  const detail = await apiFetch<{ run: EvalRunDto; results: EvalCaseResultDto[] }>(
                    `/api/evals/runs/${r.id}`
                  );
                  setActiveRun(detail);
                }}
                className={`rounded-lg border px-3 py-1.5 text-xs font-mono cursor-pointer transition-colors ${
                  activeRun?.run.id === r.id
                    ? 'border-accent bg-accent-soft text-fg'
                    : 'border-line bg-elevated text-fg-2 hover:border-line-strong'
                }`}
              >
                {r.suiteName} · {r.summary.overallPassRatePct}% ({r.completedTasks}/{r.totalTasks})
              </button>
            ))}
          </div>
        </div>
      )}

      {activeRun && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-ui font-semibold text-fg">
              评测对比矩阵 · {activeRun.run.suiteName}
            </div>
            <span className="chip tone-accent font-mono tabular-nums">
              总通过率 {activeRun.run.summary.overallPassRatePct}%
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-line text-fg-muted">
                  <th className="py-2 pr-3 font-medium">候选组合</th>
                  <th className="py-2 px-3 font-medium">通过率</th>
                  <th className="py-2 px-3 font-medium">确定性分</th>
                  <th className="py-2 px-3 font-medium">裁判分</th>
                  <th className="py-2 px-3 font-medium">综合分</th>
                  <th className="py-2 px-3 font-medium">P95 延迟</th>
                  <th className="py-2 pl-3 font-medium">估算 USD</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line font-mono tabular-nums">
                {activeRun.run.summary.candidates.map((c) => {
                  const isPareto = activeRun.run.summary.paretoFrontier.includes(c.candidateId);
                  return (
                    <tr key={c.candidateId} className="hover:bg-hover/40">
                      <td className="py-2 pr-3 font-sans">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-fg">{c.label}</span>
                          {isPareto && (
                            <span className="chip tone-success">
                              <Award className="w-3 h-3" /> Pareto
                            </span>
                          )}
                        </div>
                        <div className="text-2xs font-mono text-fg-faint">
                          {c.providerId} · {c.model || 'default'}
                        </div>
                      </td>
                      <td className="py-2 px-3">
                        {c.passRatePct}% ({c.passedCases}/{c.totalCases})
                      </td>
                      <td className="py-2 px-3">{c.avgDeterministicScore}</td>
                      <td className="py-2 px-3">{c.avgJudgeScore ?? '—'}</td>
                      <td className="py-2 px-3 font-semibold text-fg">{c.avgFinalScore}</td>
                      <td className="py-2 px-3">{c.p95LatencyMs}ms</td>
                      <td className="py-2 pl-3">${c.totalEstimatedUsd.toFixed(4)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {activeRun.results.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-line">
              <div className="text-2xs font-medium text-fg-muted">逐用例断言明细</div>
              {activeRun.results.slice(0, 20).map((r) => (
                <div key={r.id} className="rounded-lg bg-elevated/60 px-3 py-2 text-xs flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 font-mono">
                      {r.passed ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-danger shrink-0" />
                      )}
                      <span className="text-fg font-medium">{r.caseId}</span>
                      <span className="text-fg-faint">· {r.candidateId}</span>
                      <span className="text-fg-muted">· {r.finalScore}分</span>
                    </div>
                    <div className="text-2xs text-fg-muted truncate">
                      {r.assertions.map((a) => `${a.ok ? '✓' : '✗'} ${a.detail}`).join(' | ')}
                    </div>
                  </div>
                  <span className="text-2xs font-mono text-fg-faint shrink-0 tabular-nums">{r.latencyMs}ms</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      </>
      )}
      <Suspense fallback={null}>
        <FlywheelCard />
        <RepoLeaderboardCard />
      </Suspense>
    </div>
  );
}

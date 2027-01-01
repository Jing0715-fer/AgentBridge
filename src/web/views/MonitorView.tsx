import { useEffect, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import { DEBATE_PRESETS } from '@shared/constants';
import { apiFetch } from '@web/api/client';
import { formatBytes, formatTimeShort } from '@web/utils/markdown';

export function MonitorView() {
  const [summary, setSummary] = useState<any>(null);
  const [metrics, setMetrics] = useState<any>(null);
  const [costAttr, setCostAttr] = useState<any>(null);
  const [webhooks, setWebhooks] = useState<Array<{ id: string; url: string; events: string[]; enabled: boolean }>>([]);
  const [newWhUrl, setNewWhUrl] = useState('');
  const [whStatus, setWhStatus] = useState('');
  const [loading, setLoading] = useState(true);

  const load = async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const [s, m, wh, ca] = await Promise.all([
        apiFetch('/api/monitor/summary', { signal }),
        apiFetch('/api/metrics/collaboration', { signal }),
        apiFetch<{ webhooks: Array<{ id: string; url: string; events: string[]; enabled: boolean }> }>(
          '/api/control-plane/outbound-webhooks',
          { signal }
        ).catch(() => ({ webhooks: [] })),
        apiFetch('/api/benchmarks/cost-attribution', { signal }).catch(() => null),
      ]);
      setSummary(s);
      setMetrics(m);
      setWebhooks(wh.webhooks || []);
      setCostAttr(ca);
    } catch {
      // ignore abort
    } finally {
      setLoading(false);
    }
  };

  const handleAddWebhook = async () => {
    const url = newWhUrl.trim();
    if (!url) return;
    try {
      await apiFetch('/api/control-plane/outbound-webhooks', {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      setNewWhUrl('');
      setWhStatus('已添加出站 Webhook 订阅');
      await load();
    } catch (err) {
      setWhStatus(err instanceof Error ? err.message : '添加失败');
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    try {
      await apiFetch(`/api/control-plane/outbound-webhooks/${id}`, { method: 'DELETE' });
      setWhStatus('已删除订阅');
      await load();
    } catch {}
  };

  const handleDryRunWebhooks = async () => {
    try {
      const res = await apiFetch<{ receipts: Array<{ ok: boolean }> }>('/api/control-plane/outbound-webhooks/test', {
        method: 'POST',
        body: JSON.stringify({ event: 'delivery.merged', dryRun: true }),
      });
      setWhStatus(`演练完成：已签名 ${res.receipts.length} 条回执 (dry-run)`);
    } catch (err) {
      setWhStatus(err instanceof Error ? err.message : '演练失败');
    }
  };

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    const id = setInterval(() => void load(ctrl.signal), 15_000);
    return () => {
      ctrl.abort();
      clearInterval(id);
    };
  }, []);

  const recentBehaviors: any[] = summary?.recentBehaviors || [];
  const byPreset: any[] = metrics?.byPreset || [];
  const byProvider: any[] = metrics?.byProvider || [];

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-canvas">
      <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-line bg-surface/70 shrink-0">
        <div>
          <h1 className="text-[15px] font-semibold tracking-tight text-fg flex items-center gap-2">
            <Activity className="w-4 h-4 text-accent-text" />
            <span>行为监控与真实结构化遥测</span>
          </h1>
          <p className="text-xs text-fg-muted mt-0.5">
            指标源自 SQLite <code className="font-mono text-fg-2">turn_telemetry</code>、<code className="font-mono text-fg-2">verification_runs</code> 与 <code className="font-mono text-fg-2">deliveries</code> 表。
          </p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading} className="btn btn-secondary btn-sm">
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-5 text-ui">
        {metrics && summary && (
          <>
            {/* KPI Summary */}
            <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3">
              {[
                { label: '会话总数 / 活跃', value: `${summary.totals.sessions} / ${summary.totals.activeSessions}` },
                {
                  label: '首验通过率',
                  value:
                    metrics.summary.firstPassVerifyRate !== null && metrics.summary.firstPassVerifyRate !== undefined
                      ? `${metrics.summary.firstPassVerifyRate}%`
                      : '-',
                },
                { label: '平均收敛轮次', value: `${metrics.summary.avgRoundsToComplete} 轮` },
                {
                  label: '延迟 P50 / P95',
                  value: metrics.summary.p50LatencyMs
                    ? `${(metrics.summary.p50LatencyMs / 1000).toFixed(1)}s / ${(metrics.summary.p95LatencyMs / 1000).toFixed(1)}s`
                    : '-',
                },
                {
                  label: '单次绿交均耗 Token',
                  value:
                    metrics.summary.avgTokensPerGreenDelivery !== null &&
                    metrics.summary.avgTokensPerGreenDelivery !== undefined
                      ? Number(metrics.summary.avgTokensPerGreenDelivery).toLocaleString()
                      : '-',
                },
                {
                  label: '自动熔断拦截',
                  value: `${Number(metrics.summary.circuitBreakerIntercepts || 0)} 次`,
                },
                {
                  label: '累计估算 Token',
                  value: Number(metrics.summary.totalEstimatedTokens || 0).toLocaleString(),
                },
                { label: 'SQLite 存储占用', value: formatBytes(summary.totals.dbFileBytes) },
              ].map((k) => (
                <div key={k.label} className="card p-4">
                  <div className="section-label">{k.label}</div>
                  <div className="mt-2 text-lg leading-7 font-semibold tracking-tight font-mono tabular-nums text-fg">
                    {k.value}
                  </div>
                </div>
              ))}
            </div>

            {/* v3.3/v3.4 Comparative A/B & ROI Benchmarks + Pitfall Pack Export/Import */}
            {metrics.comparisons && (
              <div className="card overflow-hidden">
                <div className="px-4 py-3 border-b border-line flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-ui font-semibold text-fg">v3.4 收益对照基准 (A/B & ROI)</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const data = await apiFetch<Record<string, unknown>>('/api/pitfalls/export');
                          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = `agentbridge-pitfalls-${new Date().toISOString().slice(0, 10)}.json`;
                          a.click();
                          URL.revokeObjectURL(url);
                        } catch {
                          // ignore download error
                        }
                      }}
                      className="btn btn-secondary btn-xs"
                    >
                      导出脱敏 Pitfall 包
                    </button>
                    <label className="btn btn-secondary btn-xs cursor-pointer">
                      导入 Pitfall 包
                      <input
                        type="file"
                        accept="application/json,.json"
                        className="hidden"
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          try {
                            const parsed = JSON.parse(await file.text()) as { items?: unknown[] };
                            const targetWs = summary?.config?.writePolicy?.defaultWorkspace || '.';
                            await apiFetch('/api/pitfalls/import', {
                              method: 'POST',
                              body: JSON.stringify({ targetWorkspaceDir: targetWs, items: parsed.items || [] }),
                            });
                            await load();
                          } catch {
                            // ignore invalid JSON
                          }
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const srcWs = summary?.config?.writePolicy?.defaultWorkspace || undefined;
                          await apiFetch('/api/pitfalls/sync-all', {
                            method: 'POST',
                            body: JSON.stringify({ sourceWorkspaceDir: srcWs }),
                          });
                          await load();
                        } catch {
                          // ignore sync error
                        }
                      }}
                      className="btn btn-secondary btn-xs"
                    >
                      跨仓同步 Pitfall
                    </button>
                    <span className="section-label">Before / After</span>
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 divide-y md:divide-y-0 md:divide-x divide-line text-xs">
                  <div className="p-4 space-y-1">
                    <div className="section-label">静默契约 Token 对照</div>
                    <div className="font-mono text-fg tabular-nums">
                      ON: {metrics.comparisons.silentContract.onAvgTokensPerGreenDelivery !== null ? Number(metrics.comparisons.silentContract.onAvgTokensPerGreenDelivery).toLocaleString() : '-'} · OFF: {metrics.comparisons.silentContract.offAvgTokensPerGreenDelivery !== null ? Number(metrics.comparisons.silentContract.offAvgTokensPerGreenDelivery).toLocaleString() : '-'}
                    </div>
                    <div className="text-fg-muted">
                      会话 {metrics.comparisons.silentContract.onSessions} / {metrics.comparisons.silentContract.offSessions}
                    </div>
                  </div>
                  <div className="p-4 space-y-1">
                    <div className="section-label">Pitfall 经验库命中</div>
                    <div className="font-mono text-fg tabular-nums">
                      {metrics.comparisons.pitfalls.entryCount} 条 · {metrics.comparisons.pitfalls.totalHits} 次命中
                    </div>
                    <div className="text-fg-muted">
                      首验通过率: {metrics.comparisons.pitfalls.firstPassVerifyRate !== null ? `${metrics.comparisons.pitfalls.firstPassVerifyRate}%` : '-'}
                    </div>
                  </div>
                  <div className="p-4 space-y-1">
                    <div className="section-label">Visual Verify 视觉拦截</div>
                    <div className="font-mono text-fg tabular-nums">
                      共 {metrics.comparisons.visualVerify.totalRuns} 次 · 拦截 {metrics.comparisons.visualVerify.failedRuns} 次
                    </div>
                    <div className="text-fg-muted">
                      基线差异回归: {metrics.comparisons.visualVerify.diffRegressions} 次
                    </div>
                  </div>
                  <div className="p-4 space-y-1">
                    <div className="section-label">Fork-from-Failure 挽救率</div>
                    <div className="font-mono text-fg tabular-nums">
                      Fork: {metrics.comparisons.forkReplay.forkedCompletionRate !== null ? `${metrics.comparisons.forkReplay.forkedCompletionRate}%` : '-'} · 常规: {metrics.comparisons.forkReplay.standardCompletionRate !== null ? `${metrics.comparisons.forkReplay.standardCompletionRate}%` : '-'}
                    </div>
                    <div className="text-fg-muted">
                      样本 {metrics.comparisons.forkReplay.forkedSessions} / {metrics.comparisons.forkReplay.standardSessions}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* v3.1 Preset & Provider Comparison Cards */}
            {(byPreset.length > 0 || byProvider.length > 0) && (
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                <div className="card overflow-hidden">
                  <div className="px-4 py-3 border-b border-line flex items-center justify-between">
                    <span className="text-ui font-semibold text-fg">按讨论阵型 (Preset) 效能对比</span>
                    <span className="section-label">First-Pass / P95</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-elevated/70">
                        <tr className="border-b border-line text-2xs uppercase tracking-wider text-fg-faint">
                          <th className="py-2 px-4 font-medium">阵型</th>
                          <th className="py-2 px-3 font-medium">会话 / 轮次</th>
                          <th className="py-2 px-3 font-medium">首验率</th>
                          <th className="py-2 px-3 font-medium">P50 / P95</th>
                          <th className="py-2 px-3 font-medium">Token</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line font-mono text-xs tabular-nums">
                        {byPreset.map((row: any) => {
                          const label = (DEBATE_PRESETS as Record<string, { badge: string }>)[row.debatePreset]?.badge || row.debatePreset;
                          return (
                            <tr key={row.debatePreset} className="hover:bg-hover/40 transition-colors">
                              <td className="py-2 px-4 font-sans font-medium text-fg">{label}</td>
                              <td className="py-2 px-3 text-fg-2">
                                {row.sessions} / {row.turns}
                              </td>
                              <td className="py-2 px-3">
                                {row.firstPassVerifyRate !== null ? (
                                  <span className={row.firstPassVerifyRate >= 70 ? 'text-success font-medium' : 'text-warning font-medium'}>
                                    {row.firstPassVerifyRate}%
                                  </span>
                                ) : (
                                  <span className="text-fg-faint">-</span>
                                )}
                              </td>
                              <td className="py-2 px-3 text-fg-2">
                                {row.p50LatencyMs
                                  ? `${(row.p50LatencyMs / 1000).toFixed(1)}s / ${(row.p95LatencyMs / 1000).toFixed(1)}s`
                                  : '-'}
                              </td>
                              <td className="py-2 px-3 text-accent-text">{Number(row.totalTokens || 0).toLocaleString()}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="card overflow-hidden">
                  <div className="px-4 py-3 border-b border-line flex items-center justify-between">
                    <span className="text-ui font-semibold text-fg">按 Provider 效能与延迟分布</span>
                    <span className="section-label">Provider SLA</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-elevated/70">
                        <tr className="border-b border-line text-2xs uppercase tracking-wider text-fg-faint">
                          <th className="py-2 px-4 font-medium">Provider</th>
                          <th className="py-2 px-3 font-medium">成功率 / Pass@1</th>
                          <th className="py-2 px-3 font-medium">P50 / P95</th>
                          <th className="py-2 px-3 font-medium">单轮 Token</th>
                          <th className="py-2 px-3 font-medium">总 Token</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line font-mono text-xs tabular-nums">
                        {byProvider.map((row: any) => (
                          <tr key={row.providerId} className="hover:bg-hover/40 transition-colors">
                            <td className="py-2 px-4 font-medium text-fg">
                              <span>{row.providerId}</span>
                              {row.paretoOptimal && (
                                <span className="ml-1.5 px-1.5 py-0.5 rounded bg-success/15 text-success text-2xs font-sans">
                                  ★ Pareto
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3">
                              <span className={row.successRate >= 85 ? 'text-success font-medium' : 'text-warning font-medium'}>
                                {row.successRate}%
                              </span>
                              {typeof row.passAt1Rate === 'number' && (
                                <span className="ml-1 text-2xs text-fg-muted">({row.passAt1Rate}%)</span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-fg-2">
                              {row.p50LatencyMs
                                ? `${(row.p50LatencyMs / 1000).toFixed(1)}s / ${(row.p95LatencyMs / 1000).toFixed(1)}s`
                                : '-'}
                            </td>
                            <td className="py-2 px-3 text-fg-2">{Number(row.avgTokensPerTurn || 0).toLocaleString()}</td>
                            <td className="py-2 px-3 text-accent-text">{Number(row.totalTokens || 0).toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}

            {/* Per-Agent Telemetry Table */}
            <div className="card overflow-hidden">
              <div className="px-4 py-3 border-b border-line flex items-center justify-between">
                <span className="text-ui font-semibold text-fg">各 Agent 执行成功率、延迟与上下文节省</span>
                <span className="section-label">Telemetry</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 bg-elevated/80 backdrop-blur-xs">
                    <tr className="border-b border-line text-2xs uppercase tracking-wider text-fg-faint">
                      <th className="py-2.5 px-4 font-medium">Agent</th>
                      <th className="py-2.5 px-3 font-medium">成功 / 失败</th>
                      <th className="py-2.5 px-3 font-medium">成功率</th>
                      <th className="py-2.5 px-3 font-medium">平均延迟</th>
                      <th className="py-2.5 px-3 font-medium">增量节省</th>
                      <th className="py-2.5 px-3 font-medium">小时配额</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line font-mono text-xs tabular-nums">
                    {metrics.agents.map((ag: any) => {
                      const rt = summary.agents.find((x: any) => x.id === ag.id);
                      const rate = Math.max(0, Math.min(100, Number(ag.successRate) || 0));
                      const barTone = rate >= 85 ? 'bg-success' : rate >= 60 ? 'bg-warning' : 'bg-danger';
                      return (
                        <tr key={ag.id} className="hover:bg-hover/50 transition-colors">
                          <td className="py-2.5 px-4 font-sans font-medium text-fg">
                            <span>{ag.name}</span>{' '}
                            <span className="text-fg-faint font-mono text-xs">@{ag.handle}</span>
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="text-success font-medium">{ag.turns}</span>
                            <span className="text-fg-faint mx-1">/</span>
                            <span className="text-danger font-medium">{ag.failedTurns}</span>
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="flex items-center gap-2">
                              <span className="w-9 text-fg-2">{rate}%</span>
                              <div className="w-16 h-1.5 rounded-full bg-elevated overflow-hidden">
                                <div className={`h-full rounded-full ${barTone}`} style={{ width: `${rate}%` }} />
                              </div>
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-fg-2">
                            {ag.avgLatencyMs ? `${(ag.avgLatencyMs / 1000).toFixed(1)}s` : '-'}
                          </td>
                          <td className="py-2.5 px-3 text-accent-text font-medium">{ag.savingPct}%</td>
                          <td className="py-2.5 px-3 text-fg-2">
                            {rt ? `${rt.usedThisHour}/${rt.maxPerHour}` : '-'}
                            {rt?.cooldownRemainingSec ? (
                              <span className="ml-1 text-warning">(冷却 {rt.cooldownRemainingSec}s)</span>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* v3.9 FinOps Cost Attribution Board */}
            {costAttr && (
              <div className="card overflow-hidden">
                <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-ui font-semibold text-fg">FinOps 成本归因看板</span>
                    <span className="chip tone-neutral font-mono tabular-nums">
                      ${Number(costAttr.totalEstimatedUsd || 0).toFixed(4)}
                    </span>
                    <span className="text-xs text-fg-muted font-mono tabular-nums">
                      {Number(costAttr.totalTokens || 0).toLocaleString()} tokens · {costAttr.totalTurns || 0} turns
                    </span>
                  </div>
                  <a
                    href="/api/benchmarks/cost-attribution.csv"
                    download="agentbridge-cost-attribution.csv"
                    className="btn btn-secondary btn-xs"
                  >
                    导出 CSV
                  </a>
                </div>
                <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-line">
                  <div className="p-3">
                    <div className="text-xs font-medium text-fg-muted mb-2">Top Workspaces (USD)</div>
                    {(costAttr.byWorkspace || []).length === 0 ? (
                      <div className="text-xs text-fg-faint py-4 text-center">暂无成本记录</div>
                    ) : (
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-fg-faint border-b border-line">
                            <th className="text-left py-1 font-medium">Workspace</th>
                            <th className="text-right py-1 font-medium">Tokens</th>
                            <th className="text-right py-1 font-medium">USD</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line/60">
                          {(costAttr.byWorkspace || []).slice(0, 6).map((w: any) => (
                            <tr key={w.workspaceDir}>
                              <td className="py-1.5 font-mono truncate max-w-[220px]" title={w.workspaceDir}>
                                {w.workspaceDir}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums text-fg-muted">
                                {Number(w.tokens || 0).toLocaleString()}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums text-fg">
                                ${Number(w.estimatedUsd || 0).toFixed(4)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                  <div className="p-3">
                    <div className="text-xs font-medium text-fg-muted mb-2">Top Sessions (USD)</div>
                    {(costAttr.bySession || []).length === 0 ? (
                      <div className="text-xs text-fg-faint py-4 text-center">暂无会话成本</div>
                    ) : (
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-fg-faint border-b border-line">
                            <th className="text-left py-1 font-medium">Session</th>
                            <th className="text-right py-1 font-medium">Turns</th>
                            <th className="text-right py-1 font-medium">USD</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line/60">
                          {(costAttr.bySession || []).slice(0, 6).map((s: any) => (
                            <tr key={s.sessionId}>
                              <td className="py-1.5 truncate max-w-[220px]" title={s.title}>
                                {s.title}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums text-fg-muted">{s.turns}</td>
                              <td className="py-1.5 text-right font-mono tabular-nums text-fg">
                                ${Number(s.estimatedUsd || 0).toFixed(4)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* v3.8 Outbound Signed Webhook Bus */}
            <div className="card overflow-hidden">
              <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-ui font-semibold text-fg">出站 Webhook 治理总线 (HMAC-SHA256)</span>
                  <span className="chip tone-neutral font-mono tabular-nums">{webhooks.length}</span>
                </div>
                <div className="flex items-center gap-2">
                  {whStatus && <span className="text-xs text-accent-text">{whStatus}</span>}
                  <button
                    type="button"
                    onClick={() => void handleDryRunWebhooks()}
                    disabled={webhooks.length === 0}
                    className="btn btn-secondary btn-xs"
                  >
                    演练 (Dry-Run)
                  </button>
                </div>
              </div>
              <div className="p-4 space-y-3">
                <div className="flex gap-2">
                  <input
                    value={newWhUrl}
                    onChange={(e) => setNewWhUrl(e.target.value)}
                    placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    className="input flex-1 text-xs font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddWebhook()}
                    disabled={!newWhUrl.trim()}
                    className="btn btn-primary btn-sm shrink-0"
                  >
                    添加订阅
                  </button>
                </div>
                {webhooks.length === 0 ? (
                  <div className="text-xs text-fg-muted">暂无出站订阅（支持 blast_radius.blocked / budget.exceeded / delivery.merged / session.completed）</div>
                ) : (
                  <div className="divide-y divide-line rounded-lg border border-line">
                    {webhooks.map((w) => (
                      <div key={w.id} className="px-3 py-2 flex items-center justify-between gap-3 text-xs">
                        <div className="min-w-0">
                          <div className="font-mono text-fg truncate">{w.url}</div>
                          <div className="text-2xs text-fg-faint mt-0.5">{w.events.join(' · ')}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteWebhook(w.id)}
                          className="btn btn-ghost btn-xs text-danger shrink-0"
                        >
                          删除
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Behavior Stream */}
            <div className="card overflow-hidden">
              <div className="px-4 py-3 border-b border-line flex items-center justify-between">
                <span className="text-ui font-semibold text-fg">最近审计行为流</span>
                <span className="chip tone-neutral font-mono tabular-nums">{recentBehaviors.length}</span>
              </div>
              {recentBehaviors.length === 0 ? (
                <div className="py-10 text-center text-xs text-fg-muted">暂无审计行为记录</div>
              ) : (
                <div className="divide-y divide-line max-h-80 overflow-y-auto">
                  {recentBehaviors.slice(0, 60).map((b: any) => (
                    <div
                      key={b.id}
                      className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs hover:bg-hover/40 transition-colors"
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="font-mono font-medium text-accent-text shrink-0">@{b.agentId}</span>
                        <span className="chip tone-neutral font-mono shrink-0">{b.action}</span>
                        <span className="truncate text-fg-2">{b.detail}</span>
                      </div>
                      <span className="font-mono text-2xs tabular-nums text-fg-faint shrink-0">
                        {formatTimeShort(b.timestamp)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

import { DEBATE_PRESETS } from '@shared/constants';
import { formatTimeShort } from '@web/utils/markdown';

export interface PresetMetricRow {
  debatePreset: string;
  sessions: number;
  turns: number;
  firstPassVerifyRate: number | null;
  p50LatencyMs?: number | null;
  p95LatencyMs?: number | null;
  totalTokens?: number;
}

export interface ProviderMetricRow {
  providerId: string;
  paretoOptimal?: boolean;
  successRate: number;
  passAt1Rate?: number;
  p50LatencyMs?: number | null;
  p95LatencyMs?: number | null;
  avgTokensPerTurn?: number;
  totalTokens?: number;
}

export interface AgentMetricRow {
  id: string;
  name: string;
  handle: string;
  turns: number;
  failedTurns: number;
  successRate: number;
  avgLatencyMs?: number | null;
  savingPct: number;
}

export interface AgentRuntimeRow {
  id: string;
  usedThisHour: number;
  maxPerHour: number;
  cooldownRemainingSec?: number;
}

export interface BehaviorLogItem {
  id: string;
  agentId: string;
  action: string;
  detail: string;
  timestamp: string;
}

interface MonitorTelemetryTablesProps {
  byPreset: PresetMetricRow[];
  byProvider: ProviderMetricRow[];
  agents: AgentMetricRow[];
  runtimeAgents: AgentRuntimeRow[];
  recentBehaviors: BehaviorLogItem[];
}

export function MonitorTelemetryTables({
  byPreset,
  byProvider,
  agents,
  runtimeAgents,
  recentBehaviors,
}: MonitorTelemetryTablesProps) {
  return (
    <>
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
                  {byPreset.map((row) => {
                    const label =
                      (DEBATE_PRESETS as Record<string, { badge: string }>)[row.debatePreset]?.badge ||
                      row.debatePreset;
                    return (
                      <tr key={row.debatePreset} className="hover:bg-hover/40 transition-colors">
                        <td className="py-2 px-4 font-sans font-medium text-fg">{label}</td>
                        <td className="py-2 px-3 text-fg-2">
                          {row.sessions} / {row.turns}
                        </td>
                        <td className="py-2 px-3">
                          {row.firstPassVerifyRate !== null ? (
                            <span
                              className={
                                row.firstPassVerifyRate >= 70 ? 'text-success font-medium' : 'text-warning font-medium'
                              }
                            >
                              {row.firstPassVerifyRate}%
                            </span>
                          ) : (
                            <span className="text-fg-faint">-</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-fg-2">
                          {row.p50LatencyMs
                            ? `${(row.p50LatencyMs / 1000).toFixed(1)}s / ${((row.p95LatencyMs || 0) / 1000).toFixed(1)}s`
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
                  {byProvider.map((row) => (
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
                          ? `${(row.p50LatencyMs / 1000).toFixed(1)}s / ${((row.p95LatencyMs || 0) / 1000).toFixed(1)}s`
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
              {agents.map((ag) => {
                const rt = runtimeAgents.find((x) => x.id === ag.id);
                const rate = Math.max(0, Math.min(100, Number(ag.successRate) || 0));
                const barTone = rate >= 85 ? 'bg-success' : rate >= 60 ? 'bg-warning' : 'bg-danger';
                return (
                  <tr key={ag.id} className="hover:bg-hover/50 transition-colors">
                    <td className="py-2.5 px-4 font-sans font-medium text-fg">
                      <span>{ag.name}</span> <span className="text-fg-faint font-mono text-xs">@{ag.handle}</span>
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

      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b border-line flex items-center justify-between">
          <span className="text-ui font-semibold text-fg">最近审计行为流</span>
          <span className="chip tone-neutral font-mono tabular-nums">{recentBehaviors.length}</span>
        </div>
        {recentBehaviors.length === 0 ? (
          <div className="py-10 text-center text-xs text-fg-muted">暂无审计行为记录</div>
        ) : (
          <div className="divide-y divide-line max-h-80 overflow-y-auto">
            {recentBehaviors.slice(0, 60).map((b) => (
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
  );
}

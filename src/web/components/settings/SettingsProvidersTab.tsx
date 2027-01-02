import { DEFAULT_FAILOVER_CHAINS } from '@shared/schemas';

export interface SettingsProvidersTabProps {
  cxTransport: 'mcp' | 'cli';
  setCxTransport: (v: 'mcp' | 'cli') => void;
  cxModel: string;
  setCxModel: (v: string) => void;
  cxEffort: string;
  setCxEffort: (v: string) => void;
  wbModel: string;
  setWbModel: (v: string) => void;
  wbEffort: string;
  setWbEffort: (v: string) => void;
  wbFallback: string;
  setWbFallback: (v: string) => void;
  claudeEnabled: boolean;
  setClaudeEnabled: (v: boolean) => void;
  claudeModel: string;
  setClaudeModel: (v: string) => void;
  oaiEnabled: boolean;
  setOaiEnabled: (v: boolean) => void;
  oaiBaseUrl: string;
  setOaiBaseUrl: (v: string) => void;
  oaiModel: string;
  setOaiModel: (v: string) => void;
  failoverEnabled: boolean;
  setFailoverEnabled: (v: boolean) => void;
  failoverThreshold: number;
  setFailoverThreshold: (v: number) => void;
  failoverCooldownSec: number;
  setFailoverCooldownSec: (v: number) => void;
  failoverChains: Record<string, string>;
  setFailoverChains: React.Dispatch<React.SetStateAction<Record<string, string>>>;
}

export function SettingsProvidersTab(p: SettingsProvidersTabProps) {
  return (
    <div className="space-y-3.5">
      <div className="card p-4 space-y-3">
        <div className="text-ui font-semibold text-fg">Codex CLI / MCP</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">传输方式</span>
            <select
              value={p.cxTransport}
              onChange={(e) => p.setCxTransport(e.target.value as 'mcp' | 'cli')}
              className="select w-full"
            >
              <option value="mcp">MCP (自动回退 CLI)</option>
              <option value="cli">CLI (codex exec)</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">模型</span>
            <input value={p.cxModel} onChange={(e) => p.setCxModel(e.target.value)} className="input font-mono text-xs" />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">推理深度</span>
            <select value={p.cxEffort} onChange={(e) => p.setCxEffort(e.target.value)} className="select w-full">
              <option value="auto">auto</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
            </select>
          </label>
        </div>
      </div>

      <div className="card p-4 space-y-3">
        <div className="text-ui font-semibold text-fg">WorkBuddy CLI (codebuddy -p)</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">主力模型</span>
            <input value={p.wbModel} onChange={(e) => p.setWbModel(e.target.value)} className="input font-mono text-xs" />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">推理深度</span>
            <select value={p.wbEffort} onChange={(e) => p.setWbEffort(e.target.value)} className="select w-full">
              <option value="auto">auto</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="max">max</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">限流备选模型</span>
            <input
              value={p.wbFallback}
              onChange={(e) => p.setWbFallback(e.target.value)}
              placeholder="留空不切换"
              className="input font-mono text-xs"
            />
          </label>
        </div>
      </div>

      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-ui font-semibold text-fg">Claude Code CLI</span>
          <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={p.claudeEnabled}
              onChange={(e) => p.setClaudeEnabled(e.target.checked)}
              className="rounded accent-[var(--accent)]"
            />
            <span>启用</span>
          </label>
        </div>
        <input
          value={p.claudeModel}
          onChange={(e) => p.setClaudeModel(e.target.value)}
          placeholder="模型别名（如 sonnet / opus，留空默认）"
          className="input font-mono text-xs"
        />
      </div>

      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-ui font-semibold text-fg">默认 OpenAI-Compatible 端点 (兼容 v4.1)</span>
          <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={p.oaiEnabled}
              onChange={(e) => p.setOaiEnabled(e.target.checked)}
              className="rounded accent-[var(--accent)]"
            />
            <span>启用</span>
          </label>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <input
            value={p.oaiBaseUrl}
            onChange={(e) => p.setOaiBaseUrl(e.target.value)}
            placeholder="http://127.0.0.1:11434/v1"
            className="input font-mono text-xs"
          />
          <input
            value={p.oaiModel}
            onChange={(e) => p.setOaiModel(e.target.value)}
            placeholder="qwen2.5-coder:14b"
            className="input font-mono text-xs"
          />
        </div>
      </div>

      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-ui font-semibold text-fg">Provider 熔断器与跨 Provider 降级链</div>
            <div className="text-xs text-fg-muted">
              遇 429 / 超时 / 熔断时自动切下一健康 Provider 或同能力模型池端点完成本轮
            </div>
          </div>
          <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer shrink-0">
            <input
              type="checkbox"
              checked={p.failoverEnabled}
              onChange={(e) => p.setFailoverEnabled(e.target.checked)}
              className="rounded accent-[var(--accent)]"
            />
            <span>启用降级</span>
          </label>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">连续故障熔断阈值 (次)</span>
            <input
              type="number"
              min={1}
              max={10}
              value={p.failoverThreshold}
              onChange={(e) => p.setFailoverThreshold(Number(e.target.value) || 2)}
              className="input font-mono tabular-nums"
            />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">熔断冷却时长 (秒)</span>
            <input
              type="number"
              min={10}
              max={1800}
              value={p.failoverCooldownSec}
              onChange={(e) => p.setFailoverCooldownSec(Number(e.target.value) || 120)}
              className="input font-mono tabular-nums"
            />
          </label>
        </div>
        <div className="space-y-2 pt-1">
          {Object.keys(DEFAULT_FAILOVER_CHAINS).map((primary) => (
            <div key={primary} className="grid grid-cols-[120px_1fr] items-center gap-2">
              <span className="text-xs font-mono text-fg-2 truncate">{primary} →</span>
              <input
                value={p.failoverChains[primary] ?? ''}
                onChange={(e) =>
                  p.setFailoverChains((prev) => ({ ...prev, [primary]: e.target.value }))
                }
                placeholder="逗号分隔备选 providerId（如 claude-code, pool:ep-deepseek）"
                className="input h-7 text-xs font-mono"
              />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

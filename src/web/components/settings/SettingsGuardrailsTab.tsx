export interface SettingsGuardrailsTabProps {
  safeEnabled: boolean;
  setSafeEnabled: (v: boolean) => void;
  minCooldown: number;
  setMinCooldown: (v: number) => void;
  maxPerHour: number;
  setMaxPerHour: (v: number) => void;
  blockPush: boolean;
  setBlockPush: (v: boolean) => void;
  hasNotifyWebhook: boolean;
  webhookInput: string;
  setWebhookInput: (v: string) => void;
  onTestWebhook: () => void;
}

export function SettingsGuardrailsTab({
  safeEnabled,
  setSafeEnabled,
  minCooldown,
  setMinCooldown,
  maxPerHour,
  setMaxPerHour,
  blockPush,
  setBlockPush,
  hasNotifyWebhook,
  webhookInput,
  setWebhookInput,
  onTestWebhook,
}: SettingsGuardrailsTabProps) {
  return (
    <div className="space-y-3.5">
      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-ui font-semibold text-fg">订阅防封限流护栏</span>
          <label className="flex items-center gap-1.5 text-xs text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={safeEnabled}
              onChange={(e) => setSafeEnabled(e.target.checked)}
              className="rounded accent-[var(--accent)]"
            />
            <span>启用护栏</span>
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">单 Agent 最小冷却 (秒)</span>
            <input
              type="number"
              min={1}
              max={300}
              value={minCooldown}
              onChange={(e) => setMinCooldown(Number(e.target.value) || 15)}
              className="input font-mono tabular-nums"
            />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-fg-muted">单 Agent 每小时上限 (条)</span>
            <input
              type="number"
              min={1}
              max={500}
              value={maxPerHour}
              onChange={(e) => setMaxPerHour(Number(e.target.value) || 30)}
              className="input font-mono tabular-nums"
            />
          </label>
        </div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={blockPush}
            onChange={(e) => setBlockPush(e.target.checked)}
            className="rounded accent-[var(--accent)]"
          />
          <span className="text-xs text-fg-2">拦截无人值守自动外推（仅允许人工触发）</span>
        </label>
      </div>

      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui font-semibold text-fg">飞书 / 自定义审批告警 Webhook</span>
          <span className={`chip ${hasNotifyWebhook ? 'tone-success' : 'tone-neutral'}`}>
            {hasNotifyWebhook ? '已配置' : '未配置'}
          </span>
        </div>
        <div className="flex gap-2">
          <input
            type="password"
            value={webhookInput}
            onChange={(e) => setWebhookInput(e.target.value)}
            placeholder="输入新的 Webhook URL（留空保持不变）"
            className="input flex-1 font-mono text-xs"
          />
          <button type="button" onClick={onTestWebhook} className="btn btn-secondary shrink-0">
            连通测试
          </button>
        </div>
      </div>
    </div>
  );
}

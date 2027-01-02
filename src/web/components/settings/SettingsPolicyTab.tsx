import type { PermissionTier } from '@shared/schemas';

export interface SettingsPolicyTabProps {
  mode: PermissionTier;
  setMode: (v: PermissionTier) => void;
  defaultWs: string;
  setDefaultWs: (v: string) => void;
  allowedDirsText: string;
  setAllowedDirsText: (v: string) => void;
  allowlistText: string;
  setAllowlistText: (v: string) => void;
  protectSystem: boolean;
  setProtectSystem: (v: boolean) => void;
}

export function SettingsPolicyTab({
  mode,
  setMode,
  defaultWs,
  setDefaultWs,
  allowedDirsText,
  setAllowedDirsText,
  allowlistText,
  setAllowlistText,
  protectSystem,
  setProtectSystem,
}: SettingsPolicyTabProps) {
  return (
    <>
      <div className="space-y-2">
        <div className="section-label">本地写盘与执行权限上限（不可被 API/MCP 绕过）</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {[
            { id: 'read_only', label: 'L0 只读拦截' },
            { id: 'approval_required', label: 'L1 逐次审批' },
            { id: 'auto_allow_workspace', label: 'L2 工作区自动' },
            { id: 'full_access', label: 'L3 完全放行' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setMode(item.id as PermissionTier)}
              className={`rounded-lg border px-2.5 h-9 text-xs font-medium transition-all cursor-pointer ${
                mode === item.id
                  ? 'border-accent/60 bg-accent-soft text-fg shadow-card'
                  : 'border-line-strong bg-elevated/50 text-fg-muted hover:bg-hover hover:text-fg-2'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <label className="block space-y-1.5">
        <span className="text-xs text-fg-2 font-medium">默认工作区根目录</span>
        <input
          type="text"
          value={defaultWs}
          onChange={(e) => setDefaultWs(e.target.value)}
          className="input font-mono text-xs"
        />
      </label>

      <label className="block space-y-1.5">
        <span className="text-xs text-fg-2 font-medium">允许的工作区白名单（每行一个绝对路径）</span>
        <textarea
          rows={3}
          value={allowedDirsText}
          onChange={(e) => setAllowedDirsText(e.target.value)}
          className="textarea font-mono text-xs"
        />
      </label>

      <label className="block space-y-1.5">
        <span className="text-xs text-fg-2 font-medium">免确认验证命令白名单前缀（每行一条）</span>
        <textarea
          rows={3}
          value={allowlistText}
          onChange={(e) => setAllowlistText(e.target.value)}
          className="textarea font-mono text-xs"
        />
      </label>

      <label className="flex items-center gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={protectSystem}
          onChange={(e) => setProtectSystem(e.target.checked)}
          className="rounded accent-[var(--accent)]"
        />
        <span className="text-xs text-fg-2">
          强制保护系统目录与敏感凭据目录（Windows / .ssh / .codex/auth.json）
        </span>
      </label>
    </>
  );
}

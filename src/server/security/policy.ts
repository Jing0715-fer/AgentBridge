import path from 'node:path';
import type { HubConfig, PermissionTier } from '../../shared/schemas.js';
import { isPathInAllowedDirs, isProtectedSystemOrSecretPath } from './path-guard.js';

const TIER_RANK: Record<PermissionTier, number> = {
  read_only: 0,
  approval_required: 1,
  auto_allow_workspace: 2,
  full_access: 3,
};

export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';

const SANDBOX_RANK: Record<CodexSandbox, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
};

export function comparePermissionTiers(a: PermissionTier, b: PermissionTier): number {
  return TIER_RANK[a] - TIER_RANK[b];
}

export function getWorkspaceDirs(config: HubConfig, sessionWorkspaceDir?: string | null): string[] {
  const wp = config.writePolicy;
  return Array.from(
    new Set(
      [
        ...(wp.allowedDirs || []),
        wp.defaultWorkspace,
        sessionWorkspaceDir || '',
      ]
        .map((d) => String(d || '').trim())
        .filter(Boolean)
    )
  );
}

/**
 * Resolves Codex sandbox strictly capped by the server's writePolicy ceiling.
 * Callers (API or MCP) may tighten the sandbox, never escalate above policy.
 */
export function resolveCodexSandboxCeiling(
  config: HubConfig,
  requestedSandbox?: CodexSandbox | null
): { sandbox: CodexSandbox; approvalPolicy: 'never'; maxSandbox: CodexSandbox } {
  const mode = config.writePolicy.mode;
  const maxSandbox: CodexSandbox =
    mode === 'full_access'
      ? 'danger-full-access'
      : mode === 'auto_allow_workspace'
        ? 'workspace-write'
        : 'read-only';

  if (!requestedSandbox || !(requestedSandbox in SANDBOX_RANK)) {
    return { sandbox: maxSandbox, approvalPolicy: 'never', maxSandbox };
  }
  const effective =
    SANDBOX_RANK[requestedSandbox] <= SANDBOX_RANK[maxSandbox] ? requestedSandbox : maxSandbox;
  return { sandbox: effective, approvalPolicy: 'never', maxSandbox };
}

/**
 * Resolves WorkBuddy skipPermissions strictly capped by the server's writePolicy ceiling.
 */
export function resolveWorkBuddyPermissionCeiling(
  config: HubConfig,
  requestedSkip?: boolean
): { skipPermissions: boolean; maxAllowSkip: boolean } {
  const mode = config.writePolicy.mode;
  const maxAllowSkip = mode === 'auto_allow_workspace' || mode === 'full_access';
  if (typeof requestedSkip === 'boolean') {
    return { skipPermissions: requestedSkip && maxAllowSkip, maxAllowSkip };
  }
  return { skipPermissions: maxAllowSkip, maxAllowSkip };
}

/**
 * Resolves effective CWD for a runner/command, refusing escapes outside allowed workspaces
 * unless mode is full_access (and even then refusing protected system/secret dirs).
 */
export function resolveSafeWorkingDir(
  config: HubConfig,
  requestedCwd?: string | null,
  sessionWorkspaceDir?: string | null
): string {
  const fallback =
    (sessionWorkspaceDir && sessionWorkspaceDir.trim()) ||
    config.writePolicy.defaultWorkspace ||
    config.writePolicy.allowedDirs[0] ||
    process.cwd();
  const raw = (requestedCwd && requestedCwd.trim()) || fallback;
  const resolved = path.resolve(raw);

  if (config.writePolicy.protectSystemDirs && isProtectedSystemOrSecretPath(resolved)) {
    throw new Error(`工作目录命中系统/敏感目录保护: ${resolved}`);
  }
  if (config.writePolicy.mode !== 'full_access') {
    const allowed = getWorkspaceDirs(config, sessionWorkspaceDir);
    if (allowed.length > 0 && !isPathInAllowedDirs(resolved, allowed)) {
      throw new Error(`工作目录不在允许的工作区白名单内: ${resolved}`);
    }
  }
  return resolved;
}

const SHELL_CHAIN_PATTERN = /[;&|`$<>]/;

/**
 * Validates verification / watchdog commands against writePolicy.
 * - In read_only mode, only commands starting with a configured allowlist prefix
 *   and free of shell chaining metacharacters are allowed.
 * - In other modes, blocks blatantly destructive OS-level commands.
 */
export function validateVerificationCommand(
  config: HubConfig,
  command: string,
  opts: { allowConfirmedNonAllowlist?: boolean } = {}
): { ok: true } | { ok: false; error: string } {
  const trimmed = String(command || '').trim();
  if (!trimmed) return { ok: false, error: '验证命令不能为空' };
  if (trimmed.length > 500) return { ok: false, error: '验证命令过长（上限 500 字符）' };

  const catastrophic = /\b(rm\s+-rf\s+\/|format\s+[a-z]:|del\s+\/s\s+\/q\s+c:\\|shutdown\s+\/[sr]|rd\s+\/s\s+\/q\s+c:\\)/i;
  if (catastrophic.test(trimmed)) {
    return { ok: false, error: '检测到高危破坏性系统命令，已拦截' };
  }

  const allowlist = config.writePolicy.verifyCommandAllowlist || [];
  const lower = trimmed.toLowerCase();
  const matchesAllowlist =
    !SHELL_CHAIN_PATTERN.test(trimmed) &&
    allowlist.some((prefix) => {
      const p = prefix.trim().toLowerCase();
      return Boolean(p) && (lower === p || lower.startsWith(`${p} `));
    });

  if (config.writePolicy.mode === 'read_only' && !matchesAllowlist) {
    return {
      ok: false,
      error: `当前处于 L0 只读模式，仅允许无链式符的白名单只读检查命令（如 ${allowlist.slice(0, 4).join(', ')}）`,
    };
  }

  if (config.writePolicy.mode === 'approval_required' && !matchesAllowlist && !opts.allowConfirmedNonAllowlist) {
    return {
      ok: false,
      error: '当前处于 L1 审批模式，非白名单验证命令需人工显式确认（confirmed: true）',
    };
  }

  return { ok: true };
}

/**
 * Validates provider binary names (no shell injection metacharacters or argument smuggling).
 */
export function isSafeExecutableName(cmd: string): boolean {
  const trimmed = String(cmd || '').trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (/[;&|`$<>^%!*\r\n"']/.test(trimmed)) return false;
  return true;
}

export function evaluateWriteAccess(
  config: HubConfig,
  canonicalTargetPath: string,
  sessionWorkspaceDir?: string | null
): {
  decision: 'reject_read_only' | 'require_approval' | 'auto_approve_workspace' | 'auto_approve_full';
  hitSystemGuard: boolean;
  inWorkspace: boolean;
} {
  const wp = config.writePolicy;
  const hitSystemGuard = wp.protectSystemDirs && isProtectedSystemOrSecretPath(canonicalTargetPath);
  const workspaceDirs = getWorkspaceDirs(config, sessionWorkspaceDir);
  const inWorkspace = isPathInAllowedDirs(canonicalTargetPath, workspaceDirs);

  if (wp.mode === 'read_only') {
    return { decision: 'reject_read_only', hitSystemGuard, inWorkspace };
  }
  if (hitSystemGuard) {
    return { decision: 'require_approval', hitSystemGuard, inWorkspace };
  }
  if (wp.mode === 'full_access') {
    return { decision: 'auto_approve_full', hitSystemGuard, inWorkspace };
  }
  if (wp.mode === 'auto_allow_workspace' && inWorkspace) {
    return { decision: 'auto_approve_workspace', hitSystemGuard, inWorkspace };
  }
  return { decision: 'require_approval', hitSystemGuard, inWorkspace };
}

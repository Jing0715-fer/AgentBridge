import path from 'node:path';
import type { ApiKeyScope } from '../storage/db-security-audit.js';

export type RbacRole = 'viewer' | 'operator' | 'approver' | 'admin';
export const VALID_RBAC_ROLES: readonly RbacRole[] = ['viewer', 'operator', 'approver', 'admin'] as const;

export interface AuthActor {
  actorId: string;
  displayName: string;
  role: RbacRole;
  allowedRepoDirs: string[];
}

export const LOCAL_OWNER_ACTOR: AuthActor = {
  actorId: 'local-owner',
  displayName: 'Local Owner',
  role: 'admin',
  allowedRepoDirs: [],
};

export function mapScopeToDefaultRole(scope: ApiKeyScope): RbacRole {
  if (scope === 'admin') return 'admin';
  if (scope === 'operator' || scope === 'ci_eval') return 'operator';
  return 'viewer';
}

export function normalizeAllowedRepoDirs(dirs?: string[] | null): string[] {
  if (!Array.isArray(dirs)) return [];
  const out: string[] = [];
  for (const raw of dirs) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out.slice(0, 30);
}

export function canActorApprove(actor: AuthActor | null | undefined): boolean {
  if (!actor) return true;
  return actor.role === 'approver' || actor.role === 'admin';
}

export function isRoleAllowedForRequest(role: RbacRole, method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  if (role === 'admin') return true;
  const isRead = m === 'GET' || m === 'HEAD';

  if (pathname.startsWith('/api/security/api-keys')) return false;
  if (pathname.startsWith('/api/security/') && !isRead) return false;
  if (pathname.startsWith('/api/config') && !isRead) return false;

  if (role === 'viewer') return isRead;

  const isApprovalMutation =
    !isRead &&
    (/^\/api\/writes\/[^/]+\/(approve|reject|apply)$/.test(pathname) ||
      /^\/api\/sessions\/[^/]+\/(plan\/approve|plan\/reject|worktree\/merge)$/.test(pathname) ||
      /^\/api\/workflows\/runs\/[^/]+\/(approve|reject)$/.test(pathname) ||
      /^\/api\/control-plane\/delivery-queue\/batch-merge$/.test(pathname) ||
      /^\/api\/canary\/experiments\/[^/]+\/promote$/.test(pathname));

  if (isApprovalMutation) {
    return role === 'approver';
  }
  return true;
}

/**
 * Workspace-level ACL enforcement: returns { ok: true } when actor has unrestricted
 * workspace access (admin or empty allowlist) or targetPath is inside an allowed repo root.
 */
export function checkWorkspaceAcl(
  actor: AuthActor | null | undefined,
  targetPath: string | null | undefined
): { ok: boolean; error?: string } {
  if (!actor || actor.role === 'admin' || actor.allowedRepoDirs.length === 0) {
    return { ok: true };
  }
  if (!targetPath || !targetPath.trim()) {
    return { ok: true };
  }
  const resolvedTarget = path.resolve(targetPath);
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  for (const allowed of actor.allowedRepoDirs) {
    const resolvedAllowed = path.resolve(allowed);
    const normAllowed = process.platform === 'win32' ? resolvedAllowed.toLowerCase() : resolvedAllowed;
    if (normTarget === normAllowed || normTarget.startsWith(`${normAllowed}${path.sep}`)) {
      return { ok: true };
    }
  }
  return {
    ok: false,
    error: `Workspace ACL 拒绝: 操作者 ${actor.actorId} (${actor.role}) 无权访问工作区 ${resolvedTarget}`,
  };
}

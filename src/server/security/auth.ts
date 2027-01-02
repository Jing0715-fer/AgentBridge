import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { Agent, HubConfig, PublicHubConfig } from '../../shared/schemas.js';
import type { ApiKeyRecord, ApiKeyScope } from '../storage/db-security-audit.js';
import { checkWorkspaceAcl, isRoleAllowedForRequest, LOCAL_OWNER_ACTOR, type AuthActor } from './rbac.js';

export function isScopeAllowedForRequest(scope: ApiKeyScope, method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  if (scope === 'admin') return true;

  const isRead = m === 'GET' || m === 'HEAD';
  // Never expose API key list or security mutations to non-admin keys
  if (pathname.startsWith('/api/security/api-keys')) return false;
  if (pathname.startsWith('/api/security/') && !isRead) return false;

  if (scope === 'read_only') {
    return isRead;
  }

  if (scope === 'ci_eval') {
    if (isRead) return true;
    if (m === 'POST') {
      return (
        /^\/api\/evals\/suites\/[^/]+\/run$/.test(pathname) ||
        pathname === '/api/evals/suites/sync-repo' ||
        pathname === '/api/skills/match' ||
        pathname === '/api/model-pool/resolve' ||
        /^\/api\/arenas\/[^/]+\/auto-judge$/.test(pathname)
      );
    }
    return false;
  }

  // operator: allows sessions/messages/steering/writes/workflows/worktrees/schedules, blocks config & pool admin
  if (pathname.startsWith('/api/config')) return false;
  if (pathname.startsWith('/api/model-pool/endpoints') && !isRead) return false;
  if (pathname === '/api/model-pool/routing' && !isRead) return false;
  if (m === 'DELETE' && /^\/api\/sessions\/[^/]+$/.test(pathname)) return false;
  return true;
}

const SESSION_COOKIE_NAME = 'ab_session';
const CSRF_COOKIE_NAME = 'ab_csrf';
const PAIRING_TTL_MS = 5 * 60 * 1000;

interface PairingCodeRecord {
  code: string;
  expiresAt: number;
  used: boolean;
}

export class AuthService {
  public readonly masterToken: string;
  private _controlPlaneToken: string;
  private readonly sessionSecret: Buffer;
  private readonly validSessions = new Map<string, { csrfToken: string; createdAt: number; remote: boolean }>();
  private readonly pairingCodes = new Map<string, PairingCodeRecord>();
  private readonly tokenFilePath: string;
  private readonly cpTokenFilePath: string;
  private scopedKeyResolver: ((plainToken: string) => ApiKeyRecord | null) | null = null;

  setScopedKeyResolver(fn: (plainToken: string) => ApiKeyRecord | null): void {
    this.scopedKeyResolver = fn;
  }

  resolveActor(c: Context): AuthActor {
    const actor = (c as Context<{ Variables: { authActor?: AuthActor } }>).get('authActor');
    return actor ?? LOCAL_OWNER_ACTOR;
  }

  constructor(dataDir: string, explicitToken?: string) {
    this.tokenFilePath = path.join(dataDir, '.bridge-token');
    this.cpTokenFilePath = path.join(dataDir, '.control-plane-token');
    fs.mkdirSync(dataDir, { recursive: true });
    this.masterToken = this.loadOrCreateMasterToken(explicitToken);
    this._controlPlaneToken = this.loadOrCreateControlPlaneToken();
    this.sessionSecret = crypto.createHash('sha256').update(`ab-session:${this.masterToken}`).digest();
  }

  public get controlPlaneToken(): string {
    return this._controlPlaneToken;
  }

  public rotateControlPlaneToken(): { rotatedAt: string; tokenPrefix: string } {
    const next = `abcp_${crypto.randomBytes(28).toString('hex')}`;
    this._controlPlaneToken = next;
    try {
      fs.writeFileSync(this.cpTokenFilePath, `${next}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {}
    return {
      rotatedAt: new Date().toISOString(),
      tokenPrefix: `${next.slice(0, 11)}...`,
    };
  }

  private loadOrCreateControlPlaneToken(): string {
    try {
      if (fs.existsSync(this.cpTokenFilePath)) {
        const existing = fs.readFileSync(this.cpTokenFilePath, 'utf8').trim();
        if (existing.length >= 24 && existing !== this.masterToken) return existing;
      }
    } catch {}
    const generated = `abcp_${crypto.randomBytes(28).toString('hex')}`;
    try {
      fs.writeFileSync(this.cpTokenFilePath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {}
    return generated;
  }

  private loadOrCreateMasterToken(explicitToken?: string): string {
    if (explicitToken && explicitToken.trim().length >= 16) {
      return explicitToken.trim();
    }
    if (process.env.AGENT_BRIDGE_TOKEN && process.env.AGENT_BRIDGE_TOKEN.trim().length >= 16) {
      return process.env.AGENT_BRIDGE_TOKEN.trim();
    }
    try {
      if (fs.existsSync(this.tokenFilePath)) {
        const existing = fs.readFileSync(this.tokenFilePath, 'utf8').trim();
        if (existing.length >= 24) return existing;
      }
    } catch {}
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(this.tokenFilePath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {}
    return generated;
  }

  isLoopbackRequest(c: Context): boolean {
    const rawHost = (c.req.header('host') || '').toLowerCase();
    const hostname = rawHost.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const hostOk = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';

    // Node @hono/node-server exposes incoming socket remoteAddress on c.env.incoming
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
    const remoteIp = incoming?.socket?.remoteAddress || '';
    if (!remoteIp) return hostOk; // Unit tests calling app.request() directly without socket
    const ipOk =
      remoteIp === '127.0.0.1' ||
      remoteIp === '::1' ||
      remoteIp === '::ffff:127.0.0.1';
    return hostOk && ipOk;
  }

  isAllowedOrigin(c: Context): boolean {
    const origin = c.req.header('origin');
    if (!origin) return true;
    try {
      const parsed = new URL(origin);
      const reqHost = (c.req.header('host') || '').toLowerCase();
      if (parsed.host.toLowerCase() === reqHost) return true;
      const h = parsed.hostname.toLowerCase();
      // Allow local Vite dev server during local development
      if ((h === '127.0.0.1' || h === 'localhost') && this.isLoopbackRequest(c)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  createBrowserSession(remote: boolean): { sessionToken: string; csrfToken: string } {
    const sid = crypto.randomBytes(24).toString('hex');
    const sig = crypto.createHmac('sha256', this.sessionSecret).update(sid).digest('hex').slice(0, 24);
    const sessionToken = `${sid}.${sig}`;
    const csrfToken = crypto.randomBytes(16).toString('hex');
    this.validSessions.set(sessionToken, { csrfToken, createdAt: Date.now(), remote });
    // Cap session map
    if (this.validSessions.size > 200) {
      const oldest = this.validSessions.keys().next().value;
      if (oldest) this.validSessions.delete(oldest);
    }
    return { sessionToken, csrfToken };
  }

  verifySessionCookie(sessionToken: string | undefined): { valid: boolean; csrfToken?: string; remote?: boolean } {
    if (!sessionToken) return { valid: false };
    const rec = this.validSessions.get(sessionToken);
    if (!rec) return { valid: false };
    return { valid: true, csrfToken: rec.csrfToken, remote: rec.remote };
  }

  verifyBearerToken(authHeader: string | undefined): boolean {
    if (!authHeader) return false;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match?.[1]) return false;
    const candidate = match[1].trim();
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.masterToken);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  verifyControlPlaneToken(authHeader: string | undefined): boolean {
    if (!authHeader) return false;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match?.[1]) return false;
    const candidate = match[1].trim();
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.controlPlaneToken);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  generatePairingCode(): { code: string; expiresAt: string; ttlSec: number } {
    // Prune expired
    const now = Date.now();
    for (const [k, v] of this.pairingCodes.entries()) {
      if (v.expiresAt <= now || v.used) this.pairingCodes.delete(k);
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = now + PAIRING_TTL_MS;
    this.pairingCodes.set(code, { code, expiresAt, used: false });
    return { code, expiresAt: new Date(expiresAt).toISOString(), ttlSec: Math.round(PAIRING_TTL_MS / 1000) };
  }

  redeemPairingCode(code: string): boolean {
    const clean = String(code || '').trim();
    const rec = this.pairingCodes.get(clean);
    if (!rec || rec.used || rec.expiresAt <= Date.now()) {
      return false;
    }
    rec.used = true;
    this.pairingCodes.delete(clean);
    return true;
  }

  attachSessionCookies(c: Context, sessionToken: string, csrfToken: string): void {
    const secure = c.req.header('x-forwarded-proto') === 'https';
    setCookie(c, SESSION_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      sameSite: 'Strict',
      secure,
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });
    setCookie(c, CSRF_COOKIE_NAME, csrfToken, {
      httpOnly: false,
      sameSite: 'Strict',
      secure,
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });
  }

  securityHeadersMiddleware(): MiddlewareHandler {
    return async (c, next) => {
      // Reject hostile cross-origin requests immediately
      if (!this.isAllowedOrigin(c)) {
        return c.json({ error: 'Cross-origin request blocked by AgentBridge security policy' }, 403);
      }

      const origin = c.req.header('origin');
      if (origin && this.isAllowedOrigin(c)) {
        c.header('Access-Control-Allow-Origin', origin);
        c.header('Access-Control-Allow-Credentials', 'true');
        c.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token');
        c.header('Vary', 'Origin');
      }

      if (c.req.method === 'OPTIONS') {
        return c.body(null, 204);
      }

      await next();

      c.header('X-Content-Type-Options', 'nosniff');
      c.header('X-Frame-Options', 'DENY');
      c.header('Referrer-Policy', 'no-referrer');
      // Only attach strict CSP to HTML responses so JSON/SSE stay lean
      const ct = c.res.headers.get('content-type') || '';
      if (ct.includes('text/html')) {
        c.header(
          'Content-Security-Policy',
          [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            "connect-src 'self'",
            "frame-src 'self' blob: data:",
            "object-src 'none'",
            "base-uri 'self'",
            "frame-ancestors 'none'",
          ].join('; ')
        );
      }
    };
  }

  apiAuthMiddleware(): MiddlewareHandler {
    return async (c, next) => {
      const pathname = new URL(c.req.url).pathname;

      // Public auth & health endpoints
      if (
        pathname === '/healthz' ||
        pathname === '/readyz' ||
        pathname === '/api/auth/bootstrap' ||
        pathname === '/api/auth/pair' ||
        pathname === '/api/auth/status'
      ) {
        return next();
      }

      // 1. Bearer token (MCP clients, CLI scripts, remote API clients)
      if (this.verifyBearerToken(c.req.header('authorization'))) {
        (c as Context<{ Variables: { authActor?: AuthActor } }>).set('authActor', LOCAL_OWNER_ACTOR);
        return next();
      }

      // 1b. Scoped Control Plane ingest token (strictly limited to POST /api/control-plane/events)
      if (
        c.req.method === 'POST' &&
        pathname === '/api/control-plane/events' &&
        this.verifyControlPlaneToken(c.req.header('authorization'))
      ) {
        return next();
      }

      // 1c. M19 + M35 Scoped API Keys (abk_...) with RBAC role & Workspace ACL
      const authHeader = c.req.header('authorization');
      if (authHeader && this.scopedKeyResolver) {
        const match = authHeader.match(/^Bearer\s+(abk_[A-Za-z0-9_]+)$/i);
        if (match?.[1]) {
          const keyRec = this.scopedKeyResolver(match[1].trim());
          if (!keyRec) {
            return c.json({ error: 'API Key 无效、已过期或已吊销' }, 401);
          }
          if (!isScopeAllowedForRequest(keyRec.scope, c.req.method, pathname)) {
            return c.json(
              {
                error: `权限不足：当前 API Key 作用域 (${keyRec.scope}) 不允许执行 ${c.req.method} ${pathname}`,
                scope: keyRec.scope,
              },
              403
            );
          }
          if (!isRoleAllowedForRequest(keyRec.role, c.req.method, pathname)) {
            return c.json(
              {
                error: `RBAC 拒绝：角色 ${keyRec.role} 不允许执行 ${c.req.method} ${pathname}`,
                role: keyRec.role,
              },
              403
            );
          }
          const actor: AuthActor = {
            actorId: `key:${keyRec.id}`,
            displayName: keyRec.name,
            role: keyRec.role,
            allowedRepoDirs: keyRec.allowedRepoDirs,
          };
          if (actor.allowedRepoDirs.length > 0) {
            const qRepo = c.req.query('repoDir') || c.req.query('workspaceDir');
            if (qRepo) {
              const acl = checkWorkspaceAcl(actor, qRepo);
              if (!acl.ok) return c.json({ error: acl.error }, 403);
            }
            if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
              const bodyClone = await c.req.raw.clone().json().catch(() => null) as Record<string, unknown> | null;
              const bRepo = typeof bodyClone?.workspaceDir === 'string' ? bodyClone.workspaceDir : typeof bodyClone?.repoDir === 'string' ? bodyClone.repoDir : null;
              if (bRepo) {
                const acl = checkWorkspaceAcl(actor, bRepo);
                if (!acl.ok) return c.json({ error: acl.error }, 403);
              }
            }
          }
          (c as Context<{ Variables: { authActor?: AuthActor } }>).set('authActor', actor);
          return next();
        }
      }

      // 2. Valid session cookie (browser)
      const sessionCookie = getCookie(c, SESSION_COOKIE_NAME);
      const verified = this.verifySessionCookie(sessionCookie);
      if (verified.valid) {
        // For state-changing methods, enforce CSRF token header when called from browser cookie
        if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
          const csrfHeader = c.req.header('x-csrf-token');
          if (!csrfHeader || csrfHeader !== verified.csrfToken) {
            // Allow loopback same-origin fetch if Sec-Fetch-Site is strictly same-origin and origin matches
            const sfs = c.req.header('sec-fetch-site');
            if (!(this.isLoopbackRequest(c) && sfs === 'same-origin')) {
              return c.json({ error: 'Invalid or missing CSRF token' }, 403);
            }
          }
        }
        return next();
      }

      // 3. Local zero-friction auto-bootstrap ONLY for non-browser-cross-site loopback requests
      // Browser pages normally call /api/auth/bootstrap first; this allows curl/tests/SSE on localhost
      // ONLY when Origin is absent or same-origin and Sec-Fetch-Site is NOT cross-site.
      const secFetchSite = c.req.header('sec-fetch-site');
      const origin = c.req.header('origin');
      if (
        this.isLoopbackRequest(c) &&
        secFetchSite !== 'cross-site' &&
        (!origin || this.isAllowedOrigin(c))
      ) {
        // Allow seamless localhost API usage when no browser cross-site header is present
        const created = this.createBrowserSession(false);
        this.attachSessionCookies(c, created.sessionToken, created.csrfToken);
        return next();
      }

      // 3b. M23: Single-use HMAC ChatOps callback endpoint — let route validate one-time actionToken strictly
      if (c.req.method === 'POST' && pathname === '/api/control-plane/chatops/action') {
        (c as Context<{ Variables: { chatopsTokenOnly?: boolean } }>).set('chatopsTokenOnly', true);
        return next();
      }

      return c.json({ error: 'Unauthorized: please pair or provide Bearer token' }, 401);
    };
  }
}

export function sanitizeConfig(config: HubConfig): PublicHubConfig {
  const { notifyWebhookUrl, ...rest } = config;
  return {
    ...rest,
    hasNotifyWebhook: Boolean(notifyWebhookUrl && notifyWebhookUrl.trim()),
  };
}

export function sanitizeAgent(agent: Agent & { authToken?: string }): Agent {
  const copy = { ...agent };
  const hasToken = Boolean(copy.hasAuthToken || (copy.authToken && copy.authToken.trim()));
  delete copy.authToken;
  return { ...copy, hasAuthToken: hasToken };
}

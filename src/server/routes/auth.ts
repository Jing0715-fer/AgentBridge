import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppContext } from '../app-context.js';

const PairBodySchema = z.object({
  code: z.string().optional(),
  token: z.string().optional(),
});

export function createAuthRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  app.get('/api/auth/status', (c) => {
    const loopback = ctx.auth.isLoopbackRequest(c);
    const cookieVal = getCookie(c, 'ab_session');
    const verified = ctx.auth.verifySessionCookie(cookieVal);
    const bearerOk = ctx.auth.verifyBearerToken(c.req.header('authorization'));
    return c.json({
      authenticated: verified.valid || bearerOk,
      loopback,
      csrfToken: verified.csrfToken || null,
    });
  });

  app.post('/api/auth/bootstrap', (c) => {
    const secFetchSite = c.req.header('sec-fetch-site');
    if (!ctx.auth.isLoopbackRequest(c) || secFetchSite === 'cross-site') {
      return c.json({ error: '仅允许本机同源浏览器自动免输引导，远程访问请使用配对码或 Bearer Token' }, 403);
    }
    const existing = ctx.auth.verifySessionCookie(getCookie(c, 'ab_session'));
    if (existing.valid && existing.csrfToken) {
      return c.json({ ok: true, csrfToken: existing.csrfToken, loopback: true });
    }
    const created = ctx.auth.createBrowserSession(false);
    ctx.auth.attachSessionCookies(c, created.sessionToken, created.csrfToken);
    return c.json({ ok: true, csrfToken: created.csrfToken, loopback: true });
  });

  app.post('/api/auth/pairing-code', (c) => {
    const generated = ctx.auth.generatePairingCode();
    return c.json({
      ...generated,
      mobileUrl: `${ctx.getPublicBaseUrl()}/mobile`,
    });
  });

  app.post('/api/auth/pair', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = PairBodySchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: '无效的配对请求体' }, 400);

    const { code, token } = parsed.data;
    const validCode = code ? ctx.auth.redeemPairingCode(code) : false;
    const validToken = token ? ctx.auth.verifyBearerToken(`Bearer ${token}`) : false;

    if (!validCode && !validToken) {
      return c.json({ error: '配对码无效或已过期，请从桌面端重新生成' }, 401);
    }

    const created = ctx.auth.createBrowserSession(true);
    ctx.auth.attachSessionCookies(c, created.sessionToken, created.csrfToken);
    return c.json({ ok: true, csrfToken: created.csrfToken, remote: true });
  });

  return app;
}

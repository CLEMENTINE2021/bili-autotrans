import { HttpError } from '../http.js';

const LOCAL_ONLY_BROWSER_IMPORT = '仅限本机访问导入本地浏览器 Cookie，远程访问请使用扫码或手动粘贴登录';

export function authRoutes({ sessions, listBrowserSourcesFn, readBrowserCookiesFn, verifyBrowserCookie }) {
  /**
   * Asks Bilibili which account each candidate cookie belongs to.
   * Returns { status: 'ok', user } for the first valid one, 'expired' when all are rejected, 'error' when unverifiable.
   */
  async function describeBrowserSource(source) {
    if (!source.hasBiliLogin) return { status: 'none', user: null };
    let candidates;
    try {
      candidates = await readBrowserCookiesFn(source);
    } catch {
      return { status: 'error', user: null };
    }
    let sawError = false;
    for (const cookie of candidates) {
      try {
        const nav = await verifyBrowserCookie(cookie);
        if (nav?.isLogin) return { status: 'ok', user: nav.user || null };
      } catch {
        sawError = true;
      }
    }
    return { status: sawError ? 'error' : 'expired', user: null };
  }

  const clearSubtitles = (ctx) => sessions.clearSubtitlesCaches(ctx.authSid);
  // QR codes and cookie checks each call Bilibili; a remote caller looping on them could get the server's
  // IP rate-limited by Bilibili for everyone.
  const loginLimit = { bucket: 'login', max: 30, windowMs: 60_000 };

  return [
    {
      method: 'GET',
      path: '/api/auth/status',
      auth: true,
      async handler(ctx) {
        if (ctx.query.get('verify') === '1' && ctx.auth.getActiveCookie()) {
          await ctx.auth.verifySession({ force: false }).catch(() => {});
        }
        ctx.json(200, { ok: true, auth: ctx.auth.getPublicStatus() });
      },
    },
    {
      method: 'POST',
      path: '/api/auth/qrcode',
      auth: true,
      limit: loginLimit,
      async handler(ctx) {
        const qr = await ctx.auth.generateQrLogin();
        ctx.json(200, { ok: true, ...qr });
      },
    },
    {
      method: 'GET',
      path: '/api/auth/qrcode/poll',
      auth: true,
      async handler(ctx) {
        const key = ctx.query.get('key') || ctx.query.get('qrcode_key') || '';
        const result = await ctx.auth.completeQrLogin(key);
        if (result.status === 'confirmed') clearSubtitles(ctx);
        ctx.json(200, { ok: true, ...result });
      },
    },
    {
      method: 'POST',
      path: '/api/auth/cookie',
      auth: true,
      sameOrigin: true,
      limit: loginLimit,
      async handler(ctx) {
        const body = await ctx.body();
        const status = await ctx.auth.setManualCookie(body.cookie || '', {
          overrideEnabled: body.overrideEnabled !== false,
          verify: body.verify !== false,
        });
        clearSubtitles(ctx);
        ctx.json(200, { ok: true, auth: status });
      },
    },
    {
      method: 'GET',
      path: '/api/auth/browser-sources',
      auth: true,
      async handler(ctx) {
        if (!ctx.client.isLocal) {
          ctx.json(200, { ok: true, sources: [], localOnly: true });
          return;
        }
        const sources = await listBrowserSourcesFn();
        const described = await Promise.all(sources.map(describeBrowserSource));
        ctx.json(200, {
          ok: true,
          sources: sources.map(({ id, label, browser, browserLabel, hasBiliLogin }, i) => ({
            id,
            label,
            browser,
            browserLabel: browserLabel || label,
            hasBiliLogin,
            loginStatus: described[i].status,
            uname: described[i].user?.uname || '',
          })),
        });
      },
    },
    {
      method: 'POST',
      path: '/api/auth/browser-import',
      auth: true,
      localOnly: true,
      localOnlyMessage: LOCAL_ONLY_BROWSER_IMPORT,
      sameOrigin: true,
      async handler(ctx) {
        const body = await ctx.body();
        const sources = await listBrowserSourcesFn();
        const source = sources.find((s) => s.id === String(body.id || ''));
        if (!source) throw new HttpError(404, '找不到该浏览器配置，请重新检测');
        const candidates = await readBrowserCookiesFn(source);
        let status = null;
        let lastError = null;
        for (const cookie of candidates) {
          try {
            status = await ctx.auth.setManualCookie(cookie, { overrideEnabled: false, verify: true, loginType: 'browser' });
            break;
          } catch (err) {
            lastError = err;
          }
        }
        if (!status) {
          throw new HttpError(
            400,
            `${source.label} 里的 B 站登录已失效（${lastError?.message || '校验失败'}），请在浏览器重新登录或改用扫码`
          );
        }
        clearSubtitles(ctx);
        ctx.json(200, { ok: true, auth: status, sourceLabel: source.label });
      },
    },
    {
      method: 'POST',
      path: '/api/auth/settings',
      auth: true,
      async handler(ctx) {
        const body = await ctx.body();
        const status = await ctx.auth.updateSettings({
          highRes: body.highRes,
          aiSubtitle: body.aiSubtitle,
          overrideEnabled: body.overrideEnabled,
        });
        clearSubtitles(ctx);
        ctx.json(200, { ok: true, auth: status });
      },
    },
    {
      method: 'POST',
      path: '/api/auth/verify',
      auth: true,
      limit: loginLimit,
      async handler(ctx) {
        const result = await ctx.auth.verifySession({ force: true });
        if (result.expired) clearSubtitles(ctx);
        ctx.json(200, { ok: true, ...result });
      },
    },
    {
      method: 'POST',
      path: '/api/auth/logout',
      auth: true,
      async handler(ctx) {
        const status = await ctx.auth.logout();
        clearSubtitles(ctx);
        ctx.json(200, { ok: true, auth: status });
      },
    },
  ];
}

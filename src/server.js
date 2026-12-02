import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAsrService, DEFAULT_ASR_TRANSCRIPT_CACHE_DIR, defaultAsrService } from './bilibili/asr.js';
import {
  createAuthManager,
  createAuthSessionStore,
  DEFAULT_AUTH_SESSIONS_DIR,
  fetchBiliNavProfile,
  isValidAuthSessionId,
} from './bilibili/auth.js';
import { listBrowserCookieSources, readBilibiliCookieCandidates } from './bilibili/browserCookies.js';
import { extractBilibiliVideo } from './bilibili/extractor.js';
import { createGpuComponent } from './bilibili/gpu.js';
import { createModelManager } from './bilibili/models.js';
import { createOcrComponent } from './bilibili/ocr.js';
import { searchVideos } from './bilibili/search.js';
import { fetchVideoSubtitles } from './bilibili/subtitles.js';
import { createTranslator, DEFAULT_TRANSLATION_CACHE_DB, defaultTranslator } from './bilibili/translator.js';
import {
  createConcurrencyLimiter,
  createRateLimiter,
  describeClient,
  isAllowedHostHeader,
  isSecureRequest,
  resolveRequestOrigin,
} from './web/clientGuard.js';
import { describeError, HttpError, readJsonBody, sendJson, sendText } from './web/http.js';
import { createRouter } from './web/router.js';
import { asrRoutes } from './web/routes/asr.js';
import { authRoutes } from './web/routes/auth.js';
import { browseRoutes } from './web/routes/browse.js';
import { systemRoutes } from './web/routes/system.js';
import { translateRoutes } from './web/routes/translate.js';
import { videoRoutes } from './web/routes/video.js';
import { MAX_SESSIONS, SESSION_TTL_MS, SessionStore } from './web/sessionStore.js';
import { serveStaticFile } from './web/static.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DASHJS_FILE = path.join(ROOT_DIR, 'node_modules/dashjs/dist/modern/umd/dash.all.min.js');

const DEFAULT_HOST = process.env.HOST || '127.0.0.1';
const DEFAULT_PORT = Number.parseInt(process.env.PORT || '3100', 10);

const AUTH_SESSION_COOKIE = 'biliweb_sid';
const AUTH_COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60;

function parseCookieValue(cookieHeader, name) {
  if (!cookieHeader) return '';
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return '';
}

/** Only the page itself and API calls get a session cookie; static assets never set one. */
function shouldManageSessionCookie(pathname) {
  return pathname === '/' || pathname === '/index.html' || pathname.startsWith('/api/');
}

export function createAppServer({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  translator = defaultTranslator,
  asrService = defaultAsrService,
  gpuComponent = null,
  ocrComponent = null,
  extractVideoFn = extractBilibiliVideo,
  fetchSubtitlesFn = fetchVideoSubtitles,
  searchVideosFn = searchVideos,
  authManager = null,
  authPersistPath = null,
  authSessionsDir = null,
  authFetcher = fetch,
  listBrowserSourcesFn = listBrowserCookieSources,
  readBrowserCookiesFn = readBilibiliCookieCandidates,
  verifyCookieFn = null,
  rateLimiter = createRateLimiter(),
  concurrencyLimiter = createConcurrencyLimiter(),
} = {}) {
  const singleAuth =
    authManager || (authPersistPath && !authSessionsDir ? createAuthManager({ persistPath: authPersistPath, fetcher: authFetcher }) : null);
  const authStore = singleAuth ? null : createAuthSessionStore({ sessionsDir: authSessionsDir, fetcher: authFetcher });
  const singleAuthReady = singleAuth && typeof singleAuth.load === 'function' ? singleAuth.load() : Promise.resolve();
  const models = createModelManager({ asrService, translator, gpuComponent, ocrComponent });
  const verifyBrowserCookie = verifyCookieFn || ((cookie) => fetchBiliNavProfile(cookie, { fetcher: authFetcher }));
  const sessions = new SessionStore(SESSION_TTL_MS, MAX_SESSIONS, (data) => {
    asrService.cancelJob?.(data);
  });

  function resolveSessionCookieId(req, res, pathname) {
    if (singleAuth) return 'single';
    let sid = parseCookieValue(req.headers.cookie, AUTH_SESSION_COOKIE);
    if (!isValidAuthSessionId(sid)) {
      if (!shouldManageSessionCookie(pathname)) return '';
      sid = crypto.randomBytes(16).toString('hex');
      const securePart = isSecureRequest(req) ? '; Secure' : '';
      res.setHeader(
        'Set-Cookie',
        `${AUTH_SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_COOKIE_MAX_AGE_SEC}${securePart}`
      );
    }
    return sid;
  }

  async function resolveAuthContext(req, res, pathname) {
    const sid = resolveSessionCookieId(req, res, pathname);
    if (singleAuth) {
      await singleAuthReady;
      return { sid, auth: singleAuth };
    }
    return { sid, auth: await authStore.getManager(sid) };
  }

  const router = createRouter();
  router.addAll(systemRoutes({ translator, asrService, models }));
  router.addAll(authRoutes({ sessions, listBrowserSourcesFn, readBrowserCookiesFn, verifyBrowserCookie }));
  router.addAll(browseRoutes({ searchVideosFn }));
  router.addAll(videoRoutes({ sessions, extractVideoFn, fetchSubtitlesFn }));
  router.addAll(asrRoutes({ asrService }));
  router.addAll(translateRoutes({ translator, ocrComponent }));

  function createContext(req, res) {
    const origin = resolveRequestOrigin(req, host, port);
    const url = new URL(req.url || '/', origin);
    const ctx = {
      req,
      res,
      origin,
      url,
      method: req.method,
      pathname: url.pathname,
      query: url.searchParams,
      client: describeClient(req),
      limiter: rateLimiter,
      concurrency: concurrencyLimiter,
      auth: null,
      authSid: '',
      async resolveAuth() {
        const resolved = await resolveAuthContext(req, res, ctx.pathname);
        ctx.auth = resolved.auth;
        ctx.authSid = resolved.sid;
      },
      body: (maxBytes) => readJsonBody(req, maxBytes),
      json: (status, payload) => sendJson(res, status, payload),
      text: (status, text, contentType) => sendText(res, status, text, contentType),
      /** Looks up an extracted video; a missing or expired one is a 404. */
      session(id, { format = 'json' } = {}) {
        const session = sessions.get(String(id || ''));
        if (!session) throw new HttpError(404, 'Session expired or not found', { format });
        return session;
      },
    };
    return ctx;
  }

  async function serveStatic(ctx) {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      sendText(ctx.res, 405, 'Method not allowed');
      return;
    }
    if (ctx.pathname === '/vendor/dash.all.min.js') {
      await serveStaticFile(ctx.req, ctx.res, DASHJS_FILE, { maxAgeSeconds: 86400 });
      return;
    }
    if (ctx.pathname === '/' || ctx.pathname === '/index.html') {
      // The page load is where a new visitor receives the session cookie.
      await ctx.resolveAuth();
    }
    const relPath = ctx.pathname === '/' ? 'index.html' : ctx.pathname.replace(/^\/+/, '');
    const resolved = path.resolve(PUBLIC_DIR, relPath);
    if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
      sendText(ctx.res, 403, 'Forbidden');
      return;
    }
    await serveStaticFile(ctx.req, ctx.res, resolved);
  }

  function sendError(ctx, err) {
    const { status, body, format, internal } = describeError(err);
    if (internal) {
      console.error(`[${ctx.method} ${ctx.pathname}]`, err?.stack || err);
    }
    if (ctx.res.headersSent) {
      ctx.res.destroy();
      return;
    }
    if (format === 'text') sendText(ctx.res, status, body.error);
    else sendJson(ctx.res, status, body);
  }

  return http.createServer(async (req, res) => {
    if (!isAllowedHostHeader(req, host)) {
      sendJson(res, 421, { ok: false, error: 'Misdirected request' });
      return;
    }
    let ctx;
    try {
      ctx = createContext(req, res);
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }
    try {
      const handled = await router.dispatch(ctx);
      if (!handled) {
        if (ctx.pathname.startsWith('/api/')) {
          // Unknown API paths still hand out a session cookie, like every other API call.
          await ctx.resolveAuth();
          const known = ['GET', 'POST', 'HEAD'].some((m) => router.find(m, ctx.pathname));
          if (known) sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          else sendJson(res, 404, { ok: false, error: 'Not found' });
          return;
        }
        await serveStatic(ctx);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || res.writableEnded) return;
      sendError(ctx, err);
    }
  });
}

/**
 * Starts the production server with persistent caches and signal handling.
 * Used by `npm start` and by the packaged launcher.
 */
export function startServer({ host = DEFAULT_HOST, port = DEFAULT_PORT, onListening, onError } = {}) {
  const persistentTranslator = createTranslator({
    cachePersistPath: DEFAULT_TRANSLATION_CACHE_DB,
  });
  const persistentAsrService = createAsrService({
    transcriptCacheDir: DEFAULT_ASR_TRANSCRIPT_CACHE_DIR,
  });
  const gpuComponent = createGpuComponent({ reloadRuntime: () => persistentTranslator.reloadModel() });
  const ocrComponent = createOcrComponent();
  const server = createAppServer({
    host,
    port,
    translator: persistentTranslator,
    asrService: persistentAsrService,
    gpuComponent,
    ocrComponent,
    authSessionsDir: DEFAULT_AUTH_SESSIONS_DIR,
  });
  const shutdown = () => {
    persistentAsrService.shutdown?.().catch(() => {});
    persistentTranslator.shutdown?.().catch(() => {});
    ocrComponent.shutdown?.().catch(() => {});
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  server.once('error', (err) => {
    if (onError) onError(err);
    else throw err;
  });
  server.listen(port, host, () => {
    if (onListening) onListening({ host, port });
    else console.log(`Bili AutoTrans running at http://${host}:${port}`);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer();
}

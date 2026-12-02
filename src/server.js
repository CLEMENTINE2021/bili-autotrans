import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import {
  createAsrService,
  DEFAULT_ASR_TRANSCRIPT_CACHE_DIR,
  defaultAsrService,
} from './bilibili/asr.js';
import {
  createAuthManager,
  createAuthSessionStore,
  DEFAULT_AUTH_SESSIONS_DIR,
  fetchBiliNavProfile,
  isValidAuthSessionId,
} from './bilibili/auth.js';
import { listBrowserCookieSources, readBilibiliCookieCandidates } from './bilibili/browserCookies.js';
import { createGpuComponent } from './bilibili/gpu.js';
import { createModelManager, isModelNotInstalledError } from './bilibili/models.js';
import { createOcrComponent, fetchCoverBytes } from './bilibili/ocr.js';
import {
  getDefaultCookies,
  getUserAgentHeaders,
  getVisitorSessionSummary,
  normalizeCookieInput,
  resetVisitorSession,
  RiskControlError,
  WWW_REFERER,
} from './bilibili/cookies.js';
import { fetchCommentReplies, fetchComments } from './bilibili/comments.js';
import { fetchVideoDanmaku } from './bilibili/danmaku.js';
import { extractBilibiliVideo, extractLocalizedMetadata } from './bilibili/extractor.js';
import { fetchFeed } from './bilibili/feed.js';
import { buildDashMpdXml } from './bilibili/mpd.js';
import { searchVideos } from './bilibili/search.js';
import { fetchVideoSubtitles } from './bilibili/subtitles.js';
import {
  createTranslator,
  DEFAULT_TARGET_LANG,
  DEFAULT_TRANSLATION_CACHE_DB,
  defaultTranslator,
  resolveTargetLanguage,
  TARGET_LANGUAGES,
} from './bilibili/translator.js';
import { resetWbiKeyCache } from './bilibili/wbi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DASHJS_FILE = path.join(ROOT_DIR, 'node_modules/dashjs/dist/modern/umd/dash.all.min.js');

const DEFAULT_HOST = process.env.HOST || '127.0.0.1';
const DEFAULT_PORT = Number.parseInt(process.env.PORT || '3100', 10);
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_SESSIONS = 50;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

class SessionStore {
  constructor(ttlMs = SESSION_TTL_MS, maxEntries = MAX_SESSIONS, onEvict = null) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.onEvict = onEvict;
    this.map = new Map();
  }

  deleteEntry(id, entry) {
    this.map.delete(id);
    if (entry?.data && typeof this.onEvict === 'function') {
      this.onEvict(entry.data);
    }
  }

  create(data) {
    this.prune();
    if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey) this.deleteEntry(oldestKey, this.map.get(oldestKey));
    }
    const id = crypto.randomBytes(12).toString('hex');
    this.map.set(id, { data, createdAt: Date.now() });
    return id;
  }

  get(id) {
    const entry = this.map.get(id);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > this.ttlMs) {
      this.deleteEntry(id, entry);
      return null;
    }
    return entry.data;
  }

  prune() {
    const now = Date.now();
    for (const [id, entry] of this.map.entries()) {
      if (now - entry.createdAt > this.ttlMs) {
        this.deleteEntry(id, entry);
      }
    }
  }

  clearSubtitlesCaches(authSid = '') {
    for (const entry of this.map.values()) {
      if (authSid && entry?.data?.authSid && entry.data.authSid !== authSid) {
        continue;
      }
      if (entry?.data?.subtitlesCache instanceof Map) {
        entry.data.subtitlesCache.clear();
      }
    }
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function sanitizeVideoForClient(data, sessionId) {
  const mapStream = (s) => ({
    index: s.index,
    id: s.id,
    resolution: s.resolution,
    codec: s.codec,
    codecFamily: s.codecFamily,
    mimeType: s.mimeType,
    width: s.width,
    height: s.height,
    fps: s.fps,
    bandwidth: s.bandwidth,
    isMcdn: s.isMcdn,
    cdnHost: s.cdnHost,
    hasSegmentBase: Boolean(s.initRange && s.indexRange),
  });
  const mapAudio = (s) => ({
    index: s.index,
    id: s.id,
    quality: s.quality,
    codec: s.codec,
    mimeType: s.mimeType,
    bandwidth: s.bandwidth,
    averageBitrate: s.averageBitrate,
    isMcdn: s.isMcdn,
    cdnHost: s.cdnHost,
    hasSegmentBase: Boolean(s.initRange && s.indexRange),
  });
  const mapDurl = (s) => ({
    index: s.index,
    id: s.id,
    resolution: s.resolution,
    lengthMs: s.lengthMs,
    size: s.size,
    isMcdn: s.isMcdn,
  });

  return {
    sessionId,
    bvid: data.bvid,
    aid: data.aid,
    cid: data.cid,
    pageNumber: data.pageNumber,
    timestamp: data.timestamp,
    title: data.title,
    hasOfficialTitleTranslation: Boolean(data.hasOfficialTitleTranslation),
    officialLang: data.officialLang || null,
    partTitle: data.partTitle,
    description: data.description,
    thumbnailUrl: data.thumbnailUrl,
    duration: data.duration,
    pubdate: data.pubdate,
    uploader: data.uploader,
    stats: data.stats,
    pages: data.pages,
    relatedVideos: data.relatedVideos || [],
    deliveryMode: data.deliveryMode,
    videoStreams: data.videoStreams.map(mapStream),
    audioStreams: data.audioStreams.map(mapAudio),
    durlStreams: data.durlStreams.map(mapDurl),
    hasCustomCookie: Boolean(data.customCookie),
    mechanism: data.mechanism,
  };
}

/**
 * Guards endpoints that read local secrets: the request must carry a JSON body (forcing a CORS preflight
 * for cross-site callers) and, when the browser sends an Origin, it must match the Host we are served on.
 */
function isSameOriginJsonRequest(req) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === String(req.headers.host || '');
  } catch {
    return false;
  }
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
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

function isLoopbackRemote(req) {
  const raw = String(req.socket?.remoteAddress || '').toLowerCase();
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
}

function isSecureRequest(req) {
  return Boolean(req.socket?.encrypted) || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

/**
 * Blocks DNS-rebinding: when the server listens on loopback only, a request must also be addressed to a
 * loopback name. Otherwise a web page whose domain was re-pointed at 127.0.0.1 would count as "same origin"
 * and could import browser logins or act with the saved Bilibili account.
 */
function isAllowedHostHeader(req, bindHost) {
  if (!LOOPBACK_NAMES.has(String(bindHost || '').toLowerCase())) return true;
  const raw = String(req.headers.host || '').toLowerCase();
  if (!raw) return true;
  const name = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.replace(/:\d+$/, '');
  return LOOPBACK_NAMES.has(name);
}

function resolveRequestOrigin(req, fallbackHost, fallbackPort) {
  const rawHost = req.headers.host;
  if (rawHost && /^[a-zA-Z0-9._:-]+$/.test(rawHost)) {
    return `http://${rawHost}`;
  }
  return `http://${fallbackHost}:${fallbackPort}`;
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function handleStreamProxy(req, res, session, kind, idx) {
  let streamObj;
  if (kind === 'v') {
    streamObj = session.videoStreams[idx];
  } else if (kind === 'a') {
    streamObj = session.audioStreams[idx];
  } else if (kind === 'd') {
    streamObj = session.durlStreams[idx];
  }
  if (!streamObj || !Array.isArray(streamObj.candidateUrls) || streamObj.candidateUrls.length === 0) {
    sendText(res, 404, 'Stream not found');
    return;
  }

  const clientAbort = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) {
      clientAbort.abort();
    }
  });

  const baseHeaders = getUserAgentHeaders(WWW_REFERER);
  if (req.headers.range) {
    baseHeaders.Range = req.headers.range;
  }
  if (req.headers['if-range']) {
    baseHeaders['If-Range'] = req.headers['if-range'];
  }

  let upstreamRes = null;
  let lastStatus = 502;
  let lastError = null;

  for (const targetUrl of streamObj.candidateUrls) {
    const headerTimeoutAbort = new AbortController();
    let headersReceived = false;
    const timer = setTimeout(() => {
      if (!headersReceived) {
        headerTimeoutAbort.abort(new Error('Upstream CDN timeout'));
      }
    }, 15_000);
    const signal = AbortSignal.any([clientAbort.signal, headerTimeoutAbort.signal]);
    try {
      const candidateRes = await fetch(targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: baseHeaders,
        signal,
      });
      headersReceived = true;
      clearTimeout(timer);
      if (candidateRes.status === 200 || candidateRes.status === 206) {
        upstreamRes = candidateRes;
        break;
      }
      lastStatus = candidateRes.status;
      await candidateRes.body?.cancel().catch(() => {});
    } catch (err) {
      clearTimeout(timer);
      if (clientAbort.signal.aborted) {
        return;
      }
      lastError = err;
    }
  }

  if (!upstreamRes) {
    sendText(
      res,
      lastStatus >= 400 ? lastStatus : 502,
      `Upstream CDN failed (${lastError ? lastError.message : `HTTP ${lastStatus}`})`
    );
    return;
  }

  const outHeaders = {
    'Accept-Ranges': upstreamRes.headers.get('accept-ranges') || 'bytes',
    'Content-Type':
      upstreamRes.headers.get('content-type') ||
      (kind === 'a' ? 'audio/mp4' : 'video/mp4'),
    'Cache-Control': 'private, max-age=300',
  };
  const contentLength = upstreamRes.headers.get('content-length');
  if (contentLength) outHeaders['Content-Length'] = contentLength;
  const contentRange = upstreamRes.headers.get('content-range');
  if (contentRange) outHeaders['Content-Range'] = contentRange;

  res.writeHead(upstreamRes.status, outHeaders);

  if (req.method === 'HEAD' || !upstreamRes.body) {
    await upstreamRes.body?.cancel().catch(() => {});
    res.end();
    return;
  }

  try {
    await pipeline(Readable.fromWeb(upstreamRes.body), res, { signal: clientAbort.signal });
  } catch (err) {
    if (
      err?.name === 'AbortError' ||
      err?.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
      clientAbort.signal.aborted
    ) {
      return;
    }
    if (!res.headersSent) {
      sendText(res, 502, `Stream proxy error: ${err.message}`);
    } else {
      res.destroy();
    }
  }
}

async function serveStaticFile(res, filePath, { maxAgeSeconds = 0 } = {}) {
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': maxAgeSeconds > 0 ? `public, max-age=${maxAgeSeconds}` : 'no-cache',
    });
    res.end(data);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      sendText(res, 404, 'Not found');
    } else {
      sendText(res, 500, 'Failed to read static file');
    }
  }
}

async function handleCoverProxy(res, rawUrl) {
  try {
    const { type, body } = await fetchCoverBytes(rawUrl);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
    res.end(body);
  } catch (err) {
    sendText(res, err?.statusCode || 502, err?.message || 'Cover not available');
  }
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
} = {}) {
  const singleAuth =
    authManager || (authPersistPath && !authSessionsDir ? createAuthManager({ persistPath: authPersistPath, fetcher: authFetcher }) : null);
  const authStore = singleAuth ? null : createAuthSessionStore({ sessionsDir: authSessionsDir, fetcher: authFetcher });
  const singleAuthReady = singleAuth && typeof singleAuth.load === 'function' ? singleAuth.load() : Promise.resolve();
  const models = createModelManager({ asrService, translator, gpuComponent, ocrComponent });
  const verifyBrowserCookie = verifyCookieFn || ((cookie) => fetchBiliNavProfile(cookie, { fetcher: authFetcher }));

  function resolveSessionCookieId(req, res, pathname) {
    if (singleAuth) return 'single';
    const shouldManageCookie =
      pathname === '/' || pathname === '/index.html' || pathname.startsWith('/api/');
    let sid = parseCookieValue(req.headers.cookie, AUTH_SESSION_COOKIE);
    if (!isValidAuthSessionId(sid)) {
      if (!shouldManageCookie) return '';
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
    const auth = await authStore.getManager(sid);
    return { sid, auth };
  }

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
  const sessions = new SessionStore(SESSION_TTL_MS, MAX_SESSIONS, (data) => {
    asrService.cancelJob?.(data);
  });

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHostHeader(req, host)) {
        sendJson(res, 421, { ok: false, error: 'Misdirected request' });
        return;
      }
      const origin = resolveRequestOrigin(req, host, port);
      const reqUrl = new URL(req.url || '/', origin);
      const pathname = reqUrl.pathname;
      const shouldResolveAuth =
        pathname === '/' ||
        pathname === '/index.html' ||
        pathname === '/api/status' ||
        pathname === '/api/subtitles' ||
        pathname === '/api/extract' ||
        pathname.startsWith('/api/auth/');
      const reqAuth = shouldResolveAuth ? await resolveAuthContext(req, res, pathname) : null;
      const auth = reqAuth?.auth || null;
      const authSid = reqAuth?.sid || '';

      if (req.method === 'GET' && pathname === '/api/status') {
        if (auth.getActiveCookie() && !auth.getPublicStatus().user) {
          await auth.verifySession({ force: false }).catch(() => {});
        }
        sendJson(res, 200, {
          ok: true,
          visitorSession: getVisitorSessionSummary(),
          envCookieConfigured: Boolean(normalizeCookieInput(process.env.BILIBILI_COOKIE || '')),
          auth: auth.getPublicStatus(),
          translator: translator.getStatus(),
          asr: asrService.getModelStatus(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/models') {
        sendJson(res, 200, { ok: true, categories: models.listCategories() });
        return;
      }

      if (req.method === 'POST' && ['/api/models/install', '/api/models/uninstall', '/api/models/cancel'].includes(pathname)) {
        if (!isSameOriginJsonRequest(req)) {
          sendJson(res, 403, { ok: false, error: '拒绝跨站请求' });
          return;
        }
        const body = await readJsonBody(req);
        const modelId = String(body.id || '');
        try {
          if (pathname === '/api/models/install') models.install(modelId);
          else if (pathname === '/api/models/cancel') models.cancel(modelId);
          else await models.uninstall(modelId);
        } catch (err) {
          sendJson(res, err?.statusCode || 409, { ok: false, error: err?.message || '操作失败', categories: models.listCategories() });
          return;
        }
        sendJson(res, 200, { ok: true, categories: models.listCategories() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/status') {
        if (reqUrl.searchParams.get('verify') === '1' && auth.getActiveCookie()) {
          await auth.verifySession({ force: false }).catch(() => {});
        }
        sendJson(res, 200, { ok: true, auth: auth.getPublicStatus() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/qrcode') {
        const qr = await auth.generateQrLogin();
        sendJson(res, 200, { ok: true, ...qr });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/qrcode/poll') {
        const key = reqUrl.searchParams.get('key') || reqUrl.searchParams.get('qrcode_key') || '';
        const result = await auth.completeQrLogin(key);
        if (result.status === 'confirmed') {
          sessions.clearSubtitlesCaches(authSid);
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/cookie') {
        const body = await readJsonBody(req);
        const status = await auth.setManualCookie(body.cookie || '', {
          overrideEnabled: body.overrideEnabled !== false,
          verify: body.verify !== false,
        });
        sessions.clearSubtitlesCaches(authSid);
        sendJson(res, 200, { ok: true, auth: status });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/browser-sources') {
        if (!isLoopbackRemote(req)) {
          sendJson(res, 200, { ok: true, sources: [], localOnly: true });
          return;
        }
        const sources = await listBrowserSourcesFn();
        const described = await Promise.all(sources.map(describeBrowserSource));
        sendJson(res, 200, {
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
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/browser-import') {
        if (!isLoopbackRemote(req)) {
          sendJson(res, 403, { ok: false, error: '仅限本机访问导入本地浏览器 Cookie，远程访问请使用扫码或手动粘贴登录' });
          return;
        }
        if (!isSameOriginJsonRequest(req)) {
          sendJson(res, 403, { ok: false, error: '拒绝跨站请求' });
          return;
        }
        const body = await readJsonBody(req);
        const sources = await listBrowserSourcesFn();
        const source = sources.find((s) => s.id === String(body.id || ''));
        if (!source) {
          sendJson(res, 404, { ok: false, error: '找不到该浏览器配置，请重新检测' });
          return;
        }
        const candidates = await readBrowserCookiesFn(source);
        let status = null;
        let lastError = null;
        for (const cookie of candidates) {
          try {
            status = await auth.setManualCookie(cookie, { overrideEnabled: false, verify: true, loginType: 'browser' });
            break;
          } catch (err) {
            lastError = err;
          }
        }
        if (!status) {
          throw new Error(`${source.label} 里的 B 站登录已失效（${lastError?.message || '校验失败'}），请在浏览器重新登录或改用扫码`);
        }
        sessions.clearSubtitlesCaches(authSid);
        sendJson(res, 200, { ok: true, auth: status, sourceLabel: source.label });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/settings') {
        const body = await readJsonBody(req);
        const status = await auth.updateSettings({
          highRes: body.highRes,
          aiSubtitle: body.aiSubtitle,
          overrideEnabled: body.overrideEnabled,
        });
        sessions.clearSubtitlesCaches(authSid);
        sendJson(res, 200, { ok: true, auth: status });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/verify') {
        const result = await auth.verifySession({ force: true });
        if (result.expired) {
          sessions.clearSubtitlesCaches(authSid);
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const status = await auth.logout();
        sessions.clearSubtitlesCaches(authSid);
        sendJson(res, 200, { ok: true, auth: status });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/refresh-session') {
        resetVisitorSession({ regenerateDevice: true });
        resetWbiKeyCache();
        await getDefaultCookies();
        sendJson(res, 200, { ok: true, visitorSession: getVisitorSessionSummary() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/feed') {
        const kind = reqUrl.searchParams.get('kind') || 'recommended';
        const lang = reqUrl.searchParams.get('lang') || '';
        const feed = await fetchFeed(kind, { lang, rid: reqUrl.searchParams.get('rid') || 0 });
        sendJson(res, 200, { ok: true, ...feed });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/search') {
        const result = await searchVideosFn(reqUrl.searchParams.get('q') || '', {
          page: reqUrl.searchParams.get('page') || '1',
          order: reqUrl.searchParams.get('order') || 'totalrank',
          duration: reqUrl.searchParams.get('duration') || '0',
          lang: reqUrl.searchParams.get('lang') || '',
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/localized-meta') {
        const sessionId = reqUrl.searchParams.get('session') || '';
        const lang = reqUrl.searchParams.get('lang') || '';
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'Session expired or not found' });
          return;
        }
        const meta = await extractLocalizedMetadata({
          bvid: session.bvid,
          page: session.pageNumber || 1,
          lang,
        });
        Object.assign(session, meta);
        sendJson(res, 200, { ok: true, ...meta });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/danmaku') {
        const sessionId = reqUrl.searchParams.get('session') || '';
        const lang = reqUrl.searchParams.get('lang') || '';
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'Session expired or not found' });
          return;
        }
        if (!(session.danmakuByLang instanceof Map)) {
          session.danmakuByLang = new Map();
        }
        const cacheKey = lang ? (resolveTargetLanguage(lang).biliLocale || 'raw') : 'raw';
        let dmResult = session.danmakuByLang.get(cacheKey);
        if (!dmResult) {
          dmResult = await fetchVideoDanmaku(session.cid, {
            aid: session.aid,
            bvid: session.bvid,
            duration: session.duration,
            lang,
          });
          session.danmakuByLang.set(cacheKey, dmResult);
        }
        sendJson(res, 200, {
          ok: true,
          cid: session.cid,
          officialLang: dmResult.officialLang,
          count: dmResult.items.length,
          items: dmResult.items,
        });
        return;
      }

      if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/subtitles') {
        let sessionId = reqUrl.searchParams.get('session') || '';
        let lan = reqUrl.searchParams.get('lan') || '';
        let preferredLang = reqUrl.searchParams.get('preferredLang') || '';
        let refresh = reqUrl.searchParams.get('refresh') === '1';
        let hasCookieUpdate = false;
        let updatedCookie = '';

        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          sessionId = String(body.session || sessionId || '').trim();
          lan = String(body.lan ?? lan ?? '').trim();
          preferredLang = String(body.preferredLang ?? preferredLang ?? '').trim();
          refresh = Boolean(body.refresh || refresh);
          if (Object.prototype.hasOwnProperty.call(body, 'cookie')) {
            hasCookieUpdate = true;
            updatedCookie = normalizeCookieInput(body.cookie);
          }
        }

        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'Session expired or not found' });
          return;
        }

        if (hasCookieUpdate) {
          session.explicitCookie = updatedCookie;
          session.customCookie = updatedCookie;
          session.subtitlesCache = new Map();
        }
        if (!(session.subtitlesCache instanceof Map)) {
          session.subtitlesCache = new Map();
        }

        const effectiveCookie =
          normalizeCookieInput(session.explicitCookie || '') ||
          auth.getEffectiveCookie('ai_subtitle');
        const cookieFingerprint = effectiveCookie
          ? crypto.createHash('sha256').update(effectiveCookie).digest('hex').slice(0, 12)
          : 'anon';
        const cacheKey = `${cookieFingerprint}:${lan || `pref:${preferredLang || 'default'}`}`;
        if (!refresh && session.subtitlesCache.has(cacheKey)) {
          sendJson(res, 200, {
            ok: true,
            bvid: session.bvid,
            cid: session.cid,
            ...session.subtitlesCache.get(cacheKey),
          });
          return;
        }

        const subResult = await fetchSubtitlesFn({
          aid: session.aid,
          bvid: session.bvid,
          cid: session.cid,
          lan,
          preferredLang,
          cookie: effectiveCookie,
        });
        session.subtitlesCache.set(cacheKey, subResult);
        sendJson(res, 200, {
          ok: true,
          bvid: session.bvid,
          cid: session.cid,
          ...subResult,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/asr/start') {
        const body = await readJsonBody(req);
        const sessionId = String(body.session || '').trim();
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'Session expired or not found' });
          return;
        }
        const job = asrService.startJob(session, { force: Boolean(body.force) });
        sendJson(res, 200, {
          ok: true,
          asr: asrService.formatJobStatus(job, 0),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/asr/status') {
        const sessionId = reqUrl.searchParams.get('session') || '';
        const after = reqUrl.searchParams.get('after') || '0';
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'Session expired or not found' });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          asr: asrService.formatJobStatus(session.asrJob, after),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/asr/cancel') {
        const body = await readJsonBody(req);
        const sessionId = String(body.session || '').trim();
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'Session expired or not found' });
          return;
        }
        const job = asrService.cancelJob(session);
        sendJson(res, 200, {
          ok: true,
          asr: asrService.formatJobStatus(job, 0),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/comments') {
        const sessionId = reqUrl.searchParams.get('session') || '';
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'Session expired or not found' });
          return;
        }
        const sort = reqUrl.searchParams.get('sort') === 'newest' ? 'newest' : 'top';
        const offset = reqUrl.searchParams.get('offset') || '';
        const lang = reqUrl.searchParams.get('lang') || '';
        const result = await fetchComments({
          aid: session.aid,
          bvid: session.bvid,
          sort,
          offset,
          lang,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/comment-replies') {
        const sessionId = reqUrl.searchParams.get('session') || '';
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'Session expired or not found' });
          return;
        }
        const root = reqUrl.searchParams.get('root') || '';
        const pn = Number.parseInt(reqUrl.searchParams.get('pn') || '1', 10) || 1;
        const lang = reqUrl.searchParams.get('lang') || '';
        const result = await fetchCommentReplies({
          oid: session.aid,
          root,
          pn,
          lang,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/translate/languages') {
        const status = translator.getStatus();
        sendJson(res, 200, {
          ok: true,
          languages: status.languages || TARGET_LANGUAGES,
          defaultTargetLang: status.defaultTargetLang || DEFAULT_TARGET_LANG,
          translator: status,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/translate/warmup') {
        translator.warmup();
        sendJson(res, 200, { ok: true, translator: translator.getStatus() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/translate') {
        const body = await readJsonBody(req, 128 * 1024);
        const texts = Array.isArray(body.texts) ? body.texts.slice(0, 40) : [];
        const mode =
          body.mode === 'comment'
            ? 'comment'
            : body.mode === 'subtitle'
              ? 'subtitle'
              : body.mode === 'cover'
                ? 'cover'
                : 'danmaku';
        const targetLang = typeof body.targetLang === 'string' ? body.targetLang : DEFAULT_TARGET_LANG;
        const sourceLang = typeof body.sourceLang === 'string' ? body.sourceLang : '';
        const abortController = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        });
        const result = await translator.translateTexts(texts, {
          mode,
          targetLang,
          sourceLang,
          signal: abortController.signal,
        });
        if (!res.writableEnded) {
          sendJson(res, 200, {
            ok: true,
            ...result,
            translator: translator.getStatus(),
          });
        }
        return;
      }

      if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/extract') {
        let inputUrl = reqUrl.searchParams.get('url');
        let page = reqUrl.searchParams.get('p');
        let lang = reqUrl.searchParams.get('lang') || '';
        let cookie = '';
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          inputUrl = body.url ?? inputUrl;
          page = body.page ?? page;
          lang = body.lang ?? lang;
          cookie = body.cookie || '';
        }
        const explicitCookie = normalizeCookieInput(cookie);
        const effectiveCookie = explicitCookie || auth.getEffectiveCookie('high_res');
        const data = await extractVideoFn(inputUrl, { page, cookie: effectiveCookie, lang });
        data.explicitCookie = explicitCookie;
        data.authSid = authSid;
        const sessionId = sessions.create(data);
        sendJson(res, 200, { ok: true, data: sanitizeVideoForClient(data, sessionId) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/mpd') {
        const sessionId = reqUrl.searchParams.get('session') || '';
        const session = sessions.get(sessionId);
        if (!session) {
          sendText(res, 404, 'Session expired or not found');
          return;
        }
        if (session.deliveryMode !== 'dash') {
          sendText(res, 400, 'Session is progressive, not DASH');
          return;
        }

        const vParam = reqUrl.searchParams.get('v');
        const aParam = reqUrl.searchParams.get('a');
        const vIdx =
          vParam !== null && vParam !== '' ? Number.parseInt(vParam, 10) : 0;
        const videoStream = session.videoStreams[vIdx];
        if (!videoStream) {
          sendText(res, 404, 'Video stream index not found');
          return;
        }

        let audioStream = null;
        let aIdx = -1;
        if (aParam !== 'none' && session.audioStreams.length > 0) {
          aIdx = aParam !== null && aParam !== '' ? Number.parseInt(aParam, 10) : 0;
          audioStream = session.audioStreams[aIdx] || null;
        }

        const videoUrl = `${origin}/api/stream?session=${encodeURIComponent(sessionId)}&kind=v&idx=${vIdx}`;
        const audioUrl = audioStream
          ? `${origin}/api/stream?session=${encodeURIComponent(sessionId)}&kind=a&idx=${aIdx}`
          : null;

        const xml = buildDashMpdXml({
          durationSeconds: session.duration,
          videoStream,
          videoUrl,
          audioStream,
          audioUrl,
        });
        sendText(res, 200, xml, 'application/dash+xml; charset=utf-8');
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/stream') {
        const sessionId = reqUrl.searchParams.get('session') || '';
        const kind = reqUrl.searchParams.get('kind') || '';
        const idx = Number.parseInt(reqUrl.searchParams.get('idx') || '-1', 10);
        const session = sessions.get(sessionId);
        if (!session) {
          sendText(res, 404, 'Session expired or not found');
          return;
        }
        await handleStreamProxy(req, res, session, kind, idx);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ocr/recognize') {
        if (!ocrComponent) {
          sendJson(res, 404, { ok: false, error: 'OCR not available' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await ocrComponent.recognizeCover(String(body.url || ''), {
          priority: Boolean(body.priority),
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/cover') {
        await handleCoverProxy(res, reqUrl.searchParams.get('url') || '');
        return;
      }

      if (req.method === 'GET' && pathname === '/vendor/dash.all.min.js') {
        await serveStaticFile(res, DASHJS_FILE, { maxAgeSeconds: 86400 });
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, relPath);
        if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, 'index.html')) {
          sendText(res, 403, 'Forbidden');
          return;
        }
        await serveStaticFile(res, resolved);
        return;
      }

      sendText(res, 405, 'Method not allowed');
    } catch (err) {
      if (err?.name === 'AbortError' || res.writableEnded) {
        return;
      }
      if (isModelNotInstalledError(err)) {
        sendJson(res, 409, {
          ok: false,
          error: err.message,
          code: 'MODEL_NOT_INSTALLED',
          category: err.category,
        });
        return;
      }
      const status = err instanceof RiskControlError ? 429 : 400;
      sendJson(res, status, {
        ok: false,
        error: err?.message || 'Unknown error',
        code: err instanceof RiskControlError ? 'RISK_CONTROL' : 'EXTRACTION_ERROR',
      });
    }
  });

  return server;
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

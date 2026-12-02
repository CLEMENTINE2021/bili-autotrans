import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fetchWithTimeout,
  getHeaders,
  getRiskCheckedJson,
  getUserAgentHeaders,
  maskValue,
  mergeCookieHeader,
  normalizeCookieInput,
  WWW_REFERER,
} from './cookies.js';
import { DATA_DIR } from '../paths.js';
import { renderQrSvg } from './qrcode.js';

export const PASSPORT_REFERER = 'https://passport.bilibili.com/login';
export const PASSPORT_QR_GENERATE_URL =
  'https://passport.bilibili.com/x/passport-login/web/qrcode/generate';
export const PASSPORT_QR_POLL_URL =
  'https://passport.bilibili.com/x/passport-login/web/qrcode/poll';
export const NAV_INFO_URL = 'https://api.bilibili.com/x/web-interface/nav';

// Mirrors PipePipe's LoginSessions.EXPIRY_THRESHOLD
export const EXPIRY_THRESHOLD = 2;
export const DEFAULT_AUTH_CACHE_FILE = path.join(DATA_DIR, 'bilibili-auth.json');
export const DEFAULT_AUTH_SESSIONS_DIR = path.join(DATA_DIR, 'auth-sessions');

const CROSS_DOMAIN_COOKIE_KEYS = [
  'DedeUserID',
  'DedeUserID__ckMd5',
  'SESSDATA',
  'bili_jct',
  'sid',
];

function normalizeFaceUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) return '';
  return url.startsWith('http://') ? `https://${url.slice(7)}` : url;
}

/**
 * Checks whether `cookieHeader` carries a non-empty `SESSDATA` cookie
 * (matching PipePipe's `BiliBiliLoginWebViewActivity.getSuccessCookieIndicator()`).
 */
export function hasSessdataCookie(cookieHeader) {
  const normalized = normalizeCookieInput(cookieHeader);
  if (!normalized) return false;
  for (const part of normalized.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 'SESSDATA' && val.length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Masks sensitive cookie values so raw tokens never leave the backend.
 */
export function maskCookieSummary(cookieHeader) {
  const normalized = normalizeCookieInput(cookieHeader);
  if (!normalized) return '';
  const shown = [];
  for (const part of normalized.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key || !val) continue;
    if (key === 'DedeUserID') {
      shown.push(`${key}=${val}`);
    } else if (['SESSDATA', 'bili_jct', 'DedeUserID__ckMd5'].includes(key)) {
      shown.push(`${key}=${maskValue(val)}`);
    }
  }
  return shown.join('; ') || maskValue(normalized);
}

/**
 * Extracts `Set-Cookie` pairs from Bilibili Passport's poll response, with query fallback from `data.url`.
 */
export function extractAuthCookiesFromResponse(response, crossDomainUrl = '') {
  const cookieMap = new Map();

  let setCookieList = [];
  if (typeof response?.headers?.getSetCookie === 'function') {
    setCookieList = response.headers.getSetCookie();
  } else {
    const rawHeader = response?.headers?.get?.('set-cookie');
    if (rawHeader) {
      setCookieList = String(rawHeader).split(/,\s*(?=[^;=,\s]+=[^;]*)/);
    }
  }

  for (const raw of setCookieList) {
    const firstPair = String(raw || '').split(';')[0] || '';
    const idx = firstPair.indexOf('=');
    if (idx <= 0) continue;
    const name = firstPair.slice(0, idx).trim();
    const val = firstPair.slice(idx + 1).trim();
    if (name && val) {
      cookieMap.set(name, val);
    }
  }

  if (crossDomainUrl) {
    try {
      const parsed = new URL(crossDomainUrl);
      for (const key of CROSS_DOMAIN_COOKIE_KEYS) {
        const val = parsed.searchParams.get(key);
        if (val && !cookieMap.has(key)) {
          cookieMap.set(key, val);
        }
      }
    } catch {
      // ignore invalid crossDomainUrl
    }
  }

  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function getPassportHeaders() {
  return {
    ...getUserAgentHeaders(WWW_REFERER),
    Referer: PASSPORT_REFERER,
    Origin: 'https://passport.bilibili.com',
  };
}

/**
 * Requests a fresh Bilibili Passport web QR login session and renders it as an inline SVG.
 */
export async function generateBiliQrLogin({ fetcher = fetch } = {}) {
  const res = await fetchWithTimeout(fetcher, PASSPORT_QR_GENERATE_URL, {
    headers: getPassportHeaders(),
  });
  const json = await getRiskCheckedJson(res, PASSPORT_QR_GENERATE_URL);
  const url = String(json?.data?.url || '').trim();
  const qrcodeKey = String(json?.data?.qrcode_key || '').trim();
  if (json?.code !== 0 || !url || !qrcodeKey) {
    throw new Error(json?.message || '获取 B 站登录二维码失败');
  }
  return {
    qrcodeKey,
    url,
    qrSvg: renderQrSvg(url),
  };
}

/**
 * Polls Bilibili Passport QR scan status for `qrcodeKey`.
 */
export async function pollBiliQrLogin(qrcodeKey, { fetcher = fetch } = {}) {
  const key = String(qrcodeKey || '').trim();
  if (!key) {
    throw new Error('缺少 qrcode_key 参数');
  }
  const pollUrl = `${PASSPORT_QR_POLL_URL}?qrcode_key=${encodeURIComponent(key)}`;
  const res = await fetchWithTimeout(fetcher, pollUrl, {
    headers: getPassportHeaders(),
  });
  const json = await getRiskCheckedJson(res, pollUrl);
  if (json?.code !== 0 || !json?.data) {
    throw new Error(json?.message || '查询扫码状态失败');
  }

  const d = json.data;
  const statusCode = Number(d.code);
  if (statusCode === 86101) {
    return { status: 'waiting', code: statusCode, message: '等待扫码' };
  }
  if (statusCode === 86090) {
    return { status: 'scanned', code: statusCode, message: '已扫码，请在手机上确认登录' };
  }
  if (statusCode === 86038) {
    return { status: 'expired', code: statusCode, message: '二维码已过期，请刷新重试' };
  }
  if (statusCode === 0) {
    const cookies = extractAuthCookiesFromResponse(res, d.url || '');
    if (!hasSessdataCookie(cookies)) {
      throw new Error('B 站未返回有效 SESSDATA 登录凭据');
    }
    return {
      status: 'confirmed',
      code: 0,
      cookies,
      refreshToken: String(d.refresh_token || ''),
      message: '登录成功',
    };
  }
  return {
    status: 'error',
    code: statusCode,
    message: d.message || `扫码状态异常 (${statusCode})`,
  };
}

/**
 * Verifies a cookie against `/x/web-interface/nav` and returns account profile if valid.
 */
export async function fetchBiliNavProfile(cookie, { fetcher = fetch } = {}) {
  const normalized = normalizeCookieInput(cookie);
  if (!normalized) {
    return { isLogin: false, user: null };
  }
  const headers = await getHeaders(WWW_REFERER, fetcher, normalized);
  const res = await fetchWithTimeout(fetcher, NAV_INFO_URL, { headers });
  const json = await getRiskCheckedJson(res, NAV_INFO_URL);
  const d = json?.data;

  if (json?.code === 0 && d?.isLogin) {
    return {
      isLogin: true,
      user: {
        mid: Number(d.mid) || 0,
        uname: String(d.uname || ''),
        face: normalizeFaceUrl(d.face),
        vipStatus: Number(d.vipStatus) || 0,
        vipType: Number(d.vipType) || 0,
        vipLabel: String(d.vip_label?.text || ''),
      },
    };
  }
  if (json?.code === -101 || d?.isLogin === false) {
    return { isLogin: false, user: null };
  }
  throw new Error(json?.message || `校验登录态失败 (code: ${json?.code})`);
}

/**
 * Manages Bilibili account credentials, PipePipe-style cookie access control (`high_res`, `ai_subtitle`),
 * manual cookie override, and session expiry tracking (`EXPIRY_THRESHOLD`).
 */
export function createAuthManager({
  persistPath = null,
  envCookieFn = () => process.env.BILIBILI_COOKIE || '',
  fetcher = fetch,
} = {}) {
  const state = {
    cookies: '',
    refreshToken: '',
    loginType: 'none', // 'qr' | 'cookie' | 'browser' | 'none'
    overrideEnabled: false,
    overrideCookie: '',
    cookieFunctions: {
      highRes: true,
      aiSubtitle: true,
    },
    user: null,
    lastVerifiedAt: 0,
    consecutiveMisses: 0,
  };

  async function persist() {
    if (!persistPath) return;
    const tmpPath = `${persistPath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await fs.mkdir(path.dirname(persistPath), { recursive: true });
      const payload = JSON.stringify(
        {
          cookies: state.cookies,
          refreshToken: state.refreshToken,
          loginType: state.loginType,
          overrideEnabled: state.overrideEnabled,
          overrideCookie: state.overrideCookie,
          cookieFunctions: state.cookieFunctions,
          user: state.user,
          lastVerifiedAt: state.lastVerifiedAt,
        },
        null,
        2
      );
      await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmpPath, persistPath);
    } catch {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      // ignore disk persistence failures
    }
  }

  async function load() {
    if (!persistPath) return;
    try {
      const raw = await fs.readFile(persistPath, 'utf8');
      const saved = JSON.parse(raw);
      if (saved && typeof saved === 'object') {
        state.cookies = normalizeCookieInput(saved.cookies || '');
        state.refreshToken = String(saved.refreshToken || '');
        state.loginType = ['qr', 'cookie', 'browser'].includes(saved.loginType) ? saved.loginType : 'none';
        state.overrideEnabled = Boolean(saved.overrideEnabled);
        state.overrideCookie = normalizeCookieInput(saved.overrideCookie || '');
        if (saved.cookieFunctions && typeof saved.cookieFunctions === 'object') {
          state.cookieFunctions = {
            highRes: saved.cookieFunctions.highRes !== false,
            aiSubtitle: saved.cookieFunctions.aiSubtitle !== false,
          };
        }
        state.user = saved.user && typeof saved.user === 'object' ? saved.user : null;
        state.lastVerifiedAt = Number(saved.lastVerifiedAt) || 0;
      }
    } catch {
      // ignore missing or malformed auth file
    }
  }

  function getEnvCookie() {
    return normalizeCookieInput(envCookieFn() || '');
  }

  function getActiveCookie() {
    if (state.overrideEnabled && state.overrideCookie) {
      return state.overrideCookie;
    }
    if (state.cookies) {
      return state.cookies;
    }
    return getEnvCookie();
  }

  function getActiveSource() {
    if (state.overrideEnabled && state.overrideCookie) return 'override';
    if (state.cookies) return ['cookie', 'browser'].includes(state.loginType) ? state.loginType : 'qr';
    if (getEnvCookie()) return 'env';
    return 'none';
  }

  /**
   * Mirrors `BilibiliService.getLoggedHeadersOrNull(url, condition)`:
   * only returns the active cookie when the corresponding Cookie Function is enabled.
   */
  function getEffectiveCookie(feature = 'all') {
    const active = getActiveCookie();
    if (!active) return '';
    if (feature === 'high_res' && !state.cookieFunctions.highRes) {
      return '';
    }
    if (feature === 'ai_subtitle' && !state.cookieFunctions.aiSubtitle) {
      return '';
    }
    return active;
  }

  function getPublicStatus() {
    const active = getActiveCookie();
    const envConfigured = Boolean(getEnvCookie());
    return {
      loggedIn: Boolean(active),
      source: getActiveSource(),
      envCookieConfigured: envConfigured,
      overrideEnabled: Boolean(state.overrideEnabled),
      hasOverrideCookie: Boolean(state.overrideCookie),
      cookieFunctions: { ...state.cookieFunctions },
      canUseHighRes: Boolean(active && state.cookieFunctions.highRes),
      canUseSubtitles: Boolean(active && state.cookieFunctions.aiSubtitle),
      user: state.user ? { ...state.user } : null,
      lastVerifiedAt: state.lastVerifiedAt,
      maskedCookie: active ? maskCookieSummary(active) : '',
    };
  }

  async function completeQrLogin(qrcodeKey) {
    const result = await pollBiliQrLogin(qrcodeKey, { fetcher });
    if (result.status !== 'confirmed') {
      return result;
    }

    const nav = await fetchBiliNavProfile(result.cookies, { fetcher }).catch(() => ({
      isLogin: true,
      user: null,
    }));

    state.cookies = mergeCookieHeader(state.cookies, result.cookies);
    state.refreshToken = result.refreshToken || '';
    state.loginType = 'qr';
    state.overrideEnabled = false;
    state.user = nav.user || null;
    state.lastVerifiedAt = Date.now();
    state.consecutiveMisses = 0;
    await persist();

    return {
      ...result,
      auth: getPublicStatus(),
    };
  }

  async function setManualCookie(rawCookie, { overrideEnabled = true, verify = true, loginType = 'cookie' } = {}) {
    const normalized = normalizeCookieInput(rawCookie);
    if (!normalized) {
      throw new Error('请输入有效的 B 站登录凭据');
    }
    if (!hasSessdataCookie(normalized)) {
      throw new Error('凭据中缺少有效 SESSDATA');
    }

    let profileUser = null;
    if (verify) {
      const nav = await fetchBiliNavProfile(normalized, { fetcher });
      if (!nav.isLogin) {
        throw new Error('凭据无效或已过期，未通过 B 站登录校验');
      }
      profileUser = nav.user;
    }

    if (overrideEnabled) {
      state.overrideEnabled = true;
      state.overrideCookie = normalized;
    } else {
      state.cookies = normalized;
      state.loginType = loginType === 'browser' ? 'browser' : 'cookie';
      state.overrideEnabled = false;
    }
    state.user = profileUser;
    state.lastVerifiedAt = Date.now();
    state.consecutiveMisses = 0;
    await persist();

    return getPublicStatus();
  }

  async function updateSettings({ highRes, aiSubtitle, overrideEnabled } = {}) {
    if (typeof highRes === 'boolean') {
      state.cookieFunctions.highRes = highRes;
    }
    if (typeof aiSubtitle === 'boolean') {
      state.cookieFunctions.aiSubtitle = aiSubtitle;
    }
    if (typeof overrideEnabled === 'boolean') {
      if (overrideEnabled && !state.overrideCookie) {
        throw new Error('尚未保存手动覆盖凭据');
      }
      state.overrideEnabled = overrideEnabled;
      const active = getActiveCookie();
      if (active) {
        const nav = await fetchBiliNavProfile(active, { fetcher }).catch(() => null);
        if (nav?.isLogin) {
          state.user = nav.user;
          state.lastVerifiedAt = Date.now();
        }
      } else {
        state.user = null;
      }
    }
    await persist();
    return getPublicStatus();
  }

  async function verifySession({ force = false } = {}) {
    const active = getActiveCookie();
    if (!active) {
      return { verified: false, expired: false, auth: getPublicStatus() };
    }

    const nav = await fetchBiliNavProfile(active, { fetcher });
    if (nav.isLogin) {
      state.consecutiveMisses = 0;
      state.user = nav.user;
      state.lastVerifiedAt = Date.now();
      await persist();
      return { verified: true, expired: false, auth: getPublicStatus() };
    }

    state.consecutiveMisses += 1;
    let expired = false;
    if (force || state.consecutiveMisses >= EXPIRY_THRESHOLD) {
      expired = true;
      state.consecutiveMisses = 0;
      if (state.overrideEnabled && state.overrideCookie) {
        state.overrideCookie = '';
        state.overrideEnabled = false;
      } else {
        state.cookies = '';
        state.refreshToken = '';
        state.loginType = 'none';
      }
      state.user = null;
      state.lastVerifiedAt = 0;
    }
    await persist();
    return { verified: false, expired, auth: getPublicStatus() };
  }

  async function logout() {
    state.cookies = '';
    state.refreshToken = '';
    state.loginType = 'none';
    state.overrideEnabled = false;
    state.overrideCookie = '';
    state.user = null;
    state.lastVerifiedAt = 0;
    state.consecutiveMisses = 0;
    await persist();
    return getPublicStatus();
  }

  return {
    load,
    getActiveCookie,
    getEffectiveCookie,
    getPublicStatus,
    generateQrLogin: () => generateBiliQrLogin({ fetcher }),
    completeQrLogin,
    setManualCookie,
    updateSettings,
    verifySession,
    logout,
  };
}

const VALID_AUTH_SID_RE = /^[a-f0-9]{24,64}$/;

export function isValidAuthSessionId(sid) {
  return VALID_AUTH_SID_RE.test(String(sid || ''));
}

/**
 * Maintains isolated per-browser Bilibili auth managers keyed by random HttpOnly session ID.
 * Each session persists only its own `<sid>.json` file (created lazily upon login/settings change).
 */
export function createAuthSessionStore({
  sessionsDir = null,
  maxSessions = 500,
  envCookieFn = () => process.env.BILIBILI_COOKIE || '',
  fetcher = fetch,
} = {}) {
  const entries = new Map();

  async function getManager(sid) {
    if (!isValidAuthSessionId(sid)) {
      throw new Error('Invalid auth session id');
    }
    const existing = entries.get(sid);
    if (existing) {
      entries.delete(sid);
      entries.set(sid, existing);
      await existing.ready;
      return existing.manager;
    }

    if (entries.size >= maxSessions) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) entries.delete(oldestKey);
    }

    const persistPath = sessionsDir ? path.join(sessionsDir, `${sid}.json`) : null;
    const manager = createAuthManager({ persistPath, envCookieFn, fetcher });
    const entry = { manager, ready: manager.load() };
    entries.set(sid, entry);
    await entry.ready;
    return manager;
  }

  return {
    getManager,
    size: () => entries.size,
  };
}

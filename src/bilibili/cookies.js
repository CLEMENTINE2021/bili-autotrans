import crypto from 'node:crypto';
import { requireRandomDevice, regenerateRandomDevice } from './deviceForger.js';

export const WWW_REFERER = 'https://www.bilibili.com/';
export const SPACE_REFERER = 'https://space.bilibili.com/';
export const LIVE_REFERER = 'https://live.bilibili.com/';
export const FETCH_COOKIE_URL = 'https://api.bilibili.com/x/frontend/finger/spi';
export const FETCH_TICKET_URL =
  'https://api.bilibili.com/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket';
export const DEFAULT_FETCH_TIMEOUT_MS = 12_000;

let defaultLatestCookies = null;
let inFlightCookiePromise = null;
let inFlightCookieFetcher = null;
let cookieSessionGeneration = 0;

/**
 * Invokes `fetcher` with an automatic timeout signal while preserving any caller signal.
 */
export function fetchWithTimeout(
  fetcher = fetch,
  url,
  options = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || typeof AbortSignal?.timeout !== 'function') {
    return fetcher(url, options);
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    options?.signal && typeof AbortSignal?.any === 'function'
      ? AbortSignal.any([options.signal, timeoutSignal])
      : options?.signal || timeoutSignal;
  return fetcher(url, { ...options, signal });
}

export class RiskControlError extends Error {
  constructor(reason, url) {
    super(`BiliBili risk control blocked the request: ${reason}`);
    this.name = 'RiskControlError';
    this.reason = reason;
    this.url = url;
  }
}

export function isRiskControlCode(code) {
  return code === -352 || code === -412;
}

export async function getRiskCheckedJson(response, url) {
  const text = await response.text();
  if (response.status === 412) {
    throw new RiskControlError('HTTP 412', url);
  }
  if (!response.ok && !text.startsWith('{')) {
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from ${url} (HTTP ${response.status})`);
  }
  if (isRiskControlCode(json?.code)) {
    throw new RiskControlError(`code ${json.code} ${json.message || ''}`.trim(), url);
  }
  return json;
}

export function mapToCookieHeader(cookies) {
  if (!cookies) return '';
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function hmacSha256Hex(key, message) {
  return crypto.createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

/**
 * Generates Bilibili's _uuid fingerprint cookie (mirroring BilibiliService.getFpUuid).
 */
export function getFpUuid(nowMs = Date.now()) {
  const DIGIT_MAP = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'A', 'B', 'C', 'D', 'E', 'F', '10'];
  const t = nowMs % 100_000;
  const bytes = crypto.randomBytes(32);
  const hyphenIndices = new Set([9, 13, 17, 21]);
  let result = '';
  for (let i = 0; i < bytes.length; i++) {
    if (hyphenIndices.has(i)) {
      result += '-';
    }
    result += DIGIT_MAP[bytes[i] & 0x0f];
  }
  result += String(t).padStart(5, '0') + 'infoc';
  return result;
}

export function getUserAgentHeaders(originalUrl = WWW_REFERER) {
  const device = requireRandomDevice();
  let referer = WWW_REFERER;
  if (originalUrl && (originalUrl.startsWith('http://') || originalUrl.startsWith('https://'))) {
    try {
      const host = new URL(originalUrl).host;
      if (host) {
        const candidate = `https://${host}/`;
        if ([WWW_REFERER, SPACE_REFERER, LIVE_REFERER].includes(candidate)) {
          referer = candidate;
        }
      }
    } catch {
      // keep default referer
    }
  }
  return {
    'User-Agent': device.userAgent,
    Referer: referer,
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
}

async function fetchBiliTicket(csrf, cookies, fetcher = fetch) {
  const ts = Math.floor(Date.now() / 1000);
  const hexSign = hmacSha256Hex('XgwSnGZ1p', `ts${ts}`);
  const url =
    `${FETCH_TICKET_URL}?key_id=ec02&hexsign=${hexSign}` +
    `&context[ts]=${ts}&csrf=${csrf || ''}`;

  const headers = {
    ...getUserAgentHeaders(WWW_REFERER),
    Cookie: mapToCookieHeader(cookies),
  };

  const response = await fetchWithTimeout(fetcher, url, { method: 'POST', headers });
  const json = await getRiskCheckedJson(response, url);
  const data = json?.data;
  if (!data?.ticket) {
    throw new Error('Missing bili_ticket in GenWebTicket response');
  }
  const createdAt = Number(data.created_at);
  const ttl = Number(data.ttl);
  if (!(createdAt > 0) || !(ttl > 0)) {
    throw new Error(`Invalid bili_ticket timestamps: created_at=${createdAt}, ttl=${ttl}`);
  }
  return {
    ticket: data.ticket,
    expires: createdAt + ttl,
  };
}

/**
 * Fetches & caches anonymous visitor cookies: buvid3, buvid4, b_nut, b_lsid, _uuid, bili_ticket, buvid_fp.
 * Mirrors BilibiliService.getDefaultCookies().
 */
export async function getDefaultCookies(fetcher = fetch) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    defaultLatestCookies &&
    Number(defaultLatestCookies.bili_ticket_expires) > nowSec
  ) {
    return defaultLatestCookies;
  }

  if (inFlightCookiePromise && inFlightCookieFetcher === fetcher) {
    return inFlightCookiePromise;
  }

  const generation = cookieSessionGeneration;
  const promise = (async () => {
    const headers = getUserAgentHeaders(WWW_REFERER);
    const response = await fetchWithTimeout(fetcher, FETCH_COOKIE_URL, { headers });
    const dateHeader = response.headers.get('date');
    const json = await getRiskCheckedJson(response, FETCH_COOKIE_URL);
    const data = json?.data;
    if (!data?.b_3 || !data?.b_4) {
      throw new Error('Missing buvid3/buvid4 in finger/spi response');
    }

    const bNutSec = dateHeader
      ? Math.floor(Date.parse(dateHeader) / 1000)
      : nowSec;
    const randomLsid = `${crypto.randomBytes(32).toString('hex').toUpperCase()}_${Date.now().toString(16).toUpperCase()}`;

    const cookies = {
      buvid3: data.b_3,
      b_nut: String(Number.isFinite(bNutSec) ? bNutSec : nowSec),
      b_lsid: randomLsid,
      _uuid: getFpUuid(),
      buvid4: data.b_4,
    };

    const ticketInfo = await fetchBiliTicket('', cookies, fetcher);
    cookies.bili_ticket = ticketInfo.ticket;
    cookies.bili_ticket_expires = String(ticketInfo.expires);
    cookies.buvid_fp = crypto.randomBytes(16).toString('hex');

    if (generation === cookieSessionGeneration) {
      defaultLatestCookies = cookies;
    }
    return cookies;
  })();

  inFlightCookiePromise = promise;
  inFlightCookieFetcher = fetcher;
  try {
    return await promise;
  } finally {
    if (inFlightCookiePromise === promise) {
      inFlightCookiePromise = null;
      inFlightCookieFetcher = null;
    }
  }
}

export function normalizeCookieInput(rawCookie) {
  let text = String(rawCookie || '').trim();
  if (!text) return '';
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  text = text.replace(/^cookie:\s*/i, '').replace(/[\r\n]+/g, '; ').trim();
  if (!text) return '';
  return text.includes('=') ? text : `SESSDATA=${text}`;
}

export function mergeCookieHeader(baseCookieHeader, overrideCookieHeader) {
  const merged = new Map();
  for (const source of [baseCookieHeader, overrideCookieHeader]) {
    if (!source) continue;
    for (const part of String(source).split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (key) {
        merged.set(key, val);
      }
    }
  }
  return Array.from(merged.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

export async function getHeaders(originalUrl = WWW_REFERER, fetcher = fetch, customCookie = '') {
  const headers = getUserAgentHeaders(originalUrl);
  const cookies = await getDefaultCookies(fetcher);
  const visitorCookie = mapToCookieHeader(cookies);
  const normalizedCustom = normalizeCookieInput(customCookie);
  return {
    ...headers,
    Cookie: normalizedCustom
      ? mergeCookieHeader(visitorCookie, normalizedCustom)
      : visitorCookie,
  };
}

export function resetVisitorSession({ regenerateDevice = true } = {}) {
  cookieSessionGeneration += 1;
  defaultLatestCookies = null;
  inFlightCookiePromise = null;
  inFlightCookieFetcher = null;
  if (regenerateDevice) {
    regenerateRandomDevice();
  }
}

export function maskValue(val) {
  if (!val) return '';
  if (val.length <= 12) return `${val.slice(0, 3)}***`;
  return `${val.slice(0, 8)}...${val.slice(-6)}`;
}

export function getVisitorSessionSummary() {
  const device = requireRandomDevice();
  return {
    initialized: Boolean(defaultLatestCookies),
    buvid3: defaultLatestCookies ? maskValue(defaultLatestCookies.buvid3) : null,
    biliTicketExpires: defaultLatestCookies ? Number(defaultLatestCookies.bili_ticket_expires) : null,
    userAgent: device.userAgent,
    gpu: `${device.gpuVendor} · ${device.gpuModel}`,
  };
}

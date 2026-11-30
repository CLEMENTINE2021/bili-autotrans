import crypto from 'node:crypto';
import { fetchWithTimeout, getRiskCheckedJson } from './cookies.js';

export const WBI_IMG_URL = 'https://api.bilibili.com/x/web-interface/nav';

const XOR_CODE = 23442827791579n;
const MASK_CODE = 2251799813685247n;
const MAX_AID = 1n << 51n;
const BASE = 58n;
const BV_TABLE = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

/**
 * Converts an integer aid to a BV string (exact BigInt port of utils.av2bv).
 */
export function av2bv(aid) {
  const bytes = ['B', 'V', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0'];
  let bvIndex = bytes.length - 1;
  let tmp = (MAX_AID | BigInt(aid)) ^ XOR_CODE;
  while (tmp > 0n) {
    bytes[bvIndex] = BV_TABLE[Number(tmp % BASE)];
    tmp = tmp / BASE;
    bvIndex -= 1;
  }
  [bytes[3], bytes[9]] = [bytes[9], bytes[3]];
  [bytes[4], bytes[7]] = [bytes[7], bytes[4]];
  return bytes.join('');
}

/**
 * Converts a BV string to numeric aid (exact BigInt port of utils.bv2av).
 */
export function bv2av(bvid) {
  const arr = [...bvid];
  [arr[3], arr[9]] = [arr[9], arr[3]];
  [arr[4], arr[7]] = [arr[7], arr[4]];
  const sub = arr.slice(3);
  let tmp = 0n;
  for (const ch of sub) {
    const idx = BV_TABLE.indexOf(ch);
    if (idx < 0) {
      throw new Error(`Invalid BV character: ${ch}`);
    }
    tmp = tmp * BASE + BigInt(idx);
  }
  return Number((tmp & MASK_CODE) ^ XOR_CODE);
}

/**
 * Computes Bilibili's 32-character WBI mixin key from imgKey + subKey.
 */
export function getMixinKey(rawKey) {
  let result = '';
  for (const idx of MIXIN_KEY_ENC_TAB) {
    result += rawKey.charAt(idx);
  }
  return result.slice(0, 32);
}

/**
 * Encodes query components matching Java URLEncoder.encode(...).replace("+", "%20").
 */
export function formatParamWithPercentSpace(value) {
  return encodeURIComponent(String(value)).replace(/[!'()~]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function createQueryString(params) {
  return Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function createQueryStringWithPercentSpace(params) {
  return Object.entries(params)
    .map(([k, v]) => `${formatParamWithPercentSpace(k)}=${formatParamWithPercentSpace(v)}`)
    .join('&');
}

function getShanghaiDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

let cachedMixinKey = null;
let cachedMixinKeyDate = null;
let inFlightWbiPromise = null;
let inFlightWbiFetcher = null;
let wbiGeneration = 0;

export function resetWbiKeyCache() {
  wbiGeneration += 1;
  cachedMixinKey = null;
  cachedMixinKeyDate = null;
  inFlightWbiPromise = null;
  inFlightWbiFetcher = null;
}

function extractStem(url) {
  const filename = url.split('/').pop() || '';
  return filename.split('.')[0];
}

export async function getWbiMixinKey(getHeadersFn, fetcher = fetch) {
  const today = getShanghaiDateString();
  if (cachedMixinKey && cachedMixinKeyDate === today) {
    return cachedMixinKey;
  }

  if (inFlightWbiPromise && inFlightWbiFetcher === fetcher) {
    return inFlightWbiPromise;
  }

  const generation = wbiGeneration;
  const promise = (async () => {
    const headers = await getHeadersFn('https://www.bilibili.com/');
    const res = await fetchWithTimeout(fetcher, WBI_IMG_URL, { headers });
    const json = await getRiskCheckedJson(res, WBI_IMG_URL);
    const wbiImg = json?.data?.wbi_img;
    if (!wbiImg?.img_url || !wbiImg?.sub_url) {
      throw new Error('Missing wbi_img fields in nav response');
    }

    const imgValue = extractStem(wbiImg.img_url);
    const subValue = extractStem(wbiImg.sub_url);
    const mixinKey = getMixinKey(imgValue + subValue);
    if (generation === wbiGeneration) {
      cachedMixinKey = mixinKey;
      cachedMixinKeyDate = today;
    }
    return mixinKey;
  })();

  inFlightWbiPromise = promise;
  inFlightWbiFetcher = fetcher;
  try {
    return await promise;
  } finally {
    if (inFlightWbiPromise === promise) {
      inFlightWbiPromise = null;
      inFlightWbiFetcher = null;
    }
  }
}

/**
 * Pure WBI parameter signing helper (suitable for both runtime and unit tests).
 */
export function signWbiParams(params, mixinKey, timestampSeconds = Math.round(Date.now() / 1000)) {
  const sorted = {};
  const entries = Object.entries({ ...params, wts: String(timestampSeconds) }).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  for (const [k, v] of entries) {
    sorted[k] = String(v);
  }
  const query = createQueryStringWithPercentSpace(sorted);
  const w_rid = crypto.createHash('md5').update(query + mixinKey, 'utf8').digest('hex');
  return { w_rid, wts: String(timestampSeconds) };
}

/**
 * Signs params with WBI and returns the full URL (mirroring utils.getWbiResult).
 */
export async function getWbiResult(baseUrl, params, getHeadersFn, fetcher = fetch) {
  const mixinKey = await getWbiMixinKey(getHeadersFn, fetcher);
  const { w_rid, wts } = signWbiParams(params, mixinKey);
  const signedParams = {
    ...params,
    w_rid,
    wts,
  };
  return {
    url: `${baseUrl}?${createQueryString(signedParams)}`,
    w_rid,
    wts,
  };
}

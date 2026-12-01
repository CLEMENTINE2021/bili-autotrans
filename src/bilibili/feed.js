import { buildBiliLocaleJson, resolveTargetLanguage } from '../../public/langDetect.js';
import {
  fetchWithTimeout,
  getHeaders,
  getRiskCheckedJson,
  resetVisitorSession,
  RiskControlError,
  WWW_REFERER,
} from './cookies.js';
import { av2bv, getWbiResult, resetWbiKeyCache } from './wbi.js';

export const RECOMMENDED_VIDEOS_URL =
  'https://api.bilibili.com/x/web-interface/index/top/rcmd?fresh_type=3';
export const WBI_RECOMMENDED_VIDEOS_URL =
  'https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd';
export const TOP_100_URL = 'https://api.bilibili.com/x/web-interface/ranking/v2';
export const RELATED_VIDEOS_URL =
  'https://api.bilibili.com/x/web-interface/archive/related?bvid=';

function normalizeHttps(url) {
  if (!url) return '';
  return String(url).replace(/^http:\/\//i, 'https://');
}

function resolveItemBvid(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(item.bvid)) {
    return item.bvid;
  }
  if (typeof item.uri === 'string') {
    const match = item.uri.match(/\/(BV[0-9A-Za-z]{10})(?:[/?#]|$)/);
    if (match) return match[1];
  }
  const numericId = item.aid ?? (item.goto === 'av' ? item.id : null);
  if (numericId && Number(numericId) > 0) {
    return av2bv(Number(numericId));
  }
  return '';
}

/**
 * Normalizes items from Bilibili's rcmd, ranking/v2, and archive/related APIs.
 * Mirrors BilibiliRecommendedVideosInfoItemExtractor, BilibiliTrendingInfoItemExtractor,
 * and BilibiliRelatedInfoItemExtractor.
 */
export function normalizeRecommendationItem(item) {
  const bvid = resolveItemBvid(item);
  if (!bvid) return null;

  const rawTitle = String(item.title || bvid).trim();
  const translatedTitle = String(item.translated_title || '').trim();
  const hasOfficialTranslation = Boolean(translatedTitle && translatedTitle !== rawTitle);

  return {
    bvid,
    url: `https://www.bilibili.com/video/${bvid}?p=1`,
    title: translatedTitle || rawTitle,
    rawTitle,
    hasOfficialTranslation,
    thumbnailUrl: normalizeHttps(item.pic),
    duration: Number(item.duration) || 0,
    viewCount: Number(item.stat?.view) || 0,
    pubdate: Number(item.pubdate) || 0,
    uploader: {
      mid: Number(item.owner?.mid) || 0,
      name: item.owner?.name || 'BiliBili',
      avatarUrl: normalizeHttps(item.owner?.face),
    },
  };
}

export async function fetchWithRiskRetry(urlOrFactory, fetcher, referer = WWW_REFERER) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const targetUrl = typeof urlOrFactory === 'function' ? await urlOrFactory() : urlOrFactory;
      const headers = await getHeaders(referer, fetcher);
      const res = await fetchWithTimeout(fetcher, targetUrl, { headers });
      return { apiUrl: targetUrl, json: await getRiskCheckedJson(res, targetUrl) };
    } catch (err) {
      if (err instanceof RiskControlError && attempt === 0) {
        resetVisitorSession({ regenerateDevice: true });
        resetWbiKeyCache();
        continue;
      }
      throw err;
    }
  }
  return null;
}

/**
 * Fetches PipePipe's Bilibili home feed ("recommended" or "top100"),
 * preferring official translated fields when `lang` maps to a supported Bilibili locale.
 */
export async function fetchFeed(kind = 'recommended', { lang = '', rid = 0, fetcher = fetch } = {}) {
  const normalizedKind = kind === 'top100' ? 'top100' : 'recommended';
  const localeJson = buildBiliLocaleJson(lang);
  const langObj = localeJson ? resolveTargetLanguage(lang) : null;
  const referer = langObj?.biliLocale
    ? `https://www.bilibili.com/${langObj.biliLocale}/`
    : WWW_REFERER;

  let apiUrl = normalizedKind === 'top100' ? TOP_100_URL : RECOMMENDED_VIDEOS_URL;
  let json;

  if (normalizedKind === 'top100') {
    // `rid` picks a partition (0 = whole site); anything that is not a small integer is ignored.
    const partition = /^\d{1,4}$/.test(String(rid)) ? Number(rid) : 0;
    const query = [];
    if (partition > 0) query.push(`rid=${partition}`, 'type=all');
    if (localeJson) query.push(`x-bili-locale-json=${encodeURIComponent(localeJson)}`);
    const targetUrl = query.length > 0 ? `${TOP_100_URL}?${query.join('&')}` : TOP_100_URL;
    const out = await fetchWithRiskRetry(targetUrl, fetcher, referer);
    apiUrl = out.apiUrl;
    json = out.json;
  } else if (localeJson) {
    try {
      const out = await fetchWithRiskRetry(
        async () => {
          const signed = await getWbiResult(
            WBI_RECOMMENDED_VIDEOS_URL,
            { fresh_type: '3', ps: '16', 'x-bili-locale-json': localeJson },
            (u) => getHeaders(u, fetcher),
            fetcher
          );
          return signed.url;
        },
        fetcher,
        referer
      );
      apiUrl = out.apiUrl;
      json = out.json;
    } catch {
      const fallbackOut = await fetchWithRiskRetry(RECOMMENDED_VIDEOS_URL, fetcher, WWW_REFERER);
      apiUrl = fallbackOut.apiUrl;
      json = fallbackOut.json;
    }
  } else {
    const out = await fetchWithRiskRetry(RECOMMENDED_VIDEOS_URL, fetcher, WWW_REFERER);
    apiUrl = out.apiUrl;
    json = out.json;
  }

  if (json?.code !== 0) {
    throw new Error(json?.message || `获取推荐列表失败 (code: ${json?.code})`);
  }

  const rawList =
    normalizedKind === 'top100' ? json?.data?.list || [] : json?.data?.item || [];
  const items = [];
  for (const raw of rawList) {
    const normalized = normalizeRecommendationItem(raw);
    if (normalized) {
      items.push(normalized);
    }
  }
  return {
    kind: normalizedKind,
    officialLang: langObj?.biliLocale || null,
    apiUrl,
    items,
  };
}

/**
 * Fetches related videos for a given bvid (mirrors BillibiliStreamExtractor GET_RELATED_URL).
 */
export async function fetchRelatedVideos(bvid, { lang = '', fetcher = fetch } = {}) {
  const localeJson = buildBiliLocaleJson(lang);
  const langObj = localeJson ? resolveTargetLanguage(lang) : null;
  let url = `${RELATED_VIDEOS_URL}${encodeURIComponent(bvid)}`;
  if (localeJson) {
    url += `&x-bili-locale-json=${encodeURIComponent(localeJson)}`;
  }
  const referer = langObj?.biliLocale
    ? `https://www.bilibili.com/${langObj.biliLocale}/video/${bvid}/`
    : `https://www.bilibili.com/video/${bvid}`;
  const headers = await getHeaders(referer, fetcher);
  const res = await fetchWithTimeout(fetcher, url, { headers });
  const json = await getRiskCheckedJson(res, url);
  if (json?.code !== 0 || !Array.isArray(json?.data)) {
    return [];
  }
  const items = [];
  for (const raw of json.data) {
    const normalized = normalizeRecommendationItem(raw);
    if (normalized) {
      items.push(normalized);
    }
  }
  return items;
}

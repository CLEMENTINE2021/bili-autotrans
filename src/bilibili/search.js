import { WWW_REFERER } from './cookies.js';
import { fetchWithRiskRetry } from './feed.js';
import { formatParamWithPercentSpace } from './wbi.js';
import { buildBiliLocaleJson, resolveTargetLanguage } from '../../public/langDetect.js';

/**
 * Video search, mirroring PipePipe's BilibiliSearchExtractor +
 * BilibiliSearchQueryHandlerFactory (content filter "videos").
 */
export const SEARCH_URL = 'https://api.bilibili.com/x/web-interface/search/type';

// BilibiliFilters sort group ("sortby")
export const SEARCH_ORDERS = ['totalrank', 'click', 'pubdate', 'dm', 'stow'];
// BilibiliFilters duration group: 0 all, 1 <10min, 2 10-30min, 3 30-60min, 4 >60min
export const SEARCH_DURATIONS = ['0', '1', '2', '3', '4'];

const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function unescapeHtml(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const num = code[1].toLowerCase() === 'x'
        ? Number.parseInt(code.slice(2), 16)
        : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(num) && num > 0 ? String.fromCodePoint(num) : match;
    }
    return HTML_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** Port of utils.getDurationFromString ("SS", "MM:SS" or "HH:MM:SS"). */
export function parseDurationString(value) {
  const parts = String(value ?? '').split(':').map((p) => Number.parseInt(p, 10) || 0);
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function toHttps(url) {
  const s = String(url || '');
  if (s.startsWith('//')) return `https:${s}`;
  return s.replace(/^http:\/\//i, 'https://');
}

/** Mirrors BilibiliStreamInfoItemExtractor for search results of type "video". */
export function normalizeSearchItem(item) {
  if (!item || item.type !== 'video') return null;
  const bvid = typeof item.bvid === 'string' ? item.bvid : '';
  if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return null;
  const title = unescapeHtml(String(item.title || '').replace(/<\/?em[^>]*>/gi, '')).trim() || bvid;
  return {
    bvid,
    url: `https://www.bilibili.com/video/${bvid}?p=1`,
    title,
    rawTitle: title,
    hasOfficialTranslation: false,
    thumbnailUrl: toHttps(item.pic),
    duration: parseDurationString(item.duration),
    viewCount: Number(item.play) || 0,
    pubdate: Number(item.pubdate) || 0,
    uploader: {
      mid: Number(item.mid) || 0,
      name: unescapeHtml(item.author || '') || 'BiliBili',
      avatarUrl: toHttps(item.upic),
    },
  };
}

export function buildSearchUrl(keyword, { page = 1, order = 'totalrank', duration = '0', lang = '' } = {}) {
  const safeOrder = SEARCH_ORDERS.includes(order) ? order : 'totalrank';
  const safeDuration = SEARCH_DURATIONS.includes(String(duration)) ? String(duration) : '0';
  const safePage = Math.max(1, Math.min(50, Number.parseInt(page, 10) || 1));
  // Ask for the site's own translation of the target language (like the English site does), if there is one.
  const localeJson = buildBiliLocaleJson(lang);
  const localeParam = localeJson ? `&x-bili-locale-json=${encodeURIComponent(localeJson)}` : '';
  return (
    `${SEARCH_URL}?search_type=video&order=${safeOrder}&duration=${safeDuration}` +
    `&keyword=${formatParamWithPercentSpace(keyword)}&page=${safePage}${localeParam}`
  );
}

export async function searchVideos(keyword, { page = 1, order, duration, lang = '', fetcher = fetch } = {}) {
  const query = String(keyword || '').trim();
  if (!query) {
    throw new Error('请输入搜索关键词');
  }
  if (query.length > 100) {
    throw new Error('搜索关键词过长');
  }

  const url = buildSearchUrl(query, { page, order, duration, lang });
  const biliLocale = buildBiliLocaleJson(lang) ? resolveTargetLanguage(lang)?.biliLocale : '';
  const referer = biliLocale ? `https://www.bilibili.com/${biliLocale}/` : WWW_REFERER;
  const { json } = await fetchWithRiskRetry(url, fetcher, referer);
  if (json?.code !== 0) {
    throw new Error(json?.message || `搜索失败 (code: ${json?.code})`);
  }

  const data = json.data || {};
  const items = [];
  for (const raw of Array.isArray(data.result) ? data.result : []) {
    const normalized = normalizeSearchItem(raw);
    if (normalized) items.push(normalized);
  }
  const currentPage = Number(data.page) || Number.parseInt(page, 10) || 1;
  const numPages = Number(data.numPages) || 0;
  return {
    keyword: query,
    page: currentPage,
    numPages,
    numResults: Number(data.numResults) || items.length,
    hasMore: items.length > 0 && currentPage < Math.min(numPages, 50),
    items,
  };
}

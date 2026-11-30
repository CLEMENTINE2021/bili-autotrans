import { buildBiliLocaleJson, resolveTargetLanguage } from '../../public/langDetect.js';
import {
  fetchWithTimeout,
  getHeaders,
  getRiskCheckedJson,
  getUserAgentHeaders,
  WWW_REFERER,
} from './cookies.js';
import { unescapeXmlText } from './danmaku.js';
import { bv2av, getWbiResult } from './wbi.js';

export const FETCH_COMMENTS_URL = 'https://api.bilibili.com/x/v2/reply/wbi/main';
export const COMMENT_REPLIES_URL =
  'https://api.bilibili.com/x/v2/reply/reply?type=1&ps=10&web_location=333.788&oid=';

function normalizeHttps(url) {
  if (!url) return '';
  return String(url).replace(/^http:\/\//i, 'https://');
}

function extractCommentEmotes(data = {}) {
  const rawSources = [data.content?.emote, data.translated_content?.emote];
  const emotes = {};
  for (const src of rawSources) {
    if (!src || typeof src !== 'object') continue;
    for (const [rawKey, entry] of Object.entries(src)) {
      if (!entry || typeof entry !== 'object') continue;
      const token = String(entry.text || rawKey || '').trim();
      const url = normalizeHttps(entry.gif_url || entry.url);
      if (!token || !/^https:\/\//i.test(url)) continue;
      emotes[token] = {
        url,
        size: Number(entry.meta?.size) === 2 ? 2 : 1,
        title: String(entry.jump_title || token).trim(),
      };
    }
  }
  return emotes;
}

function buildCommentText(content = {}) {
  let text = unescapeXmlText(content.message || '');
  try {
    if (text.endsWith('...') && content.jump_url && typeof content.jump_url === 'object') {
      const httpsKey = Object.keys(content.jump_url).find((k) => k.startsWith('https://'));
      if (httpsKey) {
        text += `\n\n${httpsKey}`;
      }
    }
  } catch {
    // ignore jump_url parse errors
  }
  return text;
}

/**
 * Normalizes a Bilibili reply object (mirrors BilibiliCommentsInfoItemExtractor.java).
 */
export function normalizeCommentItem(data, isTopOverride = false) {
  if (!data || typeof data !== 'object') return null;

  const pictures = Array.isArray(data.content?.pictures)
    ? data.content.pictures
        .map((pic) => ({
          src: normalizeHttps(pic.img_src),
          width: Number(pic.img_width) || 0,
          height: Number(pic.img_height) || 0,
        }))
        .filter((p) => Boolean(p.src))
    : [];

  const rpid = data.rpid_str || String(data.rpid || '');
  const root = Number(data.root) || 0;
  const parent = Number(data.parent) || 0;
  const numericRpid = Number(data.rpid) || 0;
  const hasSubReplies =
    (Array.isArray(data.replies) && data.replies.length > 0 && !(root === parent && root === numericRpid)) ||
    (Number(data.rcount) || 0) > 0;

  const originalText = buildCommentText(data.content);
  const officialText = data.translated_content?.message
    ? buildCommentText({ ...data.content, ...data.translated_content })
    : '';
  const hasOfficialTranslation = Boolean(officialText && officialText !== originalText);

  return {
    rpid,
    oid: Number(data.oid) || 0,
    isTop: Boolean(isTopOverride || data.isTop),
    isHeartedByUploader: Boolean(data.up_action?.like),
    likeCount: Number(data.like) || 0,
    replyCount: Number(data.rcount) || 0,
    ctime: Number(data.ctime) || 0,
    text: officialText || originalText,
    originalText,
    hasOfficialTranslation,
    emotes: extractCommentEmotes(data),
    pictures,
    hasReplies: hasSubReplies,
    author: {
      mid: Number(data.mid) || 0,
      name: data.member?.uname || 'BiliBili',
      avatarUrl: normalizeHttps(data.member?.avatar),
      level: Number(data.member?.level_info?.current_level) || 0,
    },
  };
}

/**
 * Fetches main comments page using WBI signing without visitor Cookie
 * (sending buvid3 causes Bilibili to cap anonymous results to 3 replies;
 * mirrors BilibiliCommentExtractor.java L42 + commit 9e1219c sorting).
 */
export async function fetchComments({
  aid,
  bvid,
  sort = 'top',
  offset = '',
  lang = '',
  fetcher = fetch,
}) {
  const numericAid = Number(aid) || (bvid ? bv2av(bvid) : 0);
  if (!(numericAid > 0)) {
    throw new Error('缺少有效的视频 aid');
  }

  const localeJson = buildBiliLocaleJson(lang);
  const langObj = localeJson ? resolveTargetLanguage(lang) : null;
  const mode = sort === 'newest' ? '2' : '3';
  const params = {
    oid: String(numericAid),
    type: '1',
    mode,
    pagination_str: JSON.stringify({ offset: String(offset || '') }),
    plat: '1',
    web_location: '1315875',
  };
  if (localeJson) {
    params['x-bili-locale-json'] = localeJson;
  }

  const signed = await getWbiResult(
    FETCH_COMMENTS_URL,
    params,
    (u) => getHeaders(u, fetcher),
    fetcher
  );

  // Deliberately omit Cookie header to avoid Bilibili's 3-reply guest cap
  const refererPrefix = langObj?.biliLocale
    ? `https://www.bilibili.com/${langObj.biliLocale}/video/${bvid}/`
    : bvid
      ? `https://www.bilibili.com/video/${bvid}`
      : WWW_REFERER;
  const headers = getUserAgentHeaders(refererPrefix);
  const res = await fetchWithTimeout(fetcher, signed.url, { headers });
  const json = await getRiskCheckedJson(res, signed.url);
  if (json.code !== 0) {
    throw new Error(json.message || `获取评论失败 (code: ${json.code})`);
  }

  const data = json.data || {};
  const items = [];
  if (!offset && Array.isArray(data.top_replies)) {
    for (const top of data.top_replies) {
      const normalized = normalizeCommentItem(top, true);
      if (normalized) items.push(normalized);
    }
  }
  if (Array.isArray(data.replies)) {
    for (const reply of data.replies) {
      const normalized = normalizeCommentItem(reply, false);
      if (normalized) items.push(normalized);
    }
  }

  const cursor = data.cursor || {};
  const isEnd = Boolean(cursor.is_end) || items.length === 0;
  const nextOffset = isEnd ? '' : cursor.pagination_reply?.next_offset || '';

  return {
    items,
    totalCount: Number(cursor.all_count) || 0,
    isEnd: isEnd || !nextOffset,
    nextOffset,
    sort: sort === 'newest' ? 'newest' : 'top',
  };
}

/**
 * Fetches sub-replies for a root comment.
 * Mirrors BilibiliCommentExtractor + BilibiliCommentsLinkHandlerFactory (pn placed last).
 */
export async function fetchCommentReplies({ oid, root, pn = 1, lang = '', fetcher = fetch }) {
  const numericOid = Number(oid);
  const pageNum = Math.max(1, Number.parseInt(String(pn), 10) || 1);
  if (!(numericOid > 0) || !root) {
    throw new Error('无效的评论回复参数');
  }

  const localeJson = buildBiliLocaleJson(lang);
  let url = `https://api.bilibili.com/x/v2/reply/reply?type=1&ps=10&web_location=333.788&oid=${numericOid}&root=${encodeURIComponent(String(root))}`;
  if (localeJson) {
    url += `&x-bili-locale-json=${encodeURIComponent(localeJson)}`;
  }
  url += `&pn=${pageNum}`;
  const headers = getUserAgentHeaders(WWW_REFERER);
  const res = await fetchWithTimeout(fetcher, url, { headers });
  const json = await getRiskCheckedJson(res, url);
  if (json.code !== 0) {
    throw new Error(json.message || `获取楼中楼回复失败 (code: ${json.code})`);
  }

  const rawReplies = Array.isArray(json.data?.replies) ? json.data.replies : [];
  const items = rawReplies.map((r) => normalizeCommentItem(r, false)).filter(Boolean);
  const totalCount = Number(json.data?.page?.count) || 0;
  const hasMore =
    items.length > 0 &&
    !(items.length < 9 && pageNum === 1) &&
    (totalCount > 0 ? pageNum * 10 < totalCount : true);

  return {
    items,
    pn: pageNum,
    totalCount,
    hasMore,
  };
}

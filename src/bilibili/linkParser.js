import { fetchWithTimeout } from './cookies.js';
import { av2bv } from './wbi.js';

const B23_HOST_RE = /(^|\.)b23\.tv$/i;
const BILIBILI_HOST_RE = /(^|\.)bilibili\.com$/i;

/**
 * Resolves b23.tv short links without following into unrelated domains.
 */
async function resolveShortUrl(rawUrl, fetcher = fetch, maxHops = 5) {
  let current = rawUrl;
  for (let i = 0; i < maxHops; i++) {
    const parsed = new URL(current);
    if (!B23_HOST_RE.test(parsed.hostname)) {
      return current;
    }
    const res = await fetchWithTimeout(fetcher, current, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
      },
    });
    const location = res.headers.get('location');
    if (!location) {
      throw new Error('无法解析 b23.tv 短链接跳转目标');
    }
    current = new URL(location, current).toString();
  }
  throw new Error('b23.tv 短链接跳转次数过多');
}

/**
 * Parses BV/AV IDs, full bilibili.com/video/* URLs, or b23.tv short URLs.
 * Mirrors BilibiliStreamLinkHandlerFactory.java.
 */
export async function parseVideoInput(input, overridePage = null, fetcher = fetch) {
  const trimmed = String(input || '').trim();
  if (!trimmed) {
    throw new Error('请输入 B 站视频链接、BV 号或 AV 号');
  }

  // Bare BV ID (optionally with ?p=...)
  const bareBvMatch = trimmed.match(/^(BV[0-9A-Za-z]{10})(?:[/?#].*)?$/);
  if (bareBvMatch) {
    const fakeUrl = new URL(`https://www.bilibili.com/video/${trimmed}`);
    const pageNumber = parsePositiveInt(overridePage ?? fakeUrl.searchParams.get('p'), 1);
    const timestamp = parseNonNegativeInt(fakeUrl.searchParams.get('t'), 0);
    return {
      bvid: bareBvMatch[1],
      pageNumber,
      timestamp,
      originalUrl: `https://www.bilibili.com/video/${bareBvMatch[1]}/?p=${pageNumber}`,
    };
  }

  // Bare AV ID (e.g. av170001)
  const bareAvMatch = trimmed.match(/^av(\d+)(?:[/?#].*)?$/i);
  if (bareAvMatch) {
    const bvid = av2bv(bareAvMatch[1]);
    const fakeUrl = new URL(`https://www.bilibili.com/video/${trimmed}`);
    const pageNumber = parsePositiveInt(overridePage ?? fakeUrl.searchParams.get('p'), 1);
    const timestamp = parseNonNegativeInt(fakeUrl.searchParams.get('t'), 0);
    return {
      bvid,
      pageNumber,
      timestamp,
      originalUrl: `https://www.bilibili.com/video/${bvid}/?p=${pageNumber}`,
    };
  }

  let normalizedUrl = trimmed;
  if (/^(www\.|m\.)?bilibili\.com\//i.test(normalizedUrl) || /^b23\.tv\//i.test(normalizedUrl)) {
    normalizedUrl = `https://${normalizedUrl}`;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(normalizedUrl);
  } catch {
    throw new Error('无法识别的输入格式，请输入有效的 B 站视频链接或 BV/AV 号');
  }

  if (B23_HOST_RE.test(parsedUrl.hostname)) {
    const resolved = await resolveShortUrl(parsedUrl.toString(), fetcher);
    parsedUrl = new URL(resolved);
  }

  if (!BILIBILI_HOST_RE.test(parsedUrl.hostname)) {
    throw new Error(`不支持的域名: ${parsedUrl.hostname}`);
  }

  if (parsedUrl.hostname.startsWith('live.')) {
    throw new Error('当前独立播放器聚焦 B 站投稿视频（UGC）机制，暂不支持直播间链接');
  }
  if (parsedUrl.pathname.includes('/bangumi/play/')) {
    throw new Error('当前独立播放器聚焦投稿视频（UGC）免登录高清机制，番剧/影视接口不支持 try_look=1');
  }

  const pParam = overridePage ?? parsedUrl.searchParams.get('p');
  const pageNumber = parsePositiveInt(pParam, 1);
  const timestamp = parseNonNegativeInt(parsedUrl.searchParams.get('t'), 0);

  let bvid = null;
  const bvPathMatch = parsedUrl.pathname.match(/\/(BV[0-9A-Za-z]{10})(?:\/|$)/);
  if (bvPathMatch) {
    bvid = bvPathMatch[1];
  } else if (parsedUrl.searchParams.get('bvid')) {
    const qBv = parsedUrl.searchParams.get('bvid');
    if (/^BV[0-9A-Za-z]{10}$/.test(qBv)) {
      bvid = qBv;
    }
  } else {
    const avPathMatch = parsedUrl.pathname.match(/\/av(\d+)(?:\/|$)/i);
    const aidParam = avPathMatch ? avPathMatch[1] : parsedUrl.searchParams.get('aid');
    if (aidParam && /^\d+$/.test(aidParam)) {
      bvid = av2bv(aidParam);
    }
  }

  if (!bvid) {
    throw new Error('未能从链接中解析出 BV 或 AV 号');
  }

  return {
    bvid,
    pageNumber,
    timestamp,
    originalUrl: `https://www.bilibili.com/video/${bvid}/?p=${pageNumber}`,
  };
}

function parsePositiveInt(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number.parseInt(String(value), 10);
  if (!Number.isFinite(num) || num < 1) {
    throw new Error(`无效的分 P 参数: ${value}`);
  }
  return num;
}

function parseNonNegativeInt(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number.parseInt(String(value), 10);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

/**
 * Selects the requested page from Bilibili view metadata (mirrors BilibiliStreamPageParser.java).
 */
export function selectPageFromView(watch, pageNumber = 1) {
  const pages = watch?.pages;
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error('BiliBili video has no pages');
  }
  if (pageNumber < 1 || pageNumber > pages.length) {
    throw new Error(`分 P 编号超出范围: P${pageNumber}（共 ${pages.length} P）`);
  }
  return pages[pageNumber - 1];
}

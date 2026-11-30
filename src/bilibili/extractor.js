import { buildBiliLocaleJson, resolveTargetLanguage } from '../../public/langDetect.js';
import {
  fetchWithTimeout,
  getHeaders,
  getRiskCheckedJson,
  getVisitorSessionSummary,
  normalizeCookieInput,
  resetVisitorSession,
  RiskControlError,
  WWW_REFERER,
} from './cookies.js';
import { getDmImgParams, requireRandomDevice } from './deviceForger.js';
import { fetchRelatedVideos } from './feed.js';
import { parseVideoInput, selectPageFromView } from './linkParser.js';
import { bv2av, getWbiResult, resetWbiKeyCache } from './wbi.js';

export const FREE_VIDEO_BASE_URL = 'https://api.bilibili.com/x/player/wbi/playurl';
export const VIEW_API_BASE_URL = 'https://api.bilibili.com/x/web-interface/wbi/view';

const RESOLUTION_MAP = new Map([
  [127, '8K 超高清'],
  [126, '杜比视界'],
  [125, 'HDR 真彩色'],
  [120, '4K 超清'],
  [116, '1080P60 高帧率'],
  [112, '1080P+ 高码率'],
  [80, '1080P 高清'],
  [74, '720P60 高帧率'],
  [64, '720P 高清'],
  [32, '480P 清晰'],
  [16, '360P 流畅'],
  [6, '240P 极速'],
]);

const BITRATE_MAP = new Map([
  [30216, '64K'],
  [30232, '132K'],
  [30280, '192K'],
  [30250, '杜比全景声'],
  [30255, '杜比全景声'],
  [30251, 'Hi-Res无损'],
]);

export function getResolutionLabel(code) {
  return RESOLUTION_MAP.get(Number(code)) || `未知清晰度 (${code})`;
}

export function getBitrateLabel(code) {
  return BITRATE_MAP.get(Number(code)) || `未知音质 (${code})`;
}

/**
 * Mirrors BilibiliService.isMcdnUrl: filters PCDN/M-CDN nodes that break HEAD/Range or have short signatures.
 */
export function isMcdnUrl(url) {
  if (!url) return false;
  return url.includes('mcdn.bilivideo') || url.includes('mountaintoys') || url.includes('os=mcdn');
}

/**
 * Mirrors BilibiliService.pickStableStreamUrl and also returns ordered fallback candidates.
 */
export function selectCandidateUrls(primary, backupUrls = []) {
  const all = [primary, ...(Array.isArray(backupUrls) ? backupUrls : [])].filter(
    (u) => typeof u === 'string' && u.length > 0
  );
  const unique = [...new Set(all)];
  const stable = unique.filter((u) => !isMcdnUrl(u));
  const mcdn = unique.filter((u) => isMcdnUrl(u));
  const ordered = [...stable, ...mcdn];
  return {
    selectedUrl: ordered[0] || '',
    candidateUrls: ordered,
    selectedIsMcdn: ordered[0] ? isMcdnUrl(ordered[0]) : false,
  };
}

export function parseRangeString(range) {
  if (!range || !String(range).includes('-')) return null;
  const [startStr, endStr] = String(range).split('-');
  const start = Number.parseInt(startStr, 10);
  const end = Number.parseInt(endStr, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return [start, end];
}

export function parseFps(frameRate) {
  if (!frameRate) return { fps: 0, mpdFrameRate: '' };
  const raw = String(frameRate).trim();
  if (raw.includes('/')) {
    const [numStr, denStr] = raw.split('/');
    const num = Number.parseFloat(numStr);
    const den = Number.parseFloat(denStr);
    if (num > 0 && den > 0) {
      const val = Math.round(num / den);
      const isCleanFraction = /^\d+\/\d+$/.test(raw);
      return { fps: val, mpdFrameRate: isCleanFraction ? raw : String(val) };
    }
    return { fps: 0, mpdFrameRate: '' };
  }
  const num = Number.parseFloat(raw);
  if (!Number.isFinite(num) || num <= 0) return { fps: 0, mpdFrameRate: '' };
  const rounded = Math.round(num);
  return { fps: rounded, mpdFrameRate: String(rounded) };
}

export function codecFamilyOf(codec) {
  if (!codec) return 'unknown';
  const c = String(codec).toLowerCase();
  if (c.startsWith('av01')) return 'av1';
  if (c.startsWith('hev1') || c.startsWith('hvc1')) return 'hevc';
  if (c.startsWith('avc')) return 'avc';
  if (c.startsWith('vp09') || c.startsWith('vp9')) return 'vp9';
  return c.split('.')[0];
}

function normalizeImageUrl(url) {
  if (!url) return '';
  return String(url).replace(/^http:\/\//i, 'https://');
}

function normalizeVideoStreams(rawVideos = []) {
  return rawVideos
    .map((item, idx) => {
      const code = Number(item.id);
      const primary = item.baseUrl || item.base_url || '';
      const backups = item.backupUrl?.length ? item.backupUrl : item.backup_url || [];
      const { selectedUrl, candidateUrls, selectedIsMcdn } = selectCandidateUrls(primary, backups);
      const initRange = parseRangeString(item.SegmentBase?.Initialization);
      const indexRange = parseRangeString(item.SegmentBase?.indexRange);
      const { fps, mpdFrameRate } = parseFps(item.frameRate || item.frame_rate);
      const codecs = item.codecs || '';
      let cdnHost = '';
      try {
        cdnHost = selectedUrl ? new URL(selectedUrl).hostname : '';
      } catch {
        cdnHost = '';
      }
      return {
        index: idx,
        id: code,
        resolution: getResolutionLabel(code),
        codec: codecs,
        codecFamily: codecFamilyOf(codecs),
        mimeType: item.mimeType || item.mime_type || 'video/mp4',
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        fps,
        mpdFrameRate,
        bandwidth: Number(item.bandwidth) || 0,
        initRange,
        indexRange,
        url: selectedUrl,
        candidateUrls,
        isMcdn: selectedIsMcdn,
        cdnHost,
      };
    })
    .filter((s) => Boolean(s.url));
}

function normalizeAudioStreams(dash = {}) {
  const list = [...(Array.isArray(dash.audio) ? dash.audio : [])];
  if (Array.isArray(dash.dolby?.audio) && dash.dolby.audio.length > 0) {
    list.unshift(...dash.dolby.audio);
  }
  if (dash.flac?.audio && Object.keys(dash.flac.audio).length > 0) {
    list.unshift(dash.flac.audio);
  }

  return list
    .map((item, idx) => {
      const code = Number(item.id);
      const primary = item.baseUrl || item.base_url || '';
      const backups = item.backupUrl?.length ? item.backupUrl : item.backup_url || [];
      const { selectedUrl, candidateUrls, selectedIsMcdn } = selectCandidateUrls(primary, backups);
      const initRange = parseRangeString(item.SegmentBase?.Initialization);
      const indexRange = parseRangeString(item.SegmentBase?.indexRange);
      const rawCodecs = item.codecs || 'mp4a.40.2';
      // Ensure MSE-friendly AAC codec string if Bilibili only says "mp4a"
      const codec = rawCodecs === 'mp4a' ? 'mp4a.40.2' : rawCodecs;
      const bandwidth = Number(item.bandwidth) || 0;
      let cdnHost = '';
      try {
        cdnHost = selectedUrl ? new URL(selectedUrl).hostname : '';
      } catch {
        cdnHost = '';
      }
      return {
        index: idx,
        id: code,
        quality: getBitrateLabel(code),
        codec,
        mimeType: item.mimeType || item.mime_type || 'audio/mp4',
        bandwidth,
        averageBitrate: Math.round(bandwidth / 1000),
        initRange,
        indexRange,
        url: selectedUrl,
        candidateUrls,
        isMcdn: selectedIsMcdn,
        cdnHost,
      };
    })
    .filter((s) => Boolean(s.url));
}

async function fetchViewMetadata(bvid, originalUrl, lang, fetcher) {
  const localeJson = buildBiliLocaleJson(lang);
  const langObj = localeJson ? resolveTargetLanguage(lang) : null;
  const referer = langObj?.biliLocale
    ? `https://www.bilibili.com/${langObj.biliLocale}/video/${bvid}/`
    : originalUrl;
  const headers = await getHeaders(referer, fetcher);
  let metadataUrl = `${VIEW_API_BASE_URL}?bvid=${encodeURIComponent(bvid)}`;
  if (localeJson) {
    metadataUrl += `&x-bili-locale-json=${encodeURIComponent(localeJson)}`;
  }
  const res = await fetchWithTimeout(fetcher, metadataUrl, { headers });
  const json = await getRiskCheckedJson(res, metadataUrl);
  if (json.code !== 0 || !json.data) {
    throw new Error(json.message || `无法获取视频信息 (code: ${json.code})`);
  }
  return json.data;
}

async function fetchPlayUrlData({ bvid, aid, cid, originalUrl, cookie, fetcher }) {
  const params = {
    avid: String(aid),
    bvid,
    cid: String(cid),
    qn: '120',
    fnver: '0',
    fnval: '4048',
    fourk: '1',
  };

  const normalizedCookie = normalizeCookieInput(cookie);
  const hasCustomCookie = Boolean(normalizedCookie);
  if (!hasCustomCookie) {
    // PipePipe's key mechanism for unauthenticated 720P/1080P playback
    params.try_look = '1';
  }
  params.web_location = '1315873';
  Object.assign(params, getDmImgParams(requireRandomDevice()));

  const signed = await getWbiResult(
    FREE_VIDEO_BASE_URL,
    params,
    (u) => getHeaders(u, fetcher, normalizedCookie),
    fetcher
  );

  const headers = await getHeaders(originalUrl, fetcher, normalizedCookie);

  const res = await fetchWithTimeout(fetcher, signed.url, { headers });
  const playData = await getRiskCheckedJson(res, signed.url);

  if (playData.code !== 0) {
    const msg = playData.message || `playurl 错误 (code: ${playData.code})`;
    throw new Error(msg);
  }
  return { playData, signed, hasCustomCookie };
}

function normalizeWatchMetadata(watch, selectedPage, bvid, lang) {
  const langObj = buildBiliLocaleJson(lang) ? resolveTargetLanguage(lang) : null;
  const pages = (watch.pages || []).map((p) => {
    const rawPart = p.part || `P${p.page}`;
    const trPart = String(p.translated_part || '').trim();
    return {
      page: Number(p.page),
      cid: Number(p.cid),
      part: trPart || rawPart,
      rawPart,
      hasOfficialTranslation: Boolean(trPart && trPart !== rawPart),
      duration: Number(p.duration) || 0,
    };
  });
  const displayTitle = String(watch.translated_title || watch.title || bvid).trim();
  const displayDesc = String(watch.translated_desc || watch.desc || '').trim();
  const selectedPartRaw = selectedPage.part || `P${selectedPage.page}`;
  const selectedPartTr = String(selectedPage.translated_part || '').trim();
  return {
    title: displayTitle,
    hasOfficialTitleTranslation: Boolean(watch.translated_title),
    partTitle: pages.length > 1 ? selectedPartTr || selectedPartRaw : '',
    description: displayDesc,
    officialLang: langObj?.biliLocale || null,
    pages,
  };
}

/**
 * Fetches localized video metadata & related items without re-extracting media streams.
 */
export async function extractLocalizedMetadata({ bvid, page = 1, lang = '', fetcher = fetch }) {
  const originalUrl = `https://www.bilibili.com/video/${bvid}/?p=${page}`;
  let watch = null;
  let relatedVideos = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const relatedPromise = fetchRelatedVideos(bvid, { lang, fetcher }).catch(() => []);
      watch = await fetchViewMetadata(bvid, originalUrl, lang, fetcher);
      relatedVideos = await relatedPromise;
      break;
    } catch (err) {
      if (err instanceof RiskControlError && attempt === 0) {
        resetVisitorSession({ regenerateDevice: true });
        resetWbiKeyCache();
        continue;
      }
      throw err;
    }
  }
  const selectedPage = selectPageFromView(watch, page);
  return {
    ...normalizeWatchMetadata(watch, selectedPage, bvid, lang),
    relatedVideos,
  };
}

/**
 * Extracts video metadata & playable streams replicating PipePipeExtractor's Bilibili UGC logic.
 */
export async function extractBilibiliVideo(
  input,
  { page = null, cookie = '', lang = '', fetcher = fetch } = {}
) {
  const parsed = await parseVideoInput(input, page, fetcher);
  const langObj = resolveTargetLanguage(lang);

  let watch;
  let playResult;
  let relatedVideos = [];
  let retriedAfterRiskReset = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      watch = await fetchViewMetadata(parsed.bvid, parsed.originalUrl, lang, fetcher);
      const selectedPage = selectPageFromView(watch, parsed.pageNumber);
      const cid = Number(selectedPage.cid);
      const aid = Number(watch.aid) || bv2av(parsed.bvid);
      const relatedPromise = fetchRelatedVideos(parsed.bvid, { lang, fetcher }).catch(() => []);
      playResult = await fetchPlayUrlData({
        bvid: parsed.bvid,
        aid,
        cid,
        originalUrl: parsed.originalUrl,
        cookie,
        fetcher,
      });
      relatedVideos = await relatedPromise;
      break;
    } catch (err) {
      if (err instanceof RiskControlError && !retriedAfterRiskReset) {
        retriedAfterRiskReset = true;
        resetVisitorSession({ regenerateDevice: true });
        resetWbiKeyCache();
        continue;
      }
      throw err;
    }
  }

  const selectedPage = selectPageFromView(watch, parsed.pageNumber);
  const dataParent = playResult.playData.data || {};
  const dash = dataParent.dash;

  if (!dash || Object.keys(dash).length === 0) {
    if (dataParent.v_voucher) {
      throw new RiskControlError('BiliBili 返回验证码凭证 v_voucher', playResult.signed.url);
    }
    const durl = Array.isArray(dataParent.durl) ? dataParent.durl : [];
    if (durl.length === 0) {
      throw new Error('未能获取到可播放的视频流（可能是付费/充电专属或受限视频）');
    }
  }

  const videoStreams = dash ? normalizeVideoStreams(dash.video || []) : [];
  const audioStreams = dash ? normalizeAudioStreams(dash) : [];
  const durlStreams =
    !dash && Array.isArray(dataParent.durl)
      ? dataParent.durl
          .map((item, idx) => {
            const backups = item.backup_url || item.backupUrl || [];
            const { selectedUrl, candidateUrls, selectedIsMcdn } = selectCandidateUrls(
              item.url,
              backups
            );
            return {
              index: idx,
              id: Number(dataParent.quality) || 32,
              resolution: getResolutionLabel(Number(dataParent.quality) || 32),
              url: selectedUrl,
              candidateUrls,
              isMcdn: selectedIsMcdn,
              lengthMs: Number(item.length) || 0,
              size: Number(item.size) || 0,
            };
          })
          .filter((d) => Boolean(d.url))
      : [];

  if (videoStreams.length === 0 && durlStreams.length === 0) {
    throw new Error('B 站接口未返回可用视频流');
  }

  const duration = Number(selectedPage.duration) || Number(watch.duration) || 0;
  const localizedMeta = normalizeWatchMetadata(watch, selectedPage, parsed.bvid, lang);

  const maxQualityCode = videoStreams.reduce((max, s) => (s.id > max ? s.id : max), 0);
  const supportFormats = Array.isArray(dataParent.support_formats)
    ? dataParent.support_formats.map((f) => ({
        quality: Number(f.quality),
        description: f.new_description || f.display_desc || getResolutionLabel(f.quality),
        codecs: f.codecs || [],
      }))
    : [];

  return {
    bvid: parsed.bvid,
    aid: Number(watch.aid) || bv2av(parsed.bvid),
    cid: Number(selectedPage.cid),
    pageNumber: Number(selectedPage.page),
    timestamp: parsed.timestamp,
    title: localizedMeta.title,
    hasOfficialTitleTranslation: localizedMeta.hasOfficialTitleTranslation,
    partTitle: localizedMeta.partTitle,
    description: localizedMeta.description,
    officialLang: localizedMeta.officialLang,
    thumbnailUrl: normalizeImageUrl(watch.pic),
    duration,
    pubdate: Number(watch.pubdate) || 0,
    uploader: {
      mid: watch.owner?.mid || 0,
      name: watch.owner?.name || 'BiliBili',
      avatarUrl: normalizeImageUrl(watch.owner?.face),
    },
    stats: {
      view: Number(watch.stat?.view) || 0,
      like: Number(watch.stat?.like) || 0,
      danmaku: Number(watch.stat?.danmaku) || 0,
      reply: Number(watch.stat?.reply) || 0,
      favorite: Number(watch.stat?.favorite) || 0,
      coin: Number(watch.stat?.coin) || 0,
    },
    pages: localizedMeta.pages,
    relatedVideos,
    customCookie: normalizeCookieInput(cookie),
    deliveryMode: dash ? 'dash' : 'progressive',
    videoStreams,
    audioStreams,
    durlStreams,
    mechanism: {
      mode: playResult.hasCustomCookie ? 'cookie' : 'try_look',
      tryLook: !playResult.hasCustomCookie,
      wbiSigned: true,
      wRid: playResult.signed.w_rid,
      wts: playResult.signed.wts,
      maxQualityCode,
      maxResolution: maxQualityCode ? getResolutionLabel(maxQualityCode) : getResolutionLabel(dataParent.quality),
      acceptQuality: dataParent.accept_quality || [],
      supportFormats,
      visitorSession: getVisitorSessionSummary(),
      retriedAfterRiskReset,
    },
  };
}

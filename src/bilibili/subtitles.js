import {
  fetchWithTimeout,
  getHeaders,
  getRiskCheckedJson,
  getUserAgentHeaders,
  normalizeCookieInput,
  resetVisitorSession,
  RiskControlError,
  WWW_REFERER,
} from './cookies.js';
import { getWbiResult, resetWbiKeyCache } from './wbi.js';
import { scoreSubtitleTrackMatch } from '../../public/langDetect.js';

export const PLAYER_V2_URL = 'https://api.bilibili.com/x/player/wbi/v2';

const ALLOWED_SUBTITLE_HOST_RE = /(^|\.)(hdslb\.com|bilibili\.com|bilivideo\.com)$/i;

/**
 * Normalizes protocol-relative Bilibili subtitle CDN URLs and validates trusted domains.
 */
export function normalizeSubtitleUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  const withProto = trimmed.startsWith('//')
    ? `https:${trimmed}`
    : trimmed.startsWith('http://')
      ? `https://${trimmed.slice('http://'.length)}`
      : trimmed;
  let parsed;
  try {
    parsed = new URL(withProto);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_SUBTITLE_HOST_RE.test(parsed.hostname)) {
    return '';
  }
  return parsed.toString();
}

/**
 * Normalizes raw subtitle track metadata returned by `/x/player/wbi/v2`.
 */
export function normalizeSubtitleTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = normalizeSubtitleUrl(raw.subtitle_url);
  if (!url) return null;
  const lan = String(raw.lan || '').trim() || 'zh';
  const aiType = Number(raw.ai_type) || 0;
  const isAi = aiType === 1 || /^ai-/i.test(lan);
  return {
    id: String(raw.id_str || raw.id || lan),
    lan,
    lanDoc: String(raw.lan_doc || lan).trim(),
    aiType,
    isAi,
    url,
  };
}

/**
 * Selects an explicitly requested track, or a native track matching `preferredLang`,
 * falling back to Chinese (and then other available tracks).
 */
export function pickPreferredSubtitleTrack(tracks = [], requestedLan = '', preferredLang = '') {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  const req = String(requestedLan || '').trim().toLowerCase();
  if (req) {
    const exact = tracks.find((t) => t.lan.toLowerCase() === req);
    if (exact) return exact;
  }

  const pref = String(preferredLang || '').trim().toLowerCase();
  const scoreTrack = (t) => {
    if (pref) {
      const prefScore = scoreSubtitleTrackMatch(t, pref);
      if (prefScore > 0) return prefScore;
    }
    const lan = t.lan.toLowerCase();
    if ((lan === 'zh-cn' || lan === 'zh-hans' || lan === 'zh') && !t.isAi) return 100;
    if (lan === 'ai-zh' || ((lan === 'zh-cn' || lan === 'zh') && t.isAi)) return 90;
    if (lan.startsWith('zh') && !t.isAi) return 80;
    if (lan.startsWith('zh')) return 70;
    if (!t.isAi) return 40;
    return 10;
  };

  return [...tracks].sort((a, b) => scoreTrack(b) - scoreTrack(a))[0];
}

/**
 * Parses Bilibili BCC subtitle JSON (`body: [{ from, to, content }]`) into sorted cue objects.
 */
export function parseBccSubtitleJson(json) {
  const rawBody = Array.isArray(json?.body) ? json.body : [];
  const items = [];
  for (let i = 0; i < rawBody.length; i++) {
    const cue = rawBody[i];
    if (!cue) continue;
    const from = Number(cue.from);
    const to = Number(cue.to);
    const content = String(cue.content || '')
      .replace(/\s*\n+\s*/g, ' ')
      .trim();
    if (!content || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      continue;
    }
    items.push({
      index: items.length,
      from,
      to,
      content,
    });
  }
  items.sort((a, b) => a.from - b.from || a.to - b.to);
  return items.map((item, idx) => ({ ...item, index: idx }));
}

/**
 * Fetches CC / AI subtitle metadata and cue content via `/x/player/wbi/v2`.
 * Note: Bilibili often sets `need_login_subtitle: true` and returns empty `subtitles`
 * unless a valid authenticated cookie (`SESSDATA`) is supplied.
 */
export async function fetchVideoSubtitles({
  aid,
  bvid = '',
  cid,
  lan = '',
  preferredLang = '',
  cookie = '',
  fetcher = fetch,
}) {
  const numAid = Number(aid);
  const numCid = Number(cid);
  if (!(numAid > 0) || !(numCid > 0)) {
    throw new Error('无效的视频 aid / cid');
  }

  const normalizedCookie = normalizeCookieInput(cookie);
  const referer = bvid ? `https://www.bilibili.com/video/${bvid}` : WWW_REFERER;
  const params = {
    aid: String(numAid),
    cid: String(numCid),
  };
  if (bvid) {
    params.bvid = String(bvid);
  }

  let playerJson = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const signed = await getWbiResult(
        PLAYER_V2_URL,
        params,
        (u) => getHeaders(u, fetcher, normalizedCookie),
        fetcher
      );
      const headers = await getHeaders(referer, fetcher, normalizedCookie);
      const res = await fetchWithTimeout(fetcher, signed.url, { headers });
      playerJson = await getRiskCheckedJson(res, signed.url);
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

  if (playerJson?.code !== 0) {
    throw new Error(playerJson?.message || `获取字幕信息失败 (code: ${playerJson?.code})`);
  }

  const data = playerJson.data || {};
  const needLogin = Boolean(data.need_login_subtitle);
  const rawTracks = Array.isArray(data.subtitle?.subtitles) ? data.subtitle.subtitles : [];
  const tracks = rawTracks.map(normalizeSubtitleTrack).filter(Boolean);

  if (tracks.length === 0) {
    return {
      needLogin,
      hasCookie: Boolean(normalizedCookie),
      tracks: [],
      selectedLan: null,
      selectedLanDoc: '',
      items: [],
    };
  }

  const selectedTrack = pickPreferredSubtitleTrack(tracks, lan, preferredLang);
  const cdnHeaders = getUserAgentHeaders(referer);
  let bccRes = await fetchWithTimeout(fetcher, selectedTrack.url, { headers: cdnHeaders });
  if (bccRes.status === 403 && normalizedCookie) {
    bccRes = await fetchWithTimeout(fetcher, selectedTrack.url, {
      headers: { ...cdnHeaders, Cookie: normalizedCookie },
    });
  }
  if (!bccRes.ok) {
    throw new Error(`下载字幕文件失败: HTTP ${bccRes.status}`);
  }
  const bccJson = await bccRes.json();
  const items = parseBccSubtitleJson(bccJson);

  return {
    needLogin,
    hasCookie: Boolean(normalizedCookie),
    tracks: tracks.map(({ id, lan: trackLan, lanDoc, aiType, isAi }) => ({
      id,
      lan: trackLan,
      lanDoc,
      aiType,
      isAi,
    })),
    selectedLan: selectedTrack.lan,
    selectedLanDoc: selectedTrack.lanDoc,
    items,
  };
}

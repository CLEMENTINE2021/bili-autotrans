import crypto from 'node:crypto';

import { fetchCommentReplies, fetchComments } from '../../bilibili/comments.js';
import { normalizeCookieInput } from '../../bilibili/cookies.js';
import { fetchVideoDanmaku } from '../../bilibili/danmaku.js';
import { extractLocalizedMetadata } from '../../bilibili/extractor.js';
import { buildDashMpdXml } from '../../bilibili/mpd.js';
import { resolveTargetLanguage } from '../../bilibili/translator.js';
import { HttpError } from '../http.js';
import { handleStreamProxy } from '../streamProxy.js';

/** The subset of an extracted video the browser needs; CDN URLs stay on the server. */
export function sanitizeVideoForClient(data, sessionId) {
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

const BROWSE_LIMIT = { bucket: 'browse', max: 90, windowMs: 60_000 };
const textError = (status, message) => new HttpError(status, message, { format: 'text' });

export function videoRoutes({ sessions, extractVideoFn, fetchSubtitlesFn }) {
  return [
    {
      method: ['GET', 'POST'],
      path: '/api/extract',
      auth: true,
      limit: { bucket: 'extract', max: 30, windowMs: 60_000 },
      async handler(ctx) {
        let inputUrl = ctx.query.get('url');
        let page = ctx.query.get('p');
        let lang = ctx.query.get('lang') || '';
        let cookie = '';
        if (ctx.method === 'POST') {
          const body = await ctx.body();
          inputUrl = body.url ?? inputUrl;
          page = body.page ?? page;
          lang = body.lang ?? lang;
          cookie = body.cookie || '';
        }
        const explicitCookie = normalizeCookieInput(cookie);
        const effectiveCookie = explicitCookie || ctx.auth.getEffectiveCookie('high_res');
        const data = await extractVideoFn(inputUrl, { page, cookie: effectiveCookie, lang });
        data.explicitCookie = explicitCookie;
        data.authSid = ctx.authSid;
        const sessionId = sessions.create(data);
        ctx.json(200, { ok: true, data: sanitizeVideoForClient(data, sessionId) });
      },
    },
    {
      method: 'GET',
      path: '/api/localized-meta',
      async handler(ctx) {
        const session = ctx.session(ctx.query.get('session'));
        const meta = await extractLocalizedMetadata({
          bvid: session.bvid,
          page: session.pageNumber || 1,
          lang: ctx.query.get('lang') || '',
        });
        Object.assign(session, meta);
        ctx.json(200, { ok: true, ...meta });
      },
    },
    {
      method: 'GET',
      path: '/api/danmaku',
      async handler(ctx) {
        const session = ctx.session(ctx.query.get('session'));
        const lang = ctx.query.get('lang') || '';
        if (!(session.danmakuByLang instanceof Map)) session.danmakuByLang = new Map();
        const cacheKey = lang ? resolveTargetLanguage(lang).biliLocale || 'raw' : 'raw';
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
        ctx.json(200, {
          ok: true,
          cid: session.cid,
          officialLang: dmResult.officialLang,
          count: dmResult.items.length,
          items: dmResult.items,
        });
      },
    },
    {
      method: ['GET', 'POST'],
      path: '/api/subtitles',
      auth: true,
      async handler(ctx) {
        let sessionId = ctx.query.get('session') || '';
        let lan = ctx.query.get('lan') || '';
        let preferredLang = ctx.query.get('preferredLang') || '';
        let refresh = ctx.query.get('refresh') === '1';
        let hasCookieUpdate = false;
        let updatedCookie = '';

        if (ctx.method === 'POST') {
          const body = await ctx.body();
          sessionId = String(body.session || sessionId || '').trim();
          lan = String(body.lan ?? lan ?? '').trim();
          preferredLang = String(body.preferredLang ?? preferredLang ?? '').trim();
          refresh = Boolean(body.refresh || refresh);
          if (Object.prototype.hasOwnProperty.call(body, 'cookie')) {
            hasCookieUpdate = true;
            updatedCookie = normalizeCookieInput(body.cookie);
          }
        }

        const session = ctx.session(sessionId);
        if (hasCookieUpdate) {
          session.explicitCookie = updatedCookie;
          session.customCookie = updatedCookie;
          session.subtitlesCache = new Map();
        }
        if (!(session.subtitlesCache instanceof Map)) session.subtitlesCache = new Map();

        const effectiveCookie =
          normalizeCookieInput(session.explicitCookie || '') || ctx.auth.getEffectiveCookie('ai_subtitle');
        const cookieFingerprint = effectiveCookie
          ? crypto.createHash('sha256').update(effectiveCookie).digest('hex').slice(0, 12)
          : 'anon';
        const cacheKey = `${cookieFingerprint}:${lan || `pref:${preferredLang || 'default'}`}`;
        if (!refresh && session.subtitlesCache.has(cacheKey)) {
          ctx.json(200, { ok: true, bvid: session.bvid, cid: session.cid, ...session.subtitlesCache.get(cacheKey) });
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
        ctx.json(200, { ok: true, bvid: session.bvid, cid: session.cid, ...subResult });
      },
    },
    {
      method: 'GET',
      path: '/api/comments',
      limit: BROWSE_LIMIT,
      async handler(ctx) {
        const session = ctx.session(ctx.query.get('session'));
        const result = await fetchComments({
          aid: session.aid,
          bvid: session.bvid,
          sort: ctx.query.get('sort') === 'newest' ? 'newest' : 'top',
          offset: ctx.query.get('offset') || '',
          lang: ctx.query.get('lang') || '',
        });
        ctx.json(200, { ok: true, ...result });
      },
    },
    {
      method: 'GET',
      path: '/api/comment-replies',
      limit: BROWSE_LIMIT,
      async handler(ctx) {
        const session = ctx.session(ctx.query.get('session'));
        const result = await fetchCommentReplies({
          oid: session.aid,
          root: ctx.query.get('root') || '',
          pn: Number.parseInt(ctx.query.get('pn') || '1', 10) || 1,
          lang: ctx.query.get('lang') || '',
        });
        ctx.json(200, { ok: true, ...result });
      },
    },
    {
      method: 'GET',
      path: '/api/mpd',
      async handler(ctx) {
        const sessionId = ctx.query.get('session') || '';
        const session = ctx.session(sessionId, { format: 'text' });
        if (session.deliveryMode !== 'dash') throw textError(400, 'Session is progressive, not DASH');

        const vParam = ctx.query.get('v');
        const aParam = ctx.query.get('a');
        const vIdx = vParam !== null && vParam !== '' ? Number.parseInt(vParam, 10) : 0;
        const videoStream = session.videoStreams[vIdx];
        if (!videoStream) throw textError(404, 'Video stream index not found');

        let audioStream = null;
        let aIdx = -1;
        if (aParam !== 'none' && session.audioStreams.length > 0) {
          aIdx = aParam !== null && aParam !== '' ? Number.parseInt(aParam, 10) : 0;
          audioStream = session.audioStreams[aIdx] || null;
        }

        const streamUrl = (kind, idx) =>
          `${ctx.origin}/api/stream?session=${encodeURIComponent(sessionId)}&kind=${kind}&idx=${idx}`;
        const xml = buildDashMpdXml({
          durationSeconds: session.duration,
          videoStream,
          videoUrl: streamUrl('v', vIdx),
          audioStream,
          audioUrl: audioStream ? streamUrl('a', aIdx) : null,
        });
        ctx.text(200, xml, 'application/dash+xml; charset=utf-8');
      },
    },
    {
      method: ['GET', 'HEAD'],
      path: '/api/stream',
      async handler(ctx) {
        const session = ctx.session(ctx.query.get('session'), { format: 'text' });
        const idx = Number.parseInt(ctx.query.get('idx') || '-1', 10);
        await handleStreamProxy(ctx.req, ctx.res, session, ctx.query.get('kind') || '', idx);
      },
    },
  ];
}

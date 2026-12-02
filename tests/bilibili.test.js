import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
import test from 'node:test';

import zlib from 'node:zlib';

import {
  appendAlignedPcmBytes,
  cleanAsrText,
  createAsrService,
  getAsrModelPaths,
  isAsrModelsDownloaded,
  requireAsrModels,
  measureVisualWeight,
  pickAudioStreamForAsr,
  splitAsrResultIntoCues,
  splitTextByWeight,
} from '../src/bilibili/asr.js';
import { createAppServer } from '../src/server.js';
import {
  DENSITY_PROFILES,
  findNonOverlappingScrollLane,
  hasHorizontalOverlap,
  needsTranslationForTarget,
} from '../public/danmakuRenderer.js';
import {
  buildBilibiliVideoUrl,
  buildBiliLocaleJson,
  getBilibiliUrlLabel,
  looksLikeChineseLeakForJa,
  needsResidualTranslation,
  NON_JIS_SIMPLIFIED_CHARS,
  doesSubtitleTrackMatchLang,
  scoreSubtitleTrackMatch,
} from '../public/langDetect.js';
import {
  buildWebVttContent,
  findActiveSubtitles,
  formatVttTimestamp,
  measureSubtitleWeight,
  pickTimedSegmentAtTime,
  splitCueForTimedDisplay,
  splitTextForDisplaySegments,
  SubtitleRenderer,
} from '../public/subtitleRenderer.js';
import {
  createI18n,
  formatCompactCount,
  formatLanguageOptionLabel,
  interpolate,
} from '../public/i18n.js';
import {
  createAuthManager,
  createAuthSessionStore,
  extractAuthCookiesFromResponse,
  hasSessdataCookie,
  isValidAuthSessionId,
  maskCookieSummary,
} from '../src/bilibili/auth.js';
import { encodeQrMatrix, renderQrSvg } from '../src/bilibili/qrcode.js';
import {
  decryptChromiumValue,
  listBrowserCookieSources,
  readBilibiliCookieCandidates,
} from '../src/bilibili/browserCookies.js';
import crypto from 'node:crypto';
import { createAuthController } from '../public/authUi.js';
import { createCommentsController } from '../public/commentsUi.js';
import { createSubtitleController } from '../public/subtitleUi.js';
import { fetchCommentReplies, fetchComments, normalizeCommentItem } from '../src/bilibili/comments.js';
import {
  decodeDanmakuPayload,
  decodeDmSegProto,
  fetchVideoDanmaku,
  parseDanmakuXml,
} from '../src/bilibili/danmaku.js';
import {
  fetchVideoSubtitles,
  normalizeSubtitleUrl,
  parseBccSubtitleJson,
  pickPreferredSubtitleTrack,
} from '../src/bilibili/subtitles.js';
import {
  buildIndexTranslateMessages,
  cleanTranslation,
  isRunawayTranslation,
  createManagedLlamaRunner,
  createNodeLlamaRunner,
  createOpenAiRunner,
  createTranslator,
  downloadFileWithProgress,
  ensureGgufModel,
  isGgufModelDownloaded,
  needsTranslation,
  requireGgufModel,
  normalizeTranslationKey,
  resolveTargetLanguage,
  splitPreservedSegments,
  TARGET_LANGUAGES,
} from '../src/bilibili/translator.js';
import {
  fetchWithTimeout,
  getDefaultCookies,
  normalizeCookieInput,
  resetVisitorSession,
  RiskControlError,
} from '../src/bilibili/cookies.js';
import {
  encodeToBase64SubString,
  forgeDevice,
  getDmImgParams,
} from '../src/bilibili/deviceForger.js';
import {
  extractBilibiliVideo,
  isMcdnUrl,
  parseFps,
  parseRangeString,
  selectCandidateUrls,
} from '../src/bilibili/extractor.js';
import { normalizeRecommendationItem } from '../src/bilibili/feed.js';
import { parseVideoInput, selectPageFromView } from '../src/bilibili/linkParser.js';
import { buildDashMpdXml } from '../src/bilibili/mpd.js';
import {
  buildSearchUrl,
  normalizeSearchItem,
  parseDurationString,
} from '../src/bilibili/search.js';
import {
  av2bv,
  bv2av,
  formatParamWithPercentSpace,
  getMixinKey,
  getWbiMixinKey,
  resetWbiKeyCache,
  signWbiParams,
} from '../src/bilibili/wbi.js';

test('av2bv and bv2av convert known Bilibili IDs consistently', () => {
  assert.equal(av2bv(170001), 'BV17x411w7KC');
  assert.equal(bv2av('BV17x411w7KC'), 170001);
  assert.equal(bv2av(av2bv(2)), 2);
});

test('DeviceForger generates valid Chromium fingerprint and dm_img params', () => {
  const device = forgeDevice();
  assert.match(device.userAgent, /Windows NT 10\.0; Win64; x64.*Chrome\/13\d\.0\.0\.0/);
  assert.equal(
    device.webGlVersionBase64,
    encodeToBase64SubString(device.webGlVersion)
  );
  const dm = getDmImgParams(device);
  assert.equal(dm.dm_img_list, '[]');
  const inter = JSON.parse(dm.dm_img_inter);
  assert.equal(inter.wh.length, 3);
  assert.equal(inter.of.length, 3);
});

test('WBI mixin key and parameter signing are deterministic', () => {
  const raw =
    '7cd084941338484aae1ad9425b84077c' + '4932caff0ff746eab6f01bf08b70ac45';
  const mixin = getMixinKey(raw);
  assert.equal(mixin.length, 32);
  assert.equal(mixin, 'ea1db124af3c7062474693fa704f4ff8');

  const signed = signWbiParams({ foo: '114', bar: '514', baz: 1919810 }, mixin, 1702204169);
  assert.equal(signed.wts, '1702204169');
  assert.equal(signed.w_rid, '6149fdadf571698ca7e6a567265cd0ee');
  assert.equal(formatParamWithPercentSpace('a b!'), 'a%20b%21');
});

test('linkParser resolves BV, AV, full URLs, short links, and rejects unsupported types', async () => {
  const bareBv = await parseVideoInput('BV17x411w7KC?p=2&t=45');
  assert.equal(bareBv.bvid, 'BV17x411w7KC');
  assert.equal(bareBv.pageNumber, 2);
  assert.equal(bareBv.timestamp, 45);

  const bareAv = await parseVideoInput('av170001');
  assert.equal(bareAv.bvid, 'BV17x411w7KC');
  assert.equal(bareAv.pageNumber, 1);

  const shortRes = await parseVideoInput('https://b23.tv/mock123', null, async () => ({
    headers: new Headers({
      location: 'https://www.bilibili.com/video/BV17x411w7KC?p=3',
    }),
  }));
  assert.equal(shortRes.bvid, 'BV17x411w7KC');
  assert.equal(shortRes.pageNumber, 3);

  await assert.rejects(() => parseVideoInput('https://live.bilibili.com/6'), /直播/);
  await assert.rejects(() => parseVideoInput('https://www.bilibili.com/bangumi/play/ep1'), /番剧/);
});

test('selectPageFromView picks requested page and validates bounds', () => {
  const watch = {
    pages: [
      { page: 1, cid: 111, part: 'Part 1' },
      { page: 2, cid: 222, part: 'Part 2' },
    ],
  };
  assert.equal(selectPageFromView(watch, 2).cid, 222);
  assert.throws(() => selectPageFromView(watch, 3), /超出范围/);
});

test('selectCandidateUrls prefers stable non-MCDN mirrors over PCDN edges', () => {
  const mcdnUrl = 'https://upos-sz-mcdn.bilivideo.cn/foo.m4s?os=mcdn';
  const stableUrl = 'https://upos-sz-mirrorcos.bilivideo.com/foo.m4s';
  assert.equal(isMcdnUrl(mcdnUrl), true);
  assert.equal(isMcdnUrl(stableUrl), false);

  const picked = selectCandidateUrls(mcdnUrl, [mcdnUrl, stableUrl]);
  assert.equal(picked.selectedUrl, stableUrl);
  assert.equal(picked.selectedIsMcdn, false);
  assert.deepEqual(picked.candidateUrls, [stableUrl, mcdnUrl]);

  const fallback = selectCandidateUrls(mcdnUrl, []);
  assert.equal(fallback.selectedUrl, mcdnUrl);
  assert.equal(fallback.selectedIsMcdn, true);
});

test('parseRangeString and parseFps normalize Bilibili DASH metadata', () => {
  assert.deepEqual(parseRangeString('0-942'), [0, 942]);
  assert.equal(parseRangeString('invalid'), null);
  assert.deepEqual(parseFps('30000/1001'), { fps: 30, mpdFrameRate: '30000/1001' });
  assert.deepEqual(parseFps('29.970'), { fps: 30, mpdFrameRate: '30' });
});

test('buildDashMpdXml generates valid static on-demand DASH XML with escaped URLs', () => {
  const xml = buildDashMpdXml({
    durationSeconds: 120,
    videoStream: {
      id: 80,
      index: 0,
      bandwidth: 1500000,
      codec: 'avc1.640032',
      width: 1920,
      height: 1080,
      mpdFrameRate: '30',
      initRange: [0, 942],
      indexRange: [943, 1522],
    },
    videoUrl: 'http://127.0.0.1:3100/api/stream?session=abc&kind=v&idx=0',
    audioStream: {
      id: 30280,
      index: 0,
      bandwidth: 192000,
      averageBitrate: 192,
      codec: 'mp4a.40.2',
      initRange: [0, 740],
      indexRange: [741, 1200],
    },
    audioUrl: 'http://127.0.0.1:3100/api/stream?session=abc&kind=a&idx=0',
  });

  assert.match(xml, /profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"/);
  assert.match(xml, /mediaPresentationDuration="PT120S"/);
  assert.match(xml, /<BaseURL>http:\/\/127\.0\.0\.1:3100\/api\/stream\?session=abc&amp;kind=v&amp;idx=0<\/BaseURL>/);
  assert.match(xml, /<SegmentBase indexRange="943-1522">/);
  assert.match(xml, /<Initialization range="0-942"\/>/);
  assert.match(xml, /codecs="mp4a\.40\.2"/);
});

test('normalizeRecommendationItem normalizes rcmd/ranking/related entries and skips non-video ads', () => {
  const rcmd = normalizeRecommendationItem({
    goto: 'av',
    uri: 'https://www.bilibili.com/video/BV17x411w7KC',
    title: 'Sample Video',
    pic: 'http://i1.hdslb.com/bfs/archive/abc.jpg',
    duration: 123,
    stat: { view: 999 },
    owner: { mid: 42, name: 'Uploader', face: 'http://i0.hdslb.com/face.jpg' },
    pubdate: 1700000000,
  });
  assert.equal(rcmd.bvid, 'BV17x411w7KC');
  assert.equal(rcmd.thumbnailUrl, 'https://i1.hdslb.com/bfs/archive/abc.jpg');
  assert.equal(rcmd.uploader.avatarUrl, 'https://i0.hdslb.com/face.jpg');

  const avFallback = normalizeRecommendationItem({
    aid: 170001,
    title: 'AV Fallback',
  });
  assert.equal(avFallback.bvid, 'BV17x411w7KC');

  const adCard = normalizeRecommendationItem({
    goto: 'ad',
    uri: 'https://cm.bilibili.com/promo',
    title: 'Ad',
  });
  assert.equal(adCard, null);
});

test('decodeDanmakuPayload and parseDanmakuXml decode deflate XML, skip voting, and parse colors/modes', () => {
  const sampleXml = [
    '<?xml version="1.0" encoding="UTF-8"?><i><state>0</state>',
    '<d p="12.5,5,36,16711680,1700000000,0,abc,1">Top &amp; Red</d>',
    '<d p="2.1,1,25,16777215,1700000000,0,abc,2">Scroll White</d>',
    '<d p="5.0,1,25,16777215,1700000000,3,abc,3">Voting Skipped</d>',
    '<d p="8.0,4,18,65280,1700000000,0,abc,4">[0,0,0,0,"Bottom Mode7"]</d>',
    '</i>',
  ].join('');

  const compressed = zlib.deflateRawSync(Buffer.from(sampleXml, 'utf8'));
  assert.equal(decodeDanmakuPayload(compressed), sampleXml);
  assert.equal(decodeDanmakuPayload(Buffer.from(sampleXml, 'utf8')), sampleXml);

  const items = parseDanmakuXml(sampleXml);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    time: 2.1,
    mode: 'scroll',
    size: 25,
    color: '#ffffff',
    text: 'Scroll White',
  });
  assert.equal(items[1].mode, 'bottom');
  assert.equal(items[1].color, '#00ff00');
  assert.equal(items[1].text, 'Bottom Mode7');
  assert.equal(items[2].mode, 'top');
  assert.equal(items[2].color, '#ff0000');
  assert.equal(items[2].text, 'Top & Red');

  assert.deepEqual(parseDanmakuXml('<i><state>1</state><d p="1,1,25,16777215">x</d></i>'), []);
});

test('normalizeCommentItem, fetchComments, and fetchCommentReplies mirror PipePipe comment pipeline', async () => {
  const normalized = normalizeCommentItem(
    {
      rpid_str: '999',
      oid: 170001,
      like: 42,
      rcount: 5,
      ctime: 1700000000,
      mid: 100,
      up_action: { like: true },
      member: {
        uname: 'Tester',
        avatar: 'http://i0.hdslb.com/avatar.jpg',
        level_info: { current_level: 6 },
      },
      content: {
        message: 'Hello &amp; world... [辣眼睛][大表情]',
        jump_url: { 'https://example.com/a': {} },
        pictures: [{ img_src: 'http://i0.hdslb.com/pic.jpg', img_width: 100, img_height: 80 }],
        emote: {
          '[辣眼睛]': {
            text: '[辣眼睛]',
            url: 'http://i0.hdslb.com/bfs/emote/35d62c496d1e4ea9e091243fa812866f5fecc101.png',
            meta: { size: 1 },
            jump_title: '辣眼睛',
          },
          '[大表情]': {
            text: '[大表情]',
            url: 'http://i0.hdslb.com/bfs/emote/static.png',
            gif_url: 'http://i0.hdslb.com/bfs/emote/anim.gif',
            meta: { size: 2 },
            jump_title: '大表情',
          },
          '[坏链接]': {
            text: '[坏链接]',
            url: 'javascript:alert(1)',
          },
        },
      },
    },
    true
  );
  assert.equal(normalized.isTop, true);
  assert.equal(normalized.isHeartedByUploader, true);
  assert.equal(normalized.author.avatarUrl, 'https://i0.hdslb.com/avatar.jpg');
  assert.match(normalized.text, /^Hello & world\.\.\. \[辣眼睛\]\[大表情\]$/);
  assert.equal(normalized.pictures[0].src, 'https://i0.hdslb.com/pic.jpg');
  assert.deepEqual(normalized.emotes, {
    '[辣眼睛]': {
      url: 'https://i0.hdslb.com/bfs/emote/35d62c496d1e4ea9e091243fa812866f5fecc101.png',
      size: 1,
      title: '辣眼睛',
    },
    '[大表情]': {
      url: 'https://i0.hdslb.com/bfs/emote/anim.gif',
      size: 2,
      title: '大表情',
    },
  });

  const requestedUrls = [];
  const sentCookies = [];
  const mockFetcher = async (url, init = {}) => {
    requestedUrls.push(url);
    sentCookies.push(init.headers?.Cookie || '');
    if (url.includes('finger/spi')) {
      return new Response(JSON.stringify({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }), {
        status: 200,
        headers: { date: 'Sun, 29 Nov 2026 06:00:00 GMT' },
      });
    }
    if (url.includes('GenWebTicket')) {
      return new Response(
        JSON.stringify({ code: 0, data: { ticket: 'TK', created_at: 2000000000, ttl: 86400 } }),
        { status: 200 }
      );
    }
    if (url.includes('web-interface/nav')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes('/x/v2/reply/wbi/main')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            top_replies: [{ rpid_str: '1', oid: 170001, content: { message: 'Pinned' }, member: { uname: 'UP' } }],
            replies: [{ rpid_str: '2', oid: 170001, rcount: 10, content: { message: 'Hot' }, member: { uname: 'User' } }],
            cursor: { all_count: 25, is_end: false, pagination_reply: { next_offset: 'cursor_2' } },
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes('/x/v2/reply/reply')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            page: { count: 12 },
            replies: Array.from({ length: 10 }, (_, idx) => ({
              rpid_str: `sub-${idx}`,
              oid: 170001,
              content: { message: `Sub ${idx}` },
              member: { uname: 'Replier' },
            })),
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const commentsPage = await fetchComments({ aid: 170001, sort: 'newest', fetcher: mockFetcher });
  assert.equal(commentsPage.sort, 'newest');
  assert.equal(commentsPage.items.length, 2);
  assert.equal(commentsPage.items[0].isTop, true);
  assert.equal(commentsPage.nextOffset, 'cursor_2');
  const replyCallIdx = requestedUrls.findIndex((u) => u.includes('/x/v2/reply/wbi/main'));
  assert.match(requestedUrls[replyCallIdx], /mode=2/);
  assert.equal(sentCookies[replyCallIdx], '');

  const subPage = await fetchCommentReplies({ oid: 170001, root: '2', pn: 1, fetcher: mockFetcher });
  assert.equal(subPage.items.length, 10);
  assert.equal(subPage.hasMore, true);
  const subUrl = requestedUrls.find((u) => u.includes('/x/v2/reply/reply'));
  assert.match(subUrl, /&pn=1$/);
});

test('HTTP server serves static assets, dashjs bundle, status, and rejects unknown sessions', async () => {
  const server = createAppServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Bili AutoTrans/);

    const dashJs = await fetch(`${base}/vendor/dash.all.min.js`);
    assert.equal(dashJs.status, 200);
    assert.match(dashJs.headers.get('content-type') || '', /javascript/);

    const status = await fetch(`${base}/api/status`);
    assert.equal(status.status, 200);
    const statusJson = await status.json();
    assert.equal(statusJson.ok, true);

    const missingMpd = await fetch(`${base}/api/mpd?session=missing`);
    assert.equal(missingMpd.status, 404);

    const missingStream = await fetch(`${base}/api/stream?session=missing&kind=v&idx=0`);
    assert.equal(missingStream.status, 404);

    const traversal = await fetch(`${base}/../package.json`);
    assert.equal(traversal.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cover mode asks for short headline-style text', () => {
  const [msg] = buildIndexTranslateMessages('一口气看懂复联5', { mode: 'cover', targetLang: 'en' });
  assert.match(msg.content, /封面/);
  assert.match(msg.content, /简短/);
  assert.match(msg.content, /英语/);
});

test('isRunawayTranslation flags an answer written instead of a translation', () => {
  const question = '为什么美国好像不反腐';
  assert.equal(isRunawayTranslation(question, "Why does it seem like the US doesn't have anti-corruption efforts?"), false);
  assert.equal(
    isRunawayTranslation(
      question,
      "The question of why the United States doesn't seem to have anti-corruption measures is complex and multifaceted. Here are some key points to consider:"
    ),
    true,
    'far longer than ten characters can need'
  );
  assert.equal(isRunawayTranslation('怎么做', 'How to:\n1. Mix\n2. Bake'), true, 'list formatting the source lacked');
  assert.equal(isRunawayTranslation('第1名', '1. place'), false);
  assert.equal(isRunawayTranslation('Hello', '你好'), false);
  assert.equal(isRunawayTranslation('', ''), false);
});

test('translator deduplicates, protects emojis/URLs, caches, and serves /api/translate', async () => {
  assert.equal(cleanTranslation('♪ Hello world!!!! ♪', '你好世界'), 'Hello world!');
  assert.equal(cleanTranslation('"Quoted translation"', '无引号原句'), 'Quoted translation');
  const promptMsgs = buildIndexTranslateMessages('一代神U骁龙870前来应战', {
    mode: 'danmaku',
    targetLang: 'ja',
  });
  assert.equal(promptMsgs.length, 1);
  assert.match(promptMsgs[0].content, /翻译成日语/);
  assert.match(promptMsgs[0].content, /简短精炼的日语弹幕口语风格/);

  const segs = splitPreservedSegments('好耶[doge]看 https://example.com');
  assert.deepEqual(segs, [
    { text: '好耶', preserve: false },
    { text: '[doge]', preserve: true },
    { text: '看 ', preserve: false },
    { text: 'https://example.com', preserve: true },
  ]);

  let inferenceCalls = 0;
  const mockTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch) => {
        inferenceCalls++;
        return batch.map((txt) => ({ translation_text: `EN(${txt.trim()})` }));
      };
      fn.backend = 'node-llama-cpp';
      fn.modelLabel = 'Index-Translate-2B.Q4_K_M.gguf';
      return fn;
    },
  });

  const res1 = await mockTranslator.translateTexts(['你好', '2333', '你好', '好[微笑]'], {
    mode: 'danmaku',
  });
  assert.deepEqual(res1.translations, ['EN(你好)', '2333', 'EN(你好)', 'EN(好) [微笑]']);
  assert.equal(inferenceCalls, 1);

  const res2 = await mockTranslator.translateTexts(['你好'], { mode: 'danmaku' });
  assert.deepEqual(res2.translations, ['EN(你好)']);
  assert.equal(res2.cachedCount, 1);
  assert.equal(inferenceCalls, 1);

  let singleCalls = 0;
  const sequentialTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch) => {
        singleCalls++;
        assert.equal(batch.length, 1);
        return [{ translation_text: `SEQ(${batch[0]})` }];
      };
      fn.preferredBatchSize = 1;
      return fn;
    },
  });
  const seqRes = await sequentialTranslator.translateTexts(['甲', '乙', '甲'], {
    mode: 'danmaku',
  });
  assert.deepEqual(seqRes.translations, ['SEQ(甲)', 'SEQ(乙)', 'SEQ(甲)']);
  assert.equal(singleCalls, 2);

  assert.equal(normalizeTranslationKey('哈哈哈哈哈'), '哈哈哈');
  const laughRes = await sequentialTranslator.translateTexts(['哈哈哈哈', '哈哈哈哈哈哈哈'], {
    mode: 'danmaku',
  });
  assert.deepEqual(laughRes.translations, ['SEQ(哈哈哈)', 'SEQ(哈哈哈)']);
  assert.equal(laughRes.translatedCount, 1);
  assert.equal(singleCalls, 3);
  const laughCached = await sequentialTranslator.translateTexts(['哈哈哈哈哈哈'], {
    mode: 'danmaku',
  });
  assert.deepEqual(laughCached.translations, ['SEQ(哈哈哈)']);
  assert.equal(laughCached.cachedCount, 1);
  assert.equal(singleCalls, 3);

  const server = createAppServer({ host: '127.0.0.1', port: 0, translator: mockTranslator });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const apiRes = await fetch(`http://127.0.0.1:${port}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: ['测试评论', 'OK'], mode: 'comment' }),
    });
    assert.equal(apiRes.status, 200);
    const json = await apiRes.json();
    assert.equal(json.ok, true);
    assert.deepEqual(json.translations, ['EN(测试评论)', 'OK']);
    assert.equal(json.translator.backend, 'node-llama-cpp');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('OpenAI-compat and managed llama-server runners auto-fallback from GPU failure to CPU', async () => {
  const seenRequests = [];
  const openAiRunner = createOpenAiRunner({
    baseUrl: 'http://127.0.0.1:18080/v1',
    apiModel: 'Index-Translate-2B',
    fetchFn: async (url, init) => {
      seenRequests.push({ url, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Epic moment ahead' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });
  const aiOut = await openAiRunner(['前方高能'], { max_new_tokens: 48, targetLang: 'ja' });
  assert.equal(aiOut[0].translation_text, 'Epic moment ahead');
  assert.equal(seenRequests[0].url, 'http://127.0.0.1:18080/v1/chat/completions');
  assert.match(seenRequests[0].body.messages[0].content, /翻译为日语/);

  const spawnCalls = [];
  const killed = [];
  const managed = await createManagedLlamaRunner({
    binPath: '/tmp/fake-llama-server',
    ggufModelPath: '/tmp/index-translate.gguf',
    allocatePortFn: async () => 19191 + spawnCalls.length,
    spawnFn: (bin, args) => {
      spawnCalls.push({ bin, args });
      return {
        killed: false,
        once() {},
        kill(sig) {
          this.killed = true;
          killed.push({ idx: spawnCalls.length - 1, sig });
        },
      };
    },
    waitForHealthFn: async () => {},
    fetchFn: async (url) => {
      // Simulate GPU launch (port 19191) failing smoke test with invalid empty text,
      // forcing clean fallback to CPU launch (port 19192, -ngl 0).
      if (url.includes(':19191/')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '   ' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Hello!' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  assert.equal(spawnCalls.length, 2);
  assert.ok(spawnCalls[0].args.includes('99'));
  assert.ok(spawnCalls[1].args.includes('0'));
  assert.equal(managed.backend, 'llama-server');
  assert.equal(managed.device, 'cpu');
  assert.match(managed.fallbackReason, /fell back to CPU/);
  assert.equal(killed.length, 1);

  const wrappedTranslator = createTranslator({ loadPipeline: async () => managed });
  const trOut = await wrappedTranslator.translateTexts(['你好']);
  assert.deepEqual(trOut.translations, ['Hello!']);
  assert.equal(wrappedTranslator.getStatus().backend, 'llama-server');
  assert.equal(wrappedTranslator.getStatus().device, 'cpu');
  await wrappedTranslator.shutdown();
  assert.equal(killed.length, 2);
  assert.equal(wrappedTranslator.getStatus().state, 'idle');
});

test('createNodeLlamaRunner prefers GPU and auto-falls back to CPU when GPU fails', async () => {
  const attempts = [];
  let disposedCount = 0;

  const mockModule = async () => ({
    async getLlama({ gpu }) {
      const attemptIdx = attempts.length;
      attempts.push(gpu);
      return {
        gpu: gpu === false ? false : 'vulkan',
        async getGpuDeviceNames() {
          return gpu === false ? [] : ['Mock GPU 9000'];
        },
        async loadModel() {
          return {
            async createContext() {
              return {
                getSequence() {
                  return {};
                },
                async dispose() {
                  disposedCount++;
                },
              };
            },
            async dispose() {},
          };
        },
        async dispose() {},
      };
    },
    LlamaChatSession: class {
      async setChatHistory() {}
      async prompt(text) {
        if (attempts.length === 1) {
          throw new Error('Mock Vulkan OOM');
        }
        return text.includes('你好') ? 'Hello' : 'Translated by CPU fallback';
      }
    },
  });

  const runner = await createNodeLlamaRunner({
    modelPath: '/tmp/Index-Translate-2B.Q4_K_M.gguf',
    requestedGpu: 'auto',
    loadLlamaModule: mockModule,
  });

  assert.deepEqual(attempts, ['auto', false]);
  assert.equal(runner.backend, 'node-llama-cpp');
  assert.equal(runner.device, 'cpu');
  assert.equal(runner.modelLabel, 'Index-Translate-2B.Q4_K_M.gguf');
  assert.match(runner.fallbackReason, /fell back to CPU/);
  assert.equal(disposedCount, 1);

  const gpuOnlyMock = async () => ({
    async getLlama() {
      return {
        gpu: 'vulkan',
        async getGpuDeviceNames() {
          return ['RTX Demo GPU'];
        },
        async loadModel() {
          return {
            async createContext() {
              return { getSequence: () => ({}), async dispose() {} };
            },
            async dispose() {},
          };
        },
        async dispose() {},
      };
    },
    LlamaChatSession: class {
      async setChatHistory() {}
      async prompt() {
        return 'Epic moment ahead';
      }
    },
  });

  const gpuRunner = await createNodeLlamaRunner({
    modelPath: '/tmp/Index-Translate-2B.Q4_K_M.gguf',
    requestedGpu: 'auto',
    loadLlamaModule: gpuOnlyMock,
  });
  assert.equal(gpuRunner.device, 'vulkan');
  assert.deepEqual(gpuRunner.gpuDevices, ['RTX Demo GPU']);
  assert.equal(gpuRunner.fallbackReason, null);
});

test('danmaku mode uses concise translation rules, separate mode cache, and non-overlapping lane selection', async () => {
  const danmakuMsgs = buildIndexTranslateMessages('必须三连支持，前方高能', {
    mode: 'danmaku',
    targetLang: 'en',
  });
  assert.match(danmakuMsgs[0].content, /翻译成英语/);
  assert.match(danmakuMsgs[0].content, /简短精炼的英语弹幕口语风格/);

  assert.equal(
    cleanTranslation('It seems that this video lags.', '这视频有点卡', { mode: 'danmaku' }),
    'this video lags'
  );
  assert.equal(
    cleanTranslation('It seems that this video lags.', '这视频有点卡', { mode: 'comment' }),
    'It seems that this video lags.'
  );

  // Separate cache per mode so concise danmaku never overwrites full comment translations
  let calls = 0;
  const modeAware = createTranslator({
    loadPipeline: async () => async (batch, opts) => {
      calls++;
      return batch.map((t) => ({ translation_text: `${opts.mode}:${t}` }));
    },
  });
  const d1 = await modeAware.translateTexts(['测试句子'], { mode: 'danmaku' });
  const c1 = await modeAware.translateTexts(['测试句子'], { mode: 'comment' });
  const d2 = await modeAware.translateTexts(['测试句子'], { mode: 'danmaku' });
  assert.deepEqual(d1.translations, ['danmaku:测试句子']);
  assert.deepEqual(c1.translations, ['comment:测试句子']);
  assert.deepEqual(d2.translations, ['danmaku:测试句子']);
  assert.equal(d2.cachedCount, 1);
  assert.equal(calls, 2);

  // Geometric lane selection uses reservedWidth and refuses to overlap when all lanes are occupied
  assert.ok(DENSITY_PROFILES.sparse.minGapPx > DENSITY_PROFILES.balanced.minGapPx);
  const lanes = [
    { x: 640, width: 80, reservedWidth: 220, removed: false }, // 640 + 220 + 26 = 886 > 800 -> blocked!
    { x: 500, width: 120, reservedWidth: 210, removed: false }, // 500 + 210 + 26 = 736 <= 800 -> free!
  ];
  assert.equal(findNonOverlappingScrollLane(lanes, 2, 800, 26), 1);

  lanes[1] = { x: 600, width: 120, reservedWidth: 210, removed: false };
  assert.equal(findNonOverlappingScrollLane(lanes, 2, 800, 26), -1);

  assert.equal(hasHorizontalOverlap(100, 120, 235, 80, 12), false);
  assert.equal(hasHorizontalOverlap(100, 120, 225, 80, 12), true);

  // Partial Chinese leak repair removes stray CJK characters via retry / isolated span translation
  const leakRepairTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch) => {
        const text = batch[0];
        if (text === '理性的疯子（') return [{ translation_text: 'rational-minded疯子.' }];
        if (text === '理性的疯子') return [{ translation_text: 'rational-minded疯子.' }];
        if (text === '疯子') return [{ translation_text: 'madman' }];
        return [{ translation_text: 'clean output' }];
      };
      fn.preferredBatchSize = 1;
      fn.supportsLeakRepair = true;
      return fn;
    },
  });
  const repaired = await leakRepairTranslator.translateTexts(['理性的疯子（'], { mode: 'danmaku' });
  assert.deepEqual(repaired.translations, ['rational-minded madman']);

  assert.equal(
    cleanTranslation('<think>\n</think>\n\nEpic ahead.', '前方高能', { mode: 'danmaku' }),
    'Epic ahead'
  );
  const idxDanmaku = buildIndexTranslateMessages('感谢UP主', { mode: 'danmaku' });
  assert.match(idxDanmaku[0].content, /感谢up主/);
  assert.match(idxDanmaku[0].content, /简短精炼的英语弹幕口语风格/);
  assert.equal(idxDanmaku[0].content.includes('禁止保留'), false);
  const idxComment = buildIndexTranslateMessages('测试评论', { mode: 'comment', targetLang: 'ko' });
  assert.match(idxComment[0].content, /请将以下文本翻译为韩语/);

  // Auto-download defaults exclusively to Bilibili IndexTeam/Index-Translate-2B-GGUF
  const tmpModelsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-gguf-test-'));
  try {
    const requestedUrls = [];
    const mockStreamFetch = async (url) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([0x47, 0x47, 0x55, 0x46]));
            controller.close();
          },
        }),
      };
    };
    const downloadedPath = await ensureGgufModel(tmpModelsDir, '', { fetchFn: mockStreamFetch });
    assert.equal(path.basename(downloadedPath), 'Index-Translate-2B.Q4_K_M.gguf');
    assert.deepEqual(requestedUrls, [
      'https://huggingface.co/IndexTeam/Index-Translate-2B-GGUF/resolve/main/Index-Translate-2B.Q4_K_M.gguf',
    ]);
    // Second call uses local cache without fetching
    await ensureGgufModel(tmpModelsDir, '', { fetchFn: mockStreamFetch });
    assert.equal(requestedUrls.length, 1);
  } finally {
    await fs.rm(tmpModelsDir, { recursive: true, force: true });
  }
});

test('Index-Translate-2B multilingual routing supports independent danmaku/comment languages and CJK targets', async () => {
  assert.ok(TARGET_LANGUAGES.length >= 20);
  assert.equal(resolveTargetLanguage('ja').allowCjkOutput, true);
  assert.equal(resolveTargetLanguage('zh').promptName, '中文');
  assert.equal(resolveTargetLanguage('unknown').code, 'en');

  // Input filter adapts per target language (translating English/Japanese -> Simplified Chinese cleanly)
  assert.equal(needsTranslation('2333', 'en'), false);
  assert.equal(needsTranslation('前方高能', 'en'), true);
  assert.equal(needsTranslation('pure chinese', 'zh'), true);
  assert.equal(needsTranslation('纯中文不需要再译成中文', 'zh'), false);
  assert.equal(needsTranslation('すごい動画ですね', 'zh'), true);
  assert.equal(needsTranslationForTarget('Great video!', 'zh'), true);
  assert.equal(needsTranslationForTarget('测试视频', 'ja'), true);

  let repairCalls = 0;
  const multiLangTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch, opts) => {
        if (opts.temperature === 0.35) repairCalls++;
        return batch.map((t) => {
          if (opts.targetLang === 'ja') return { translation_text: `JA(日本語:${t})` };
          if (opts.targetLang === 'ko') return { translation_text: 'KO:앞부분 주의' };
          if (opts.targetLang === 'zh') return { translation_text: 'ZH:很棒的视频' };
          return { translation_text: `${opts.targetLang}:ok` };
        });
      };
      fn.preferredBatchSize = 1;
      fn.supportsLeakRepair = true;
      fn.backend = 'node-llama-cpp';
      fn.device = 'vulkan';
      fn.modelLabel = 'Index-Translate-2B.Q4_K_M.gguf';
      return fn;
    },
  });

  const jaDm = await multiLangTranslator.translateTexts(['前方高能'], { mode: 'danmaku', targetLang: 'ja' });
  const koCm = await multiLangTranslator.translateTexts(['前方高能'], { mode: 'comment', targetLang: 'ko' });
  const zhCm = await multiLangTranslator.translateTexts(['Great video!'], {
    mode: 'comment',
    targetLang: 'zh',
  });
  const jaCached = await multiLangTranslator.translateTexts(['前方高能'], {
    mode: 'danmaku',
    targetLang: 'ja',
  });
  assert.deepEqual(jaDm.translations, ['JA(日本語:前方高能)']);
  assert.deepEqual(koCm.translations, ['KO:앞부분 주의']);
  assert.deepEqual(zhCm.translations, ['ZH:很棒的视频']);
  assert.equal(jaCached.cachedCount, 1);
  // Japanese Kanji and Chinese outputs must NOT trigger Chinese leak repair
  assert.equal(repairCalls, 0);

  const server = createAppServer({ host: '127.0.0.1', port: 0, translator: multiLangTranslator });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const langsRes = await fetch(`http://127.0.0.1:${port}/api/translate/languages`);
    assert.equal(langsRes.status, 200);
    const langsJson = await langsRes.json();
    assert.equal(langsJson.ok, true);
    assert.equal(langsJson.defaultTargetLang, 'en');
    assert.ok(langsJson.languages.some((l) => l.code === 'ja'));

    const trRes = await fetch(`http://127.0.0.1:${port}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: ['感谢UP主'], mode: 'comment', targetLang: 'fr' }),
    });
    const trJson = await trRes.json();
    assert.equal(trJson.targetLang, 'fr');
    assert.deepEqual(trJson.translations, ['fr:ok']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await multiLangTranslator.shutdown();
  }
});

test('getWbiMixinKey throws RiskControlError on 412/-352 and extractBilibiliVideo recovers via risk retry', async () => {
  resetVisitorSession({ regenerateDevice: true });
  resetWbiKeyCache();
  try {
    await assert.rejects(
      () =>
        getWbiMixinKey(
          async () => ({ 'User-Agent': 'test' }),
          async () => new Response('blocked', { status: 412 })
        ),
      (err) => err instanceof RiskControlError && err.reason.includes('412')
    );

    resetWbiKeyCache();
    await assert.rejects(
      () =>
        getWbiMixinKey(
          async () => ({ 'User-Agent': 'test' }),
          async () =>
            new Response(JSON.stringify({ code: -352, message: 'risk' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
        ),
      (err) => err instanceof RiskControlError && err.reason.includes('-352')
    );

    resetVisitorSession({ regenerateDevice: true });
    resetWbiKeyCache();

    let spiCalls = 0;
    let navCalls = 0;
    const futureCreated = Math.floor(Date.now() / 1000);
    const mockFetcher = async (url) => {
      if (url.includes('/finger/spi')) {
        spiCalls += 1;
        return new Response(
          JSON.stringify({ code: 0, data: { b_3: `b3_${spiCalls}`, b_4: `b4_${spiCalls}` } }),
          { status: 200, headers: { 'Content-Type': 'application/json', date: new Date().toUTCString() } }
        );
      }
      if (url.includes('GenWebTicket')) {
        return new Response(
          JSON.stringify({ code: 0, data: { ticket: `tk_${spiCalls}`, created_at: futureCreated, ttl: 3600 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/x/web-interface/wbi/view')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: 'BV17x411w7KC',
              aid: 170001,
              cid: 10001,
              title: 'Retry Test Video',
              pages: [{ cid: 10001, page: 1, part: 'P1', duration: 30 }],
              owner: { mid: 1, name: 'UP', face: '' },
              stat: {},
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/x/web-interface/archive/related')) {
        return new Response(JSON.stringify({ code: 0, data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/x/web-interface/nav')) {
        navCalls += 1;
        if (navCalls === 1) {
          return new Response('blocked', { status: 412 });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/x/player/wbi/playurl')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              quality: 80,
              dash: {
                video: [
                  {
                    id: 80,
                    codecs: 'avc1.640032',
                    width: 1920,
                    height: 1080,
                    bandwidth: 2000000,
                    frame_rate: '30/1',
                    base_url: 'https://upos-sz-mirrorcos.bilivideo.com/v.m4s',
                  },
                ],
                audio: [
                  {
                    id: 30280,
                    codecs: 'mp4a.40.2',
                    bandwidth: 192000,
                    base_url: 'https://upos-sz-mirrorcos.bilivideo.com/a.m4s',
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL in mockFetcher: ${url}`);
    };

    const result = await extractBilibiliVideo('BV17x411w7KC', { fetcher: mockFetcher });
    assert.equal(result.title, 'Retry Test Video');
    assert.equal(navCalls, 2);
    assert.equal(spiCalls, 2);
  } finally {
    resetVisitorSession({ regenerateDevice: true });
    resetWbiKeyCache();
  }
});

test('getDefaultCookies and getWbiMixinKey deduplicate concurrent cold-start requests and attach AbortSignal', async () => {
  resetVisitorSession({ regenerateDevice: true });
  resetWbiKeyCache();
  try {
    let spiCalls = 0;
    let ticketCalls = 0;
    let navCalls = 0;
    const seenSignals = [];
    const nowSec = Math.floor(Date.now() / 1000);

    const slowFetcher = async (url, opts = {}) => {
      seenSignals.push(Boolean(opts.signal));
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (url.includes('/finger/spi')) {
        spiCalls += 1;
        return new Response(JSON.stringify({ code: 0, data: { b_3: 'b3', b_4: 'b4' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', date: new Date().toUTCString() },
        });
      }
      if (url.includes('GenWebTicket')) {
        ticketCalls += 1;
        return new Response(
          JSON.stringify({ code: 0, data: { ticket: 'tk1', created_at: nowSec, ttl: 3600 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/x/web-interface/nav')) {
        navCalls += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('ok', { status: 200 });
    };

    const [c1, c2, c3] = await Promise.all([
      getDefaultCookies(slowFetcher),
      getDefaultCookies(slowFetcher),
      getDefaultCookies(slowFetcher),
    ]);
    assert.equal(spiCalls, 1);
    assert.equal(ticketCalls, 1);
    assert.equal(c1.buvid3, 'b3');
    assert.equal(c2, c1);
    assert.equal(c3, c1);

    const [k1, k2, k3] = await Promise.all([
      getWbiMixinKey(async () => ({ 'User-Agent': 'test' }), slowFetcher),
      getWbiMixinKey(async () => ({ 'User-Agent': 'test' }), slowFetcher),
      getWbiMixinKey(async () => ({ 'User-Agent': 'test' }), slowFetcher),
    ]);
    assert.equal(navCalls, 1);
    assert.equal(k1, 'ea1db124af3c7062474693fa704f4ff8');
    assert.equal(k2, k1);
    assert.equal(k3, k1);

    await fetchWithTimeout(slowFetcher, 'https://example.com/ping', { headers: {} }, 5000);
    assert.ok(seenSignals.every(Boolean));
  } finally {
    resetVisitorSession({ regenerateDevice: true });
    resetWbiKeyCache();
  }
});

test('subtitles module parses BCC JSON, prioritizes Chinese tracks, and passes SESSDATA cookie', async () => {
  assert.equal(normalizeCookieInput('abc123token'), 'SESSDATA=abc123token');
  assert.equal(normalizeCookieInput('"Cookie: SESSDATA=xyz; DedeUserID=9"'), 'SESSDATA=xyz; DedeUserID=9');

  assert.equal(
    normalizeSubtitleUrl('//aisubtitle.hdslb.com/bfs/ai_subtitle/test.json'),
    'https://aisubtitle.hdslb.com/bfs/ai_subtitle/test.json'
  );
  assert.equal(normalizeSubtitleUrl('https://evil.example.com/sub.json'), '');

  const preferred = pickPreferredSubtitleTrack([
    { lan: 'en', lanDoc: 'English', isAi: false },
    { lan: 'ai-zh', lanDoc: '中文（自动生成）', isAi: true },
    { lan: 'zh-CN', lanDoc: '中文（中国）', isAi: false },
  ]);
  assert.equal(preferred.lan, 'zh-CN');

  const parsedCues = parseBccSubtitleJson({
    body: [
      { from: 3.5, to: 5.2, content: '第二句\n换行' },
      { from: 0.2, to: 2.1, content: '第一句' },
      { from: 6, to: 5, content: 'invalid duration' },
    ],
  });
  assert.equal(parsedCues.length, 2);
  assert.equal(parsedCues[0].content, '第一句');
  assert.equal(parsedCues[1].content, '第二句 换行');

  assert.deepEqual(
    findActiveSubtitles(parsedCues, 1.0).map((c) => c.content),
    ['第一句']
  );
  assert.equal(formatVttTimestamp(65.432), '00:01:05.432');
  const vtt = buildWebVttContent(parsedCues, {
    getTranslation: (s) => (s === '第一句' ? 'First line' : 'Second line'),
    bilingual: true,
  });
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:00\.200 --> 00:00:02\.100\nFirst line\n第一句/);

  resetVisitorSession({ regenerateDevice: true });
  resetWbiKeyCache();
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const seenPlayerCookies = [];
    const seenCdnCookies = [];
    let cdnAttempt = 0;

    const mockFetcher = async (url, opts = {}) => {
      if (url.includes('/finger/spi')) {
        return new Response(JSON.stringify({ code: 0, data: { b_3: 'b3', b_4: 'b4' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', date: new Date().toUTCString() },
        });
      }
      if (url.includes('GenWebTicket')) {
        return new Response(
          JSON.stringify({ code: 0, data: { ticket: 'tk', created_at: nowSec, ttl: 3600 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/x/web-interface/nav')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/x/player/wbi/v2')) {
        const cookieHdr = opts.headers?.Cookie || '';
        seenPlayerCookies.push(cookieHdr);
        if (!cookieHdr.includes('SESSDATA=secret_tok')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { need_login_subtitle: true, subtitle: { subtitles: [] } },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              need_login_subtitle: false,
              subtitle: {
                subtitles: [
                  {
                    id_str: '101',
                    lan: 'ai-zh',
                    lan_doc: '中文（自动生成）',
                    ai_type: 1,
                    subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/mock.json',
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('aisubtitle.hdslb.com')) {
        seenCdnCookies.push(opts.headers?.Cookie || '');
        cdnAttempt += 1;
        if (cdnAttempt === 1) {
          return new Response('forbidden', { status: 403 });
        }
        return new Response(
          JSON.stringify({ body: [{ from: 1.0, to: 3.0, content: '欢迎来到本期视频' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const anonResult = await fetchVideoSubtitles({
      aid: 170001,
      bvid: 'BV17x411w7KC',
      cid: 10001,
      fetcher: mockFetcher,
    });
    assert.equal(anonResult.needLogin, true);
    assert.equal(anonResult.hasCookie, false);
    assert.equal(anonResult.items.length, 0);

    const authedResult = await fetchVideoSubtitles({
      aid: 170001,
      bvid: 'BV17x411w7KC',
      cid: 10001,
      cookie: 'secret_tok',
      fetcher: mockFetcher,
    });
    assert.equal(authedResult.hasCookie, true);
    assert.equal(authedResult.selectedLan, 'ai-zh');
    assert.equal(authedResult.items[0].content, '欢迎来到本期视频');
    assert.match(seenPlayerCookies[1], /SESSDATA=secret_tok/);
    assert.equal(seenCdnCookies[0], '');
    assert.equal(seenCdnCookies[1], 'SESSDATA=secret_tok');
  } finally {
    resetVisitorSession({ regenerateDevice: true });
    resetWbiKeyCache();
  }
});

test('subtitle translation mode prompt and /api/subtitles + /api/translate server endpoints work together', async () => {
  const subMsgs = buildIndexTranslateMessages('我们今天来看这个模型', {
    mode: 'subtitle',
    targetLang: 'en',
  });
  assert.match(subMsgs[0].content, /视频字幕/);

  const seenModes = [];
  const subTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (texts, opts = {}) => {
        seenModes.push({ mode: opts.mode, targetLang: opts.targetLang });
        return texts.map((t) => ({ translation_text: `[${opts.targetLang}:${opts.mode}] ${t}` }));
      };
      fn.preferredBatchSize = 1;
      fn.supportsLeakRepair = false;
      fn.backend = 'node-llama-cpp';
      fn.device = 'cpu';
      fn.modelLabel = 'Index-Translate-2B.Q4_K_M.gguf';
      return fn;
    },
  });

  const subFetchCalls = [];
  const server = createAppServer({
    host: '127.0.0.1',
    port: 0,
    translator: subTranslator,
    extractVideoFn: async (input, { cookie } = {}) => ({
      bvid: 'BV17x411w7KC',
      aid: 170001,
      cid: 10001,
      pageNumber: 1,
      timestamp: 0,
      title: `Mock ${input}`,
      partTitle: '',
      description: '',
      thumbnailUrl: '',
      duration: 60,
      pubdate: 0,
      uploader: { mid: 1, name: 'UP', avatarUrl: '' },
      stats: {},
      pages: [],
      relatedVideos: [],
      customCookie: cookie,
      deliveryMode: 'dash',
      videoStreams: [],
      audioStreams: [],
      durlStreams: [],
      mechanism: { mode: cookie ? 'cookie' : 'try_look', tryLook: !cookie },
    }),
    fetchSubtitlesFn: async ({ lan, cookie }) => {
      subFetchCalls.push({ lan, cookie });
      return {
        needLogin: !cookie,
        hasCookie: Boolean(cookie),
        tracks: cookie ? [{ id: '1', lan: 'zh-CN', lanDoc: '中文', aiType: 0, isAi: false }] : [],
        selectedLan: cookie ? 'zh-CN' : null,
        selectedLanDoc: cookie ? '中文' : '',
        items: cookie ? [{ index: 0, from: 0.5, to: 2.5, content: '欢迎收看' }] : [],
      };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    // 404 for unknown session on /api/subtitles
    const missRes = await fetch(`http://127.0.0.1:${port}/api/subtitles?session=missing`);
    assert.equal(missRes.status, 404);

    // Extract with custom cookie does NOT expose raw cookie to frontend JSON
    const extRes = await fetch(`http://127.0.0.1:${port}/api/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'BV17x411w7KC', cookie: 'secret_raw_tok' }),
    });
    const extJson = await extRes.json();
    assert.equal(extJson.data.hasCustomCookie, true);
    assert.equal(extJson.data.customCookie, undefined);
    const sid = extJson.data.sessionId;

    // GET /api/subtitles uses session cookie and caches repeated calls
    const subGet1 = await fetch(`http://127.0.0.1:${port}/api/subtitles?session=${sid}`);
    const subJson1 = await subGet1.json();
    assert.equal(subJson1.hasCookie, true);
    assert.equal(subJson1.items[0].content, '欢迎收看');
    const subGet2 = await fetch(`http://127.0.0.1:${port}/api/subtitles?session=${sid}`);
    await subGet2.json();
    assert.equal(subFetchCalls.length, 1);

    // POST /api/subtitles with empty cookie clears session cookie and refetches cleanly
    const subClear = await fetch(`http://127.0.0.1:${port}/api/subtitles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: sid, cookie: '', refresh: true }),
    });
    const subClearJson = await subClear.json();
    assert.equal(subClearJson.needLogin, true);
    assert.equal(subClearJson.items.length, 0);
    assert.equal(subFetchCalls.length, 2);

    // /api/translate supports mode=subtitle
    const trRes = await fetch(`http://127.0.0.1:${port}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: ['欢迎收看'], mode: 'subtitle', targetLang: 'ja' }),
    });
    const trJson = await trRes.json();
    assert.equal(trRes.status, 200);
    assert.equal(trJson.translations[0], '[ja:subtitle] 欢迎收看');
    assert.equal(seenModes[0].mode, 'subtitle');
    assert.equal(seenModes[0].targetLang, 'ja');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await subTranslator.shutdown();
  }
});

function encodeVarintTest(n) {
  const bytes = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function makeDmElemProto({ id = 1n, progressMs = 1500, mode = 1, size = 25, color = 0xffffff, text = '', idStr = '1' }) {
  const parts = [
    encodeVarintTest((1n << 3n) | 0n),
    encodeVarintTest(id),
    encodeVarintTest((2n << 3n) | 0n),
    encodeVarintTest(progressMs),
    encodeVarintTest((3n << 3n) | 0n),
    encodeVarintTest(mode),
    encodeVarintTest((4n << 3n) | 0n),
    encodeVarintTest(size),
    encodeVarintTest((5n << 3n) | 0n),
    encodeVarintTest(color),
    encodeVarintTest((7n << 3n) | 2n),
    encodeVarintTest(Buffer.byteLength(text)),
    Buffer.from(text, 'utf8'),
    encodeVarintTest((12n << 3n) | 2n),
    encodeVarintTest(Buffer.byteLength(idStr)),
    Buffer.from(idStr, 'utf8'),
  ];
  const body = Buffer.concat(parts);
  return Buffer.concat([encodeVarintTest((1n << 3n) | 2n), encodeVarintTest(body.length), body]);
}

test('unified language detection accurately isolates Japanese Kanji from Simplified Chinese leaks', () => {
  assert.equal(NON_JIS_SIMPLIFIED_CHARS.length, 1385);
  assert.match(buildBiliLocaleJson('en'), /"language":"en"/);
  assert.match(buildBiliLocaleJson('ja'), /"language":"ja"/);
  assert.equal(buildBiliLocaleJson('ko'), '');
  assert.equal(buildBiliLocaleJson('zh'), '');

  // Valid Japanese Kanji & kana returned by Bilibili official translation must NOT trigger re-translation
  for (const goodJa of [
    '二時間？！',
    '周回開始',
    '変数論',
    '「眉目秀麗」',
    '預言者｜',
    '『次の人は誰だ』第7シーズン（6）',
    '徐大虾は動画編集がマジで遅いな',
    '遂に来た',
  ]) {
    assert.equal(
      needsResidualTranslation(goodJa, 'ja', { officialTranslated: true }),
      false,
      `Expected valid JA not to re-translate: ${goodJa}`
    );
  }

  // Genuine Simplified Chinese leaks or un-translated Japanese leaks MUST be caught
  for (const leakedJa of [
    '正規分布该到我了！',
    '别让等待 成为遗憾（）',
    '？笑死我了',
    'gy的眼镜何意味',
    '笑い死にそう啊啊啊啊啊啊',
  ]) {
    assert.equal(
      looksLikeChineseLeakForJa(leakedJa),
      true,
      `Expected JA leak to be caught: ${leakedJa}`
    );
  }
  assert.equal(
    needsResidualTranslation('《哈利波特与死亡火器》', 'ja', {
      officialTranslated: true,
      originalText: '《哈利波特与死亡火器》',
    }),
    true
  );

  // Non-CJK targets catch any residual Chinese cleanly
  assert.equal(needsResidualTranslation('Here we go', 'en', { officialTranslated: true }), false);
  assert.equal(needsResidualTranslation('Golden boy加油啊', 'en', { officialTranslated: true }), true);
  assert.equal(needsResidualTranslation('前方高能', 'ja', { officialTranslated: false }), true);
});

test('Bilibili official i18n API fields populate titles, translated_content comments, and seg.so protobuf danmaku', async () => {
  const normRecEn = normalizeRecommendationItem({
    bvid: 'BV17x411w7KC',
    title: '原始中文标题',
    translated_title: 'Translated English Title',
    duration: 120,
    owner: { mid: 1, name: 'UP' },
  });
  assert.equal(normRecEn.title, 'Translated English Title');
  assert.equal(normRecEn.rawTitle, '原始中文标题');
  assert.equal(normRecEn.hasOfficialTranslation, true);

  const normRecSame = normalizeRecommendationItem({
    bvid: 'BV17x411w7KC',
    title: '《哈利波特与死亡火器》',
    translated_title: '《哈利波特与死亡火器》',
    duration: 120,
  });
  assert.equal(normRecSame.hasOfficialTranslation, false);

  const normComment = normalizeCommentItem({
    rpid_str: '999',
    oid: 170001,
    content: { message: '感谢UP主' },
    translated_content: { message: 'Thanks to the uploader!' },
    member: { uname: 'Fan' },
  });
  assert.equal(normComment.text, 'Thanks to the uploader!');
  assert.equal(normComment.originalText, '感谢UP主');
  assert.equal(normComment.hasOfficialTranslation, true);

  // Protobuf seg.so decode + fetchVideoDanmaku selection
  const protoBuf = Buffer.concat([
    makeDmElemProto({ id: 10n, progressMs: 2500, mode: 1, color: 0x00ff00, text: 'Here we go', idStr: '10' }),
    makeDmElemProto({ id: 11n, progressMs: 1200, mode: 5, color: 0xff0000, text: 'Top text', idStr: '11' }),
  ]);
  const decodedProto = decodeDmSegProto(protoBuf, { officialTranslated: true });
  assert.equal(decodedProto.length, 2);
  assert.equal(decodedProto[0].text, 'Here we go');
  assert.equal(decodedProto[0].color, '#00ff00');
  assert.equal(decodedProto[1].mode, 'top');
  assert.equal(decodedProto[1].officialTranslated, true);

  resetVisitorSession({ regenerateDevice: true });
  resetWbiKeyCache();
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const seenDmUrls = [];
    const mockFetcher = async (url) => {
      if (url.includes('/finger/spi')) {
        return new Response(JSON.stringify({ code: 0, data: { b_3: 'b3', b_4: 'b4' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', date: new Date().toUTCString() },
        });
      }
      if (url.includes('GenWebTicket')) {
        return new Response(
          JSON.stringify({ code: 0, data: { ticket: 'tk', created_at: nowSec, ttl: 3600 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/x/web-interface/nav')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/x/v2/dm/wbi/web/seg.so')) {
        seenDmUrls.push(url);
        return new Response(protoBuf, { status: 200 });
      }
      if (url.includes('/x/v1/dm/list.so')) {
        seenDmUrls.push(url);
        const xml = '<i><d p="1.5,1,25,16777215,1700000000,0,abc,1">原始中文弹幕</d></i>';
        return new Response(zlib.deflateRawSync(Buffer.from(xml, 'utf8')), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const enDm = await fetchVideoDanmaku(10001, {
      aid: 170001,
      bvid: 'BV17x411w7KC',
      duration: 120,
      lang: 'en',
      fetcher: mockFetcher,
    });
    assert.equal(enDm.officialLang, 'en');
    assert.equal(enDm.items[0].time, 1.2);
    assert.equal(enDm.items[1].text, 'Here we go');
    assert.match(seenDmUrls[0], /seg\.so/);

    const koDm = await fetchVideoDanmaku(10001, {
      aid: 170001,
      bvid: 'BV17x411w7KC',
      duration: 120,
      lang: 'ko',
      fetcher: mockFetcher,
    });
    assert.equal(koDm.officialLang, null);
    assert.equal(koDm.items[0].text, '原始中文弹幕');
    assert.match(seenDmUrls[1], /list\.so/);
  } finally {
    resetVisitorSession({ regenerateDevice: true });
    resetWbiKeyCache();
  }
});

test('ASR helpers clean tags, pick lowest-bandwidth audio, align PCM bytes, and track model cache', async () => {
  assert.equal(cleanAsrText('<|zh|><|NEUTRAL|><|Speech|><|woitn|>你好 ， 世界 ！'), '你好 ， 世界 ！');
  assert.equal(cleanAsrText('<|nospeech|><|zh|> 。 ！ '), '');

  const picked = pickAudioStreamForAsr({
    audioStreams: [
      { id: '30280', bandwidth: 192000, candidateUrls: ['https://cdn.example/hi.m4s'] },
      { id: '30216', bandwidth: 64000, candidateUrls: ['https://cdn.example/lo.m4s'] },
      { id: '30232', bandwidth: 32000, candidateUrls: [] },
    ],
    durlStreams: [{ candidateUrls: ['https://cdn.example/durl.mp4'] }],
  });
  assert.equal(picked.id, '30216');

  const durlFallback = pickAudioStreamForAsr({
    audioStreams: [],
    durlStreams: [{ id: 'durl-1', candidateUrls: ['https://cdn.example/durl.mp4'] }],
  });
  assert.equal(durlFallback.id, 'durl-1');
  assert.equal(pickAudioStreamForAsr(null), null);

  const floatBuf = Buffer.alloc(8);
  floatBuf.writeFloatLE(0.25, 0);
  floatBuf.writeFloatLE(-0.5, 4);
  const firstSplit = appendAlignedPcmBytes(Buffer.alloc(0), floatBuf.subarray(0, 6));
  assert.equal(firstSplit.samples.length, 1);
  assert.ok(Math.abs(firstSplit.samples[0] - 0.25) < 1e-6);
  assert.equal(firstSplit.remainder.length, 2);

  const secondSplit = appendAlignedPcmBytes(firstSplit.remainder, floatBuf.subarray(6));
  assert.equal(secondSplit.samples.length, 1);
  assert.ok(Math.abs(secondSplit.samples[0] + 0.5) < 1e-6);
  assert.equal(secondSplit.remainder.length, 0);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-asr-cache-'));
  try {
    assert.equal(isAsrModelsDownloaded(tmpDir), false);
    const paths = getAsrModelPaths(tmpDir);
    await fs.mkdir(paths.senseVoiceDir, { recursive: true });
    await fs.writeFile(paths.vadModelPath, 'vad');
    await fs.writeFile(paths.senseVoiceModelPath, 'model');
    await fs.writeFile(paths.tokensPath, 'tokens');
    assert.equal(isAsrModelsDownloaded(tmpDir), true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ASR preserves complete sentences across commas and post-translation display splitter cuts cleanly into timed chunks', () => {
  const twoSentences = '钟馗开局勾了三钩，一钩都没有中啊。而且连个小兵都没有勾到，二技能没打中就算了，一技能也全空了！';
  const chars = [...twoSentences];
  const cues = splitAsrResultIntoCues(
    {
      text: twoSentences,
      tokens: chars,
      timestamps: chars.map((_, idx) => Number((0.2 + idx * 0.2).toFixed(2))),
    },
    1.0,
    12.0
  );
  assert.equal(cues.length, 2, `Should preserve 2 complete sentences, got ${cues.length}`);
  assert.equal(cues[0].content, '钟馗开局勾了三钩，一钩都没有中啊。');
  assert.equal(cues[1].content, '而且连个小兵都没有勾到，二技能没打中就算了，一技能也全空了！');
  assert.ok(cues[1].from > cues[0].to);

  const marathon =
    '由于对面射手玩的这英雄蒙亚实在是太拉了啊，我带着钟馗四分钟就拆掉了一塔，反觉对面打野都已经八级了而且队友还不来帮忙守一下野区。';
  const marathonChars = [...marathon];
  const marathonCues = splitAsrResultIntoCues(
    {
      text: marathon,
      tokens: marathonChars,
      timestamps: marathonChars.map((_, idx) => Number((0.1 + idx * 0.15).toFixed(2))),
    },
    0,
    12
  );
  assert.ok(marathonCues.length >= 2, 'Overlong unpunctuated marathon should fallback split cleanly at comma');
  assert.ok(!marathonCues[0].content.endsWith('，'));

  const longEnTranslation =
    'His second skill missed cleanly, and all of his first skills went completely blank, so he might as well pick a skill with auto-lock-on.';
  const slices = splitCueForTimedDisplay(longEnTranslation, 10, 22);
  assert.ok(slices.length >= 3, `Expected >= 3 timed English display segments, got ${slices.length}`);
  for (let i = 0; i < slices.length; i++) {
    assert.ok(measureSubtitleWeight(slices[i].text) <= 29, `Display slice too wide: ${slices[i].text}`);
    assert.ok(slices[i].to > slices[i].from);
    if (i > 0) {
      assert.equal(slices[i].from, slices[i - 1].to);
    }
  }
  assert.match(slices.map((s) => s.text).join(' '), /\bauto-lock-on\.$/);
  assert.equal(pickTimedSegmentAtTime(slices, 10.1).idx, 0);
  assert.equal(pickTimedSegmentAtTime(slices, 21.8).idx, slices.length - 1);

  assert.equal(splitTextForDisplaySegments('Not a single one hit.').length, 1);
  assert.equal(splitTextByWeight('短句测试').length, 1);

  const longVtt = buildWebVttContent(
    [{ from: 0, to: 10, content: '二技能没打中就算了，一技能也全空了，还不如玩一个带自动锁敌的。' }],
    {
      getTranslation: () =>
        'If the second skill misses, fine, but his first skill missed completely too, so might as well pick auto-lock.',
      bilingual: true,
    }
  );
  const vttBlocks = longVtt.trim().split('\n\n');
  assert.ok(vttBlocks.length >= 3, 'Exported VTT splits long translated sentence into timed short blocks');
});

test('createAsrService runs Silero VAD + SenseVoice pipeline with incremental items and cancel/shutdown', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-asr-svc-'));
  try {
    const paths = getAsrModelPaths(tmpDir);
    await fs.mkdir(paths.senseVoiceDir, { recursive: true });
    await fs.writeFile(paths.vadModelPath, 'vad');
    await fs.writeFile(paths.senseVoiceModelPath, 'model');
    await fs.writeFile(paths.tokensPath, 'tokens');

    const recognizerCalls = [];
    const vadConfigs = [];
    let decodedCount = 0;

    const fakeSherpa = {
      OfflineRecognizer: {
        async createAsync(cfg) {
          recognizerCalls.push(cfg);
          return {
            createStream() {
              return {
                acceptWaveform() {},
              };
            },
            async decodeAsync() {
              decodedCount += 1;
              return {
                text: decodedCount === 1 ? '<|zh|><|Speech|><|woitn|>欢迎来到实验室。' : '<|en|>Second line.',
              };
            },
          };
        },
      },
      Vad: class FakeVad {
        constructor(cfg) {
          vadConfigs.push(cfg);
          this.segments = [];
          this.windowsFed = 0;
        }
        acceptWaveform(samples) {
          assert.equal(samples.length, 512);
          this.windowsFed += 1;
        }
        flush() {
          if (this.windowsFed > 0) {
            this.segments.push({ start: 16000, samples: new Float32Array(1600) });
            this.segments.push({ start: 40000, samples: new Float32Array(8000) });
          }
        }
        isEmpty() {
          return this.segments.length === 0;
        }
        front() {
          return this.segments[0];
        }
        pop() {
          this.segments.shift();
        }
      },
    };

    let fetchCount = 0;
    const service = createAsrService({
      cacheDir: tmpDir,
      idleTimeoutMs: 0,
      ensureModelsFn: async () => paths,
      loadSherpaModule: async () => fakeSherpa,
      fetchFn: async (_url, { signal } = {}) => {
        fetchCount += 1;
        if (fetchCount === 2) {
          await new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4' },
        });
      },
      spawnFn: () => {
        const proc = new EventEmitter();
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.killed = false;
        proc.exitCode = null;
        proc.kill = () => {
          proc.killed = true;
          proc.exitCode = 0;
        };
        proc.stdin.on('finish', () => {
          proc.stdout.push(Buffer.alloc(3072));
          proc.stdout.push(null);
          setTimeout(() => {
            proc.exitCode = 0;
            proc.emit('close', 0);
          }, 15);
        });
        return proc;
      },
    });

    const session = {
      bvid: 'BV17x411w7KC',
      duration: 120,
      audioStreams: [{ id: '30216', bandwidth: 64000, candidateUrls: ['https://cdn.example/audio.m4s'] }],
    };

    const job = service.startJob(session);
    assert.equal(service.startJob(session), job);

    for (let i = 0; i < 60 && ['downloading', 'loading', 'running'].includes(job.state); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(job.state, 'ready');
    assert.equal(vadConfigs[0].sileroVad.maxSpeechDuration, 12);
    assert.equal(recognizerCalls[0].modelConfig.senseVoice.language, 'auto');
    assert.equal(job.items.length, 2);
    assert.deepEqual(job.items[0], { index: 0, from: 1, to: 1.3, content: '欢迎来到实验室。' });
    assert.deepEqual(job.items[1], { index: 1, from: 2.5, to: 3, content: 'Second line.' });
    assert.equal(service.formatJobStatus(job, 1).newItems.length, 1);
    assert.equal(service.formatJobStatus(job, 2).newItems.length, 0);
    assert.equal(service.getModelStatus().state, 'ready');

    const sessionCancel = {
      bvid: 'BV17x411w7KC',
      duration: 120,
      audioStreams: [{ id: '30216', bandwidth: 64000, candidateUrls: ['https://cdn.example/audio2.m4s'] }],
    };
    const job2 = service.startJob(sessionCancel);
    await new Promise((r) => setTimeout(r, 15));
    service.cancelJob(sessionCancel);
    assert.equal(job2.state, 'cancelled');

    await service.shutdown();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP server exposes /api/asr/* lifecycle endpoints and /api/status ASR info', async () => {
  const mockAsrService = {
    getModelStatus() {
      return {
        model: 'SenseVoiceSmall (int8) + Silero VAD',
        repo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
        backend: 'sherpa-onnx-node',
        downloaded: false,
        state: 'idle',
        download: { active: false, file: '', receivedBytes: 0, totalBytes: 0, percent: 0 },
        activeJobs: 0,
      };
    },
    startJob(session) {
      session.asrJob = {
        state: 'running',
        processedSec: 12.5,
        durationSec: session.duration || 60,
        items: [{ index: 0, from: 1.2, to: 3.4, content: '大家好' }],
        error: null,
      };
      return session.asrJob;
    },
    cancelJob(session) {
      if (session?.asrJob) session.asrJob.state = 'cancelled';
      return session?.asrJob || null;
    },
    formatJobStatus(job, afterIndex = 0) {
      if (!job) {
        return {
          state: 'idle',
          downloaded: false,
          download: { active: false, file: '', receivedBytes: 0, totalBytes: 0, percent: 0 },
          processedSec: 0,
          durationSec: 0,
          totalItems: 0,
          newItems: [],
          error: null,
        };
      }
      const start = Math.max(0, Number.parseInt(String(afterIndex || 0), 10) || 0);
      return {
        state: job.state,
        downloaded: true,
        download: { active: false, file: '', receivedBytes: 0, totalBytes: 0, percent: 100 },
        processedSec: job.processedSec,
        durationSec: job.durationSec,
        totalItems: job.items.length,
        newItems: job.items.slice(start),
        error: job.error,
      };
    },
    shutdown() {},
  };

  const server = createAppServer({
    host: '127.0.0.1',
    port: 0,
    asrService: mockAsrService,
    extractVideoFn: async (input) => ({
      bvid: 'BV17x411w7KC',
      aid: 170001,
      cid: 10001,
      pageNumber: 1,
      timestamp: 0,
      title: `Mock ${input}`,
      partTitle: '',
      description: '',
      thumbnailUrl: '',
      duration: 60,
      pubdate: 0,
      uploader: { mid: 1, name: 'UP', avatarUrl: '' },
      stats: {},
      pages: [],
      relatedVideos: [],
      deliveryMode: 'dash',
      videoStreams: [],
      audioStreams: [{ id: '30216', bandwidth: 64000, candidateUrls: ['https://cdn.example/a.m4s'] }],
      durlStreams: [],
      mechanism: { mode: 'try_look', tryLook: true },
    }),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.asr.backend, 'sherpa-onnx-node');
    assert.equal(statusJson.asr.model, 'SenseVoiceSmall (int8) + Silero VAD');

    const missingRes = await fetch(`http://127.0.0.1:${port}/api/asr/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: 'nonexistent-session' }),
    });
    assert.equal(missingRes.status, 404);

    const extRes = await fetch(`http://127.0.0.1:${port}/api/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'BV17x411w7KC' }),
    });
    assert.equal(extRes.status, 200);
    const extJson = await extRes.json();
    const sessionId = extJson.data.sessionId;

    const startRes = await fetch(`http://127.0.0.1:${port}/api/asr/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: sessionId }),
    });
    assert.equal(startRes.status, 200);
    const startJson = await startRes.json();
    assert.equal(startJson.asr.state, 'running');
    assert.equal(startJson.asr.newItems.length, 1);

    const pollZero = await (
      await fetch(`http://127.0.0.1:${port}/api/asr/status?session=${encodeURIComponent(sessionId)}&after=0`)
    ).json();
    assert.equal(pollZero.asr.newItems[0].content, '大家好');

    const pollOne = await (
      await fetch(`http://127.0.0.1:${port}/api/asr/status?session=${encodeURIComponent(sessionId)}&after=1`)
    ).json();
    assert.equal(pollOne.asr.totalItems, 1);
    assert.equal(pollOne.asr.newItems.length, 0);

    const cancelRes = await fetch(`http://127.0.0.1:${port}/api/asr/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: sessionId }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelJson = await cancelRes.json();
    assert.equal(cancelJson.asr.state, 'cancelled');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('buildBilibiliVideoUrl routes to matching international Bilibili locale and HTML uses stage fullscreen HUD', async () => {
  assert.equal(
    buildBilibiliVideoUrl('BV17x411w7KC', { aid: 170001, page: 2, siteLang: 'en' }),
    'https://www.bilibili.com/en/video/BV17x411w7KC/?p=2'
  );
  assert.equal(
    buildBilibiliVideoUrl('BV17x411w7KC', { aid: 170001, page: 1, siteLang: 'ja' }),
    'https://www.bilibili.com/ja/video/BV17x411w7KC/?p=1'
  );
  assert.equal(
    buildBilibiliVideoUrl('BV17x411w7KC', { aid: 170001, page: 1, siteLang: 'es' }),
    'https://www.bilibili.com/es/video/BV17x411w7KC/?p=1'
  );
  assert.equal(
    buildBilibiliVideoUrl('BV17x411w7KC', { aid: 170001, page: 1, siteLang: 'ko' }),
    'https://www.bilibili.com/en/video/BV17x411w7KC/?p=1'
  );
  assert.equal(
    buildBilibiliVideoUrl('BV17x411w7KC', { aid: 170001, page: 1, siteLang: 'zh' }),
    'https://www.bilibili.com/video/BV17x411w7KC/?p=1'
  );
  assert.equal(
    buildBilibiliVideoUrl('BV17x411w7KC', { aid: 170001, page: 1, siteLang: 'zh-hant' }),
    'https://www.bilibili.com/video/BV17x411w7KC/?p=1'
  );
  assert.match(getBilibiliUrlLabel('ja'), /\/ja/);
  assert.match(getBilibiliUrlLabel('zh'), /原站/);

  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  assert.doesNotMatch(html, /id="fullscreenBtn"/);
  assert.doesNotMatch(html, /id="pipBtn"/);
  assert.doesNotMatch(html, /<video[^>]+controls\b/);
  assert.match(html, /id="playerControlsOverlay"/);
  assert.match(html, /id="stageFullscreenBtn"/);
});

test('search helpers mirror PipePipe BilibiliSearchExtractor parsing', () => {
  assert.equal(parseDurationString('45'), 45);
  assert.equal(parseDurationString('12:34'), 754);
  assert.equal(parseDurationString('1:02:03'), 3723);

  const item = normalizeSearchItem({
    type: 'video',
    bvid: 'BV17x411w7KC',
    title: '<em class="keyword">原神</em> &amp; 音乐 &#39;现场&#39;',
    pic: '//i0.hdslb.com/bfs/archive/x.jpg',
    duration: '9:13',
    play: 1234,
    author: 'UP主',
    mid: 42,
    upic: 'http://i1.hdslb.com/bfs/face/y.jpg',
    pubdate: 1700000000,
  });
  assert.equal(item.title, "原神 & 音乐 '现场'");
  assert.equal(item.thumbnailUrl, 'https://i0.hdslb.com/bfs/archive/x.jpg');
  assert.equal(item.duration, 553);
  assert.equal(item.viewCount, 1234);
  assert.equal(item.uploader.avatarUrl, 'https://i1.hdslb.com/bfs/face/y.jpg');
  assert.equal(normalizeSearchItem({ type: 'bili_user', bvid: 'BV17x411w7KC' }), null);

  const url = buildSearchUrl('a b', { page: 3, order: 'bogus', duration: '9' });
  assert.equal(
    url,
    'https://api.bilibili.com/x/web-interface/search/type?search_type=video&order=totalrank&duration=0&keyword=a%20b&page=3'
  );
  // A target language with an official Bilibili locale asks the search API for that locale.
  assert.match(buildSearchUrl('a', { lang: 'en' }), /&x-bili-locale-json=/);
  assert.doesNotMatch(buildSearchUrl('a', { lang: '' }), /x-bili-locale-json/);
});

test('/api/search forwards query params and rejects empty keywords', async () => {
  const calls = [];
  const server = createAppServer({
    host: '127.0.0.1',
    port: 0,
    searchVideosFn: async (q, opts) => {
      calls.push({ q, ...opts });
      if (!q) throw new Error('请输入搜索关键词');
      return { keyword: q, page: 2, numPages: 5, numResults: 100, hasMore: true, items: [] };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/search?q=${encodeURIComponent('原神')}&page=2&order=click&duration=1&lang=en`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.hasMore, true);
    assert.deepEqual(calls[0], { q: '原神', page: '2', order: 'click', duration: '1', lang: 'en' });

    const empty = await fetch(`${base}/api/search?q=`);
    assert.equal(empty.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('SubtitleRenderer.setTranslateEnabled toggles original vs translated display and HTML exposes local MT panel', async () => {
  const prevDocument = globalThis.document;
  const makeNode = (tag) => ({
    tagName: tag,
    className: '',
    textContent: '',
    children: [],
    appendChild(child) {
      if (child?.isFragment) {
        this.children.push(...child.children);
      } else {
        this.children.push(child);
      }
    },
  });
  globalThis.document = {
    createDocumentFragment: () => ({
      isFragment: true,
      children: [],
      appendChild(c) { this.children.push(c); },
    }),
    createElement: (tag) => makeNode(tag),
  };

  try {
    const classes = new Set(['hidden']);
    const overlayEl = {
      classList: {
        contains: (c) => classes.has(c),
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
      },
      children: [],
      set innerHTML(v) { if (v === '') this.children = []; },
      appendChild(frag) { this.children.push(...frag.children); },
    };
    const videoEl = {
      currentTime: 1.5,
      addEventListener() {},
      removeEventListener() {},
    };

    const renderer = new SubtitleRenderer(overlayEl, videoEl);
    renderer.setTargetLang('en');
    renderer.setTranslation('你好世界', 'Hello world', 'en');
    renderer.translateEnabled = false;
    renderer.setItems([{ index: 0, from: 0, to: 5, content: '你好世界' }]);

    assert.equal(overlayEl.children.length, 1);
    assert.equal(overlayEl.children[0].children.length, 1);
    assert.equal(overlayEl.children[0].children[0].textContent, '你好世界');
    assert.doesNotMatch(renderer.exportVtt(), /Hello world/);

    renderer.setTranslateEnabled(true);
    assert.equal(overlayEl.children[0].children.length, 2);
    assert.equal(overlayEl.children[0].children[0].textContent, 'Hello world');
    assert.equal(overlayEl.children[0].children[1].textContent, '你好世界');
    assert.match(renderer.exportVtt(), /Hello world/);
    renderer.destroy();
  } finally {
    globalThis.document = prevDocument;
  }

  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  assert.match(html, /class="panel player-panel"[\s\S]*<details id="subtitlesPanel" class="panel">[\s\S]*?本地机器翻译[\s\S]*id="uploaderAvatar"/);
  assert.match(html, /id="lmtBpCanvas"[\s\S]*id="lmtBpWires"[\s\S]*id="bpArrowOk"[\s\S]*id="bpArrowBad"[\s\S]*id="lmtWireSrcTr"[\s\S]*id="lmtWireTrOut"/);
  assert.match(html, /class="lmt-flow-grid"[\s\S]*id="lmtStepSource"[\s\S]*id="lmtStepTranslate"[\s\S]*id="lmtStepOutput"/);
  assert.match(html, /id="lmtPinSourceOut"[\s\S]*id="lmtPinTranslateIn"[\s\S]*id="lmtPinTranslateOut"[\s\S]*id="lmtPinOutputIn"/);
  assert.doesNotMatch(html, /cookieModal|cookieConfigBtn|openCookieModalBtn|SESSDATA/);
  assert.match(html, /id="lmtStepSource"[\s\S]*id="lmtSourcePins"[\s\S]*id="lmtPinSourceOut"[\s\S]*id="lmtSourcePinText"[\s\S]*无原生字幕/);
  assert.doesNotMatch(html, /lmtLoginRow|lmtNativeLangsInfo|lmtAsrStatusInfo|lmtPipeSource|lmtPipeTranslate|lmtPipeOutput|lmtCurrentStateDetail/);
  assert.match(html, /id="lmtModeNativeBtn"[\s\S]*id="lmtModeAsrBtn"[\s\S]*id="lmtNativeSection"[\s\S]*id="lmtAsrSection"/);
  assert.doesNotMatch(html, /lmt\w+Badge|status-dot/);
  assert.match(html, /id="lmtStepTranslate"[\s\S]*id="lmtTranslatePins" class="bp-pins is-bad"[\s\S]*id="lmtPinTranslateIn"[\s\S]*id="lmtPinTranslateOut" class="bp-pin bp-pin-out is-bad"[\s\S]*id="lmtTranslatePinText"[\s\S]*id="lmtTranslateToggleBtn"[\s\S]*id="lmtTargetLangSelect"[\s\S]*id="lmtStepOutput"/);
  assert.match(html, /id="lmtStepSource"[\s\S]*class="lmt-step-controls">\s*<div class="hud-pop-section">\s*<button id="lmtSubtitleEnableBtn"[\s\S]*?<span class="bp-toggle-label">开启<\/span>[\s\S]*id="lmtModeNativeBtn"[\s\S]*id="lmtStepTranslate"/);
  assert.match(html, /id="lmtStepTranslate"[\s\S]*class="lmt-step-controls">\s*<div class="hud-pop-section">\s*<button id="lmtTranslateToggleBtn"[\s\S]*?<span class="bp-toggle-label">开启<\/span>/);
  assert.match(html, /id="lmtStepOutput"[\s\S]*id="lmtOutputPins"[\s\S]*id="lmtPinOutputIn"[\s\S]*id="lmtOutputPinText"[\s\S]*id="lmtBilingualBtn"[\s\S]*data-sub-size/);
  assert.match(html, /id="lmtNativeTrackList"/);
  assert.match(html, /id="lmtMeterTrack"/);
  assert.match(html, /class="lmt-split"[\s\S]*class="lmt-timeline-pane"[\s\S]*id="subtitlesTimelineList"/);
  assert.match(css, /\.lmt-flow-grid[\s\S]*align-items:\s*stretch/);
  assert.match(css, /\.lmt-timeline-pane\s*\{[\s\S]*min-height:\s*0;/);
  assert.match(css, /\.lmt-timeline-scroll\s*\{[\s\S]*min-height:\s*0;/);
  assert.match(css, /\.status-tag\.is-ok/);
  assert.match(css, /\.status-tag\.is-bad/);
  assert.match(css, /\.dot\.is-bad/);
  assert.match(css, /\.hud-opt\.active/);
  assert.match(css, /\.bp-wire\.is-ok[\s\S]*marker-end:\s*url\(#bpArrowOk\)/);
  assert.match(css, /\.bp-wire\.is-bad[\s\S]*marker-end:\s*url\(#bpArrowBad\)/);
  assert.match(css, /\.bp-arrow-head[\s\S]*fill:\s*none[\s\S]*stroke-linejoin:\s*round/);
  assert.doesNotMatch(css, /stroke-dasharray/);
  assert.doesNotMatch(html + css, /bp-socket/);
  assert.match(css, /\.bp-pins\.is-ok \{\s*background:\s*#287a43;/);
  assert.match(css, /\.bp-pins\.is-bad \{\s*background:\s*#6e2229;/);
  assert.doesNotMatch(css, /#a82b44/);
  assert.match(css, /\.bp-pin-text/);
  assert.match(css, /\.bp-toggle-row\.is-checked \.bp-toggle-box/);
});

test('createSubtitleController keeps translation node and wires inactive when input source has no output', async () => {
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;

  const makeEl = (tag = 'div', initialClasses = []) => {
    const classes = new Set(initialClasses);
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      textContent: '',
      value: '',
      title: '',
      disabled: false,
      classList: {
        contains: (c) => classes.has(c),
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
        },
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener: () => {},
      click: () => {
        for (const fn of listeners.get('click') || []) fn();
      },
      querySelector: (sel) => {
        if (sel === '.bp-toggle-label') return el._labelEl || null;
        return null;
      },
      appendChild: (child) => {
        if (child?.isFragment) el.children.push(...child.children);
        else el.children.push(child);
      },
      append: (...nodes) => {
        for (const n of nodes) el.appendChild(n);
      },
      set innerHTML(v) {
        if (v === '') el.children = [];
      },
    };
    return el;
  };

  globalThis.document = {
    createDocumentFragment: () => ({
      isFragment: true,
      children: [],
      appendChild(c) { this.children.push(c); },
    }),
    createElement: (tag) => makeEl(tag),
  };

  const makeSwitch = () => {
    const btn = makeEl('button');
    btn._labelEl = makeEl('span');
    return btn;
  };

  const elements = {
    subtitleOverlay: makeEl('div', ['hidden']),
    videoPlayer: makeEl('video'),
    subtitleToggleBtn: makeEl('button'),
    subtitleTranslateBtn: makeEl('button'),
    subtitleBilingualBtn: makeEl('button'),
    subtitleAsrBtn: makeEl('button'),
    subtitleTrackSelect: makeEl('select'),
    subtitlesCount: makeEl('span'),
    subtitlesSummaryHint: makeEl('span'),
    subtitlesTimelineHint: makeEl('span'),
    subtitlesTimelineList: makeEl('div'),
    subtitlesTimelineEmpty: makeEl('div'),
    translateAllSubtitlesBtn: makeEl('button'),
    exportSubtitlesVttBtn: makeEl('button'),
    lmtSourcePins: makeEl('div', ['bp-pins', 'is-bad']),
    lmtTranslatePins: makeEl('div', ['bp-pins', 'is-bad']),
    lmtOutputPins: makeEl('div', ['bp-pins', 'is-bad']),
    lmtPinSourceOut: makeEl('span', ['is-bad']),
    lmtSourcePinText: makeEl('span'),
    lmtPinTranslateIn: makeEl('span', ['is-bad']),
    lmtPinTranslateOut: makeEl('span', ['is-bad']),
    lmtTranslatePinText: makeEl('span'),
    lmtPinOutputIn: makeEl('span', ['is-bad']),
    lmtOutputPinText: makeEl('span'),
    lmtWireSrcTr: makeEl('path', ['bp-wire', 'is-bad']),
    lmtWireTrOut: makeEl('path', ['bp-wire', 'is-bad']),
    lmtMeterTrack: makeEl('div', ['hidden']),
    lmtMeterFill: makeEl('div'),
    lmtModeNativeBtn: makeEl('button'),
    lmtModeAsrBtn: makeEl('button'),
    lmtNativeSection: makeEl('div'),
    lmtNativeTrackList: makeEl('div'),
    lmtAsrSection: makeEl('div', ['hidden']),
    lmtAsrDetailLabel: makeEl('div'),
    lmtAsrRetryBtn: makeEl('button', ['hidden']),
    lmtSubtitleEnableBtn: makeSwitch(),
    lmtTranslateToggleBtn: makeSwitch(),
    lmtBilingualBtn: makeSwitch(),
  };

  const state = {
    data: { sessionId: 'sess-1', bvid: 'BV1xx' },
    siteLang: 'en',
    siteLoggedIn: false,
    subtitleEnabled: true,
    subtitleTranslateEnabled: true,
    subtitleBilingual: true,
  };

  let fetchPlan = {};
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/api/subtitles')) {
      return {
        ok: true,
        status: 200,
        json: async () => fetchPlan.subtitles,
      };
    }
    if (String(url).startsWith('/api/asr/start')) {
      fetchPlan.asrStartCalls = (fetchPlan.asrStartCalls || 0) + 1;
      return {
        ok: fetchPlan.asrOk !== false,
        status: fetchPlan.asrOk === false ? 500 : 200,
        json: async () => fetchPlan.asrStart,
      };
    }
    if (String(url).startsWith('/api/asr/cancel')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const assertStatus = (el, expectedOk, name) => {
    assert.equal(el.classList.contains('is-ok'), expectedOk, `${name} is-ok`);
    assert.equal(el.classList.contains('is-bad'), !expectedOk, `${name} is-bad`);
  };

  const notices = [];
  let modelManagerOpenedFor = '';
  const controller = createSubtitleController({
    elements,
    state,
    savePrefs: () => {},
    warmupTranslator: () => {},
    updateTranslatorTooltip: () => {},
    notify: (notice) => notices.push(notice),
    openModelManager: (category) => {
      modelManagerOpenedFor = category;
    },
  });

  try {
    controller.syncPrefsUi();

    // 1. Not logged in, native subtitles unavailable -> source, translate, output, and wires must all be bad
    fetchPlan.subtitles = {
      ok: true,
      needLogin: true,
      hasCookie: false,
      tracks: [],
      selectedLan: null,
      selectedLanDoc: '',
      items: [],
    };
    await controller.loadSubtitles('sess-1', { autoAsr: false });
    assert.equal(elements.lmtSourcePinText.textContent, '无原生字幕');
    assert.equal(elements.lmtNativeTrackList.children[0]?.textContent, '需登录使用原生字幕功能');
    assert.equal(elements.lmtNativeTrackList.children[0]?.classList.contains('is-bad'), true);
    assertStatus(elements.lmtSourcePins, false, 'unlogged source pins');
    assertStatus(elements.lmtPinSourceOut, false, 'unlogged source out pin');
    assertStatus(elements.lmtWireSrcTr, false, 'unlogged wire 1');
    assertStatus(elements.lmtPinTranslateIn, false, 'unlogged translate in pin');
    assertStatus(elements.lmtTranslatePins, false, 'unlogged translate pins');
    assertStatus(elements.lmtPinTranslateOut, false, 'unlogged translate out pin');
    assertStatus(elements.lmtWireTrOut, false, 'unlogged wire 2');
    assertStatus(elements.lmtOutputPins, false, 'unlogged output pins');
    assert.equal(elements.lmtMeterTrack.classList.contains('hidden'), true);

    // 2. Logged in, no native tracks -> all pins and wires remain bad
    controller.setSiteLoginStatus(true);
    state.siteLoggedIn = true;
    fetchPlan.subtitles = {
      ok: true,
      needLogin: false,
      hasCookie: true,
      tracks: [],
      selectedLan: null,
      selectedLanDoc: '',
      items: [],
    };
    await controller.loadSubtitles('sess-1', { autoAsr: false });
    assert.equal(elements.lmtSourcePinText.textContent, '无原生字幕');
    assert.equal(elements.lmtNativeTrackList.children[0]?.textContent, '无');
    assert.equal(elements.lmtNativeTrackList.children[0]?.classList.contains('is-bad'), false);
    assertStatus(elements.lmtSourcePins, false, 'no-track source pins');
    assertStatus(elements.lmtTranslatePins, false, 'no-track translate pins');
    assertStatus(elements.lmtOutputPins, false, 'no-track output pins');
    assertStatus(elements.lmtWireSrcTr, false, 'no-track wire 1');
    assertStatus(elements.lmtWireTrOut, false, 'no-track wire 2');

    // 3. Native track loaded with cues -> all nodes and wires turn green
    fetchPlan.subtitles = {
      ok: true,
      needLogin: false,
      hasCookie: true,
      tracks: [{ lan: 'zh-CN', lanDoc: '中文', isAi: false }],
      selectedLan: 'zh-CN',
      selectedLanDoc: '中文',
      items: [{ index: 0, from: 0, to: 4, content: '你好世界' }],
    };
    await controller.loadSubtitles('sess-1');
    assert.equal(elements.lmtSourcePinText.textContent, '原生 · 中文');
    assertStatus(elements.lmtSourcePins, true, 'loaded source pins');
    assertStatus(elements.lmtWireSrcTr, true, 'loaded wire 1');
    assertStatus(elements.lmtPinTranslateIn, true, 'loaded translate in pin');
    assertStatus(elements.lmtTranslatePins, true, 'loaded translate pins');
    assertStatus(elements.lmtPinTranslateOut, true, 'loaded translate out pin');
    assertStatus(elements.lmtWireTrOut, true, 'loaded wire 2');
    assertStatus(elements.lmtOutputPins, true, 'loaded output pins');
    assert.equal(elements.lmtMeterTrack.classList.contains('hidden'), false);

    // 4. Disable translation -> source and output stay ok, translation and wire 2 turn bad
    elements.lmtTranslateToggleBtn.click();
    assertStatus(elements.lmtSourcePins, true, 'tr-off source pins');
    assertStatus(elements.lmtWireSrcTr, true, 'tr-off wire 1');
    assertStatus(elements.lmtPinTranslateIn, true, 'tr-off translate in');
    assertStatus(elements.lmtTranslatePins, false, 'tr-off translate pins');
    assertStatus(elements.lmtWireTrOut, false, 'tr-off wire 2');
    assertStatus(elements.lmtOutputPins, true, 'tr-off output pins');
    assert.equal(elements.lmtTranslatePinText.textContent, '关闭状态');
    assert.equal(elements.lmtMeterTrack.classList.contains('hidden'), true);

    // 5. Re-enable translation, then turn off master subtitle switch -> all bad
    elements.lmtTranslateToggleBtn.click();
    elements.lmtSubtitleEnableBtn.click();
    assertStatus(elements.lmtSourcePins, false, 'sub-off source pins');
    assertStatus(elements.lmtTranslatePins, false, 'sub-off translate pins');
    assertStatus(elements.lmtOutputPins, false, 'sub-off output pins');
    assertStatus(elements.lmtWireSrcTr, false, 'sub-off wire 1');
    assertStatus(elements.lmtWireTrOut, false, 'sub-off wire 2');
    assert.equal(elements.lmtMeterTrack.classList.contains('hidden'), true);

    // 6. ASR error (0 items) keeps translate & output bad; ASR ready with 0 items is also bad
    fetchPlan.asrOk = false;
    fetchPlan.asrStart = { ok: false, error: 'ffmpeg missing' };
    elements.lmtModeAsrBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(elements.lmtSourcePinText.textContent, '识音失败');
    assertStatus(elements.lmtSourcePins, false, 'asr-err source pins');
    assertStatus(elements.lmtTranslatePins, false, 'asr-err translate pins');
    assertStatus(elements.lmtOutputPins, false, 'asr-err output pins');
    assertStatus(elements.lmtWireSrcTr, false, 'asr-err wire 1');
    assertStatus(elements.lmtWireTrOut, false, 'asr-err wire 2');

    fetchPlan.asrOk = true;
    fetchPlan.asrStart = {
      ok: true,
      asr: { state: 'ready', processedSec: 12, durationSec: 12, newItems: [] },
    };
    elements.lmtAsrRetryBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(elements.lmtSourcePinText.textContent, '未识别到语音');
    assertStatus(elements.lmtSourcePins, false, 'asr-empty source pins');
    assertStatus(elements.lmtTranslatePins, false, 'asr-empty translate pins');
    assertStatus(elements.lmtOutputPins, false, 'asr-empty output pins');

    // 7. A video with no native track at all falls back to speech-to-text by itself, once per video
    fetchPlan.subtitles = { ok: true, needLogin: true, hasCookie: false, tracks: [], selectedLan: null, selectedLanDoc: '', items: [] };
    assert.equal(notices.filter((n) => n.id === 'asr-problem').length, 1, 'the step 6 failure was announced');
    notices.length = 0;
    controller.setSiteLoginStatus(false);
    state.siteLoggedIn = false;
    state.data = { sessionId: 'sess-2', bvid: 'BV1yy' };
    fetchPlan.asrStartCalls = 0;
    await controller.loadSubtitles('sess-2');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchPlan.asrStartCalls, 1);
    assert.equal(elements.lmtSourcePinText.textContent, '未识别到语音');
    assert.deepEqual(notices.map((n) => n.id), ['asr-login']);
    assert.equal(notices[0].level, 'warn');
    assert.match(notices[0].text, /本地识别.*右上角登录/);
    await controller.loadSubtitles('sess-2', { refresh: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchPlan.asrStartCalls, 1, 'does not restart ASR for the same video');
    assert.equal(notices.length, 1, 'no second notice for the same video');

    // 8. A missing speech model is announced as a clickable notice; other failures as errors
    notices.length = 0;
    fetchPlan.subtitles = { ok: true, needLogin: false, hasCookie: true, tracks: [], selectedLan: null, selectedLanDoc: '', items: [] };
    controller.setSiteLoginStatus(true);
    state.siteLoggedIn = true;
    state.data = { sessionId: 'sess-3', bvid: 'BV1zz' };
    fetchPlan.asrStart = { ok: true, asr: { state: 'error', error: 'missing', errorCode: 'MODEL_NOT_INSTALLED', newItems: [] } };
    await controller.loadSubtitles('sess-3');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(notices.length, 1, 'signed in: only the model notice');
    assert.equal(notices[0].id, 'asr-problem');
    notices[0].onClick();
    assert.equal(modelManagerOpenedFor, 'asr');

    notices.length = 0;
    state.data = { sessionId: 'sess-4', bvid: 'BV1qq' };
    fetchPlan.asrStart = { ok: true, asr: { state: 'error', error: 'ffmpeg missing', errorCode: null, newItems: [] } };
    await controller.loadSubtitles('sess-4');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(notices[0].level, 'error');
    assert.match(notices[0].text, /ffmpeg missing/);

    // 9. "Not signed in" and "not downloaded" notices appear once per page load
    notices.length = 0;
    controller.setSiteLoginStatus(false);
    state.siteLoggedIn = false;
    state.data = { sessionId: 'sess-5', bvid: 'BV1aa' };
    fetchPlan.asrStart = { ok: true, asr: { state: 'ready', processedSec: 12, durationSec: 12, newItems: [] } };
    await controller.loadSubtitles('sess-5');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(notices.filter((n) => n.id === 'asr-login').length, 0, 'sign-in notice was already shown once');
    state.data = { sessionId: 'sess-6', bvid: 'BV1bb' };
    fetchPlan.asrStart = { ok: true, asr: { state: 'error', error: 'missing', errorCode: 'MODEL_NOT_INSTALLED', newItems: [] } };
    await controller.loadSubtitles('sess-6');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(notices.length, 0, 'missing-model notice was already shown once');
    controller.resetSubtitles();
  } finally {
    controller.resetSubtitles();
    globalThis.document = prevDocument;
    globalThis.fetch = prevFetch;
  }
});

test('QR encoder generates valid matrix and crisp SVG for Bilibili login URLs', () => {
  const url =
    'https://account.bilibili.com/h5/account-h5/auth/scan-web?navhide=1&callback=close&qrcode_key=c939119f9e49825454152b619f0e7cfe&from=';
  const matrix = encodeQrMatrix(url);
  assert.equal(matrix.length, matrix[0].length);
  assert.ok(matrix.length >= 41);
  // Top-left 7x7 finder outer corners are dark, center 3x3 is dark
  assert.equal(matrix[0][0], true);
  assert.equal(matrix[0][6], true);
  assert.equal(matrix[6][0], true);
  assert.equal(matrix[1][1], false);
  assert.equal(matrix[3][3], true);

  const svg = renderQrSvg(url);
  assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"/);
  assert.match(svg, /<path fill="#0b0d14" d="/);
});

test('auth manager implements PipePipe QR login, cookie override, access control, expiry threshold, and persistence', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipepipe-auth-'));
  const persistPath = path.join(tmpDir, 'auth.json');

  let pollStage = 'waiting';
  let navValid = true;
  const mockFetcher = async (url) => {
    const u = String(url);
    if (u.includes('finger/spi')) {
      return new Response(JSON.stringify({ code: 0, data: { b_3: 'b3', b_4: 'b4' } }), { status: 200 });
    }
    if (u.includes('GenWebTicket')) {
      return new Response(
        JSON.stringify({ code: 0, data: { ticket: 't1', created_at: Math.floor(Date.now() / 1000), ttl: 3600 } }),
        { status: 200 }
      );
    }
    if (u.includes('qrcode/generate')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=qr123',
            qrcode_key: 'qr123',
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes('qrcode/poll')) {
      if (pollStage === 'waiting') {
        return new Response(JSON.stringify({ code: 0, data: { code: 86101, message: '未扫码' } }), { status: 200 });
      }
      if (pollStage === 'scanned') {
        return new Response(JSON.stringify({ code: 0, data: { code: 86090, message: '已扫码' } }), { status: 200 });
      }
      if (pollStage === 'expired') {
        return new Response(JSON.stringify({ code: 0, data: { code: 86038, message: '已失效' } }), { status: 200 });
      }
      const headers = new Headers();
      headers.append('set-cookie', 'SESSDATA=secret_sess_token_123456; Path=/; HttpOnly');
      headers.append('set-cookie', 'bili_jct=csrf_token_999; Path=/');
      headers.append('set-cookie', 'DedeUserID=424242; Path=/');
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            code: 0,
            refresh_token: 'ref_abc',
            url: 'https://passport.biligame.com/crossDomain?SESSDATA=secret_sess_token_123456&DedeUserID=424242',
          },
        }),
        { status: 200, headers }
      );
    }
    if (u.includes('/x/web-interface/nav')) {
      if (!navValid) {
        return new Response(JSON.stringify({ code: -101, data: { isLogin: false } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            isLogin: true,
            mid: 424242,
            uname: 'TestUp',
            face: 'http://i0.hdslb.com/bfs/face/test.jpg',
            vipStatus: 1,
            vipType: 2,
            vip_label: { text: '年度大会员' },
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const parsedFromHeaders = extractAuthCookiesFromResponse(
      { headers: { getSetCookie: () => ['SESSDATA=tok1; HttpOnly', 'DedeUserID=7; Path=/'] } },
      'https://example.com/?bili_jct=jct1'
    );
    assert.equal(hasSessdataCookie(parsedFromHeaders), true);
    assert.match(parsedFromHeaders, /bili_jct=jct1/);
    assert.doesNotMatch(maskCookieSummary(parsedFromHeaders), /tok1/);

    const auth = createAuthManager({
      persistPath,
      envCookieFn: () => '',
      fetcher: mockFetcher,
    });
    await auth.load();
    assert.equal(auth.getPublicStatus().loggedIn, false);

    const qr = await auth.generateQrLogin();
    assert.equal(qr.qrcodeKey, 'qr123');
    assert.match(qr.qrSvg, /<svg/);

    assert.equal((await auth.completeQrLogin('qr123')).status, 'waiting');
    pollStage = 'scanned';
    assert.equal((await auth.completeQrLogin('qr123')).status, 'scanned');
    pollStage = 'expired';
    assert.equal((await auth.completeQrLogin('qr123')).status, 'expired');

    pollStage = 'confirmed';
    const confirmed = await auth.completeQrLogin('qr123');
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.auth.loggedIn, true);
    assert.equal(confirmed.auth.source, 'qr');
    assert.equal(confirmed.auth.user.uname, 'TestUp');
    assert.equal(confirmed.auth.user.face, 'https://i0.hdslb.com/bfs/face/test.jpg');
    assert.equal(confirmed.auth.user.vipLabel, '年度大会员');
    assert.doesNotMatch(JSON.stringify(confirmed.auth), /secret_sess_token_123456/);

    // Cookie functions isolate high_res and ai_subtitle independently
    await auth.updateSettings({ highRes: false, aiSubtitle: true });
    assert.equal(auth.getEffectiveCookie('high_res'), '');
    assert.match(auth.getEffectiveCookie('ai_subtitle'), /SESSDATA=secret_sess_token_123456/);

    // Persistence reloads credentials and toggles on new manager instance
    const reloaded = createAuthManager({ persistPath, envCookieFn: () => '', fetcher: mockFetcher });
    await reloaded.load();
    assert.equal(reloaded.getPublicStatus().loggedIn, true);
    assert.equal(reloaded.getPublicStatus().cookieFunctions.highRes, false);
    assert.equal(reloaded.getPublicStatus().cookieFunctions.aiSubtitle, true);

    // Manual override validation & PipePipe EXPIRY_THRESHOLD = 2 on soft verify
    await assert.rejects(
      () => reloaded.setManualCookie('bili_jct=only_csrf'),
      /缺少有效 SESSDATA/
    );
    await reloaded.setManualCookie('SESSDATA=manual_tok_789', { overrideEnabled: true, verify: true });
    assert.equal(reloaded.getPublicStatus().source, 'override');
    assert.match(reloaded.getEffectiveCookie('ai_subtitle'), /SESSDATA=manual_tok_789/);

    navValid = false;
    const miss1 = await reloaded.verifySession({ force: false });
    assert.equal(miss1.verified, false);
    assert.equal(miss1.expired, false);
    assert.equal(reloaded.getPublicStatus().loggedIn, true);

    const miss2 = await reloaded.verifySession({ force: false });
    assert.equal(miss2.verified, false);
    assert.equal(miss2.expired, true);
    assert.equal(reloaded.getPublicStatus().loggedIn, true); // falls back from cleared override to QR cookie

    const forced = await reloaded.verifySession({ force: true });
    assert.equal(forced.expired, true);
    assert.equal(reloaded.getPublicStatus().loggedIn, false);

    // Logout clears state
    navValid = true;
    await reloaded.setManualCookie('SESSDATA=tok_abc', { overrideEnabled: false, verify: true });
    assert.equal(reloaded.getPublicStatus().loggedIn, true);
    await reloaded.logout();
    assert.equal(reloaded.getPublicStatus().loggedIn, false);
    assert.equal(reloaded.getEffectiveCookie('ai_subtitle'), '');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP auth endpoints control extract high_res and subtitle ai_subtitle access dynamically', async () => {
  let pollDone = false;
  const mockAuthFetcher = async (url) => {
    const u = String(url);
    if (u.includes('finger/spi')) {
      return new Response(JSON.stringify({ code: 0, data: { b_3: 'b3', b_4: 'b4' } }), { status: 200 });
    }
    if (u.includes('GenWebTicket')) {
      return new Response(
        JSON.stringify({ code: 0, data: { ticket: 't1', created_at: Math.floor(Date.now() / 1000), ttl: 3600 } }),
        { status: 200 }
      );
    }
    if (u.includes('qrcode/generate')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=k99', qrcode_key: 'k99' },
        }),
        { status: 200 }
      );
    }
    if (u.includes('qrcode/poll')) {
      const headers = new Headers();
      if (pollDone) {
        headers.append('set-cookie', 'SESSDATA=qr_cookie_val; Path=/');
        headers.append('set-cookie', 'DedeUserID=101; Path=/');
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: pollDone
            ? { code: 0, refresh_token: 'rf1', url: '' }
            : { code: 0, code: 86101, message: '未扫码' },
        }),
        { status: 200, headers }
      );
    }
    if (u.includes('/x/web-interface/nav')) {
      return new Response(
        JSON.stringify({ code: 0, data: { isLogin: true, mid: 101, uname: 'BiliTester', face: '' } }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected auth fetch: ${u}`);
  };

  const seenExtractCookies = [];
  const seenSubtitleCookies = [];
  const server = createAppServer({
    port: 0,
    authFetcher: mockAuthFetcher,
    extractVideoFn: async (inputUrl, { cookie }) => {
      seenExtractCookies.push(cookie);
      return {
        bvid: 'BV1auth00001',
        aid: 1001,
        cid: 2002,
        pageNumber: 1,
        timestamp: 0,
        title: 'Auth Video',
        partTitle: '',
        description: '',
        thumbnailUrl: '',
        duration: 30,
        pubdate: 0,
        uploader: { mid: 1, name: 'Up', avatarUrl: '' },
        stats: {},
        pages: [],
        relatedVideos: [],
        customCookie: cookie,
        deliveryMode: 'dash',
        videoStreams: [],
        audioStreams: [],
        durlStreams: [],
        mechanism: { mode: cookie ? 'cookie' : 'try_look' },
      };
    },
    fetchSubtitlesFn: async ({ cookie }) => {
      seenSubtitleCookies.push(cookie);
      return cookie
        ? { needLogin: false, hasCookie: true, tracks: [{ lan: 'zh-CN', lanDoc: '中文', isAi: false }], selectedLan: 'zh-CN', selectedLanDoc: '中文', items: [{ index: 0, from: 0, to: 3, content: '已登录字幕' }] }
        : { needLogin: true, hasCookie: false, tracks: [], selectedLan: null, selectedLanDoc: '', items: [] };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  // Simulate a real browser cookie jar preserving HttpOnly biliweb_sid across requests
  const cookies = new Map();
  const clientFetch = async (urlPath, init = {}) => {
    const headers = { ...(init.headers || {}) };
    if (cookies.size > 0) {
      headers.Cookie = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const res = await fetch(`${base}${urlPath}`, { ...init, headers });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const pair = String(sc).split(';')[0] || '';
      const eq = pair.indexOf('=');
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return res;
  };

  try {
    // Extract while logged out -> try_look & needLogin subtitles
    const ex1 = await (await clientFetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'BV1auth00001' }),
    })).json();
    assert.equal(ex1.data.mechanism.mode, 'try_look');
    assert.ok(cookies.get('biliweb_sid'));
    const sid = ex1.data.sessionId;

    const sub1 = await (await clientFetch(`/api/subtitles?session=${sid}`)).json();
    assert.equal(sub1.needLogin, true);
    assert.equal(sub1.tracks.length, 0);

    // QR login flow
    const qrRes = await (await clientFetch('/api/auth/qrcode', { method: 'POST' })).json();
    assert.equal(qrRes.qrcodeKey, 'k99');
    pollDone = true;
    const pollRes = await (await clientFetch('/api/auth/qrcode/poll?key=k99')).json();
    assert.equal(pollRes.status, 'confirmed');
    assert.equal(pollRes.auth.user.uname, 'BiliTester');

    // Existing session's subtitle cache was cleared and dynamically picks up new login!
    const sub2 = await (await clientFetch(`/api/subtitles?session=${sid}`)).json();
    assert.equal(sub2.needLogin, false);
    assert.equal(sub2.items[0].content, '已登录字幕');

    // Disable highRes and aiSubtitle via PipePipe-style Access Control
    const setRes = await (await clientFetch('/api/auth/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ highRes: false, aiSubtitle: false }),
    })).json();
    assert.equal(setRes.auth.canUseHighRes, false);
    assert.equal(setRes.auth.canUseSubtitles, false);

    const ex2 = await (await clientFetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'BV1auth00001' }),
    })).json();
    assert.equal(ex2.data.mechanism.mode, 'try_look');

    const sub3 = await (await clientFetch(`/api/subtitles?session=${sid}`)).json();
    assert.equal(sub3.needLogin, true);

    assert.deepEqual(seenExtractCookies, ['', '']);
    assert.deepEqual(seenSubtitleCookies, ['', 'SESSDATA=qr_cookie_val; DedeUserID=101', '']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Top header exposes Bilibili login button and auth modal without forbidden legacy identifiers', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  assert.match(html, /class="header-actions"[\s\S]*id="siteLangMenu" class="header-pop-menu"[\s\S]*id="siteLangBtn"[\s\S]*id="siteLangPop" class="hud-pop hud-pop-down"[\s\S]*id="siteLangList" class="hud-opt-list"[\s\S]*id="accountBtn"[\s\S]*id="authDot"[\s\S]*id="accountBtnText"/);
  assert.match(html, /id="authModal"[\s\S]*id="authQrBox"[\s\S]*id="authCookieInput"[\s\S]*id="authFuncHighResBtn"[\s\S]*id="authFuncSubtitleBtn"/);
  assert.match(css, /\.header-pop-menu\.open > \.hud-pop/);
  assert.match(css, /\.hud-pop\.hud-pop-down/);
  assert.match(css, /\.auth-header-btn/);
  assert.match(css, /\.auth-qr-box/);

  // Unit-check authUi controller updates top header button & triggers onAuthChanged
  const makeNode = (initialClasses = []) => {
    const classes = new Set(initialClasses);
    const listeners = new Map();
    return {
      textContent: '',
      src: '',
      title: '',
      disabled: false,
      value: '',
      innerHTML: '',
      classList: {
        contains: (c) => classes.has(c),
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) classes.has(c) ? classes.delete(c) : classes.add(c);
          else if (force) classes.add(c);
          else classes.delete(c);
        },
      },
      setAttribute() {},
      removeAttribute(name) {
        if (name === 'src') this.src = '';
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click() {
        for (const fn of listeners.get('click') || []) fn();
      },
    };
  };

  const els = {
    accountBtn: makeNode(),
    accountAvatar: makeNode(['hidden']),
    authDot: makeNode(['is-bad']),
    accountBtnText: makeNode(),
    authModal: makeNode(['hidden']),
    authModalTitle: makeNode(),
    authAccountSection: makeNode(['hidden']),
    authQrSection: makeNode(),
    authProfileAvatar: makeNode(['hidden']),
    authProfileName: makeNode(),
    authProfileMid: makeNode(),
    authProfileVip: makeNode(['hidden']),
    authSourceTag: makeNode(),
    authMaskedCookie: makeNode(),
    authLogoutBtn: makeNode(),
    authFuncHighResBtn: makeNode(['is-checked']),
    authFuncSubtitleBtn: makeNode(['is-checked']),
  };
  const state = { auth: null, siteLoggedIn: false };
  const changes = [];
  const ctrl = createAuthController({
    elements: els,
    state,
    onAuthChanged: (next) => changes.push(next),
  });

  ctrl.applyAuthStatus({
    loggedIn: true,
    source: 'qr',
    cookieFunctions: { highRes: true, aiSubtitle: true },
    canUseHighRes: true,
    canUseSubtitles: true,
    user: { mid: 1, uname: '小明', face: 'https://i0.hdslb.com/a.jpg', vipStatus: 1, vipLabel: '大会员' },
    maskedCookie: 'DedeUserID=1; SESSDATA=abc***xyz',
  });

  assert.equal(els.accountBtnText.textContent, '小明');
  assert.equal(els.authDot.classList.contains('ready'), true);
  assert.equal(els.accountAvatar.classList.contains('hidden'), false);
  assert.equal(state.siteLoggedIn, true);
  assert.equal(changes.length, 1);
});


function encryptChromiumForTest(
  plain,
  { hostKey, password = 'peanuts', prefix = 'v10', iterations = 1, masterKey = null }
) {
  const hostHash = crypto.createHash('sha256').update(hostKey).digest();
  const payload = Buffer.concat([hostHash, Buffer.from(plain)]);
  if (masterKey) {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, nonce);
    const enc = Buffer.concat([cipher.update(payload), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from(prefix), nonce, enc, tag]);
  }
  const key = crypto.pbkdf2Sync(password, 'saltysalt', iterations, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const body = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([Buffer.from(prefix), body]);
}

test('decryptChromiumValue handles v10/v11 across Linux, macOS (1003 iter), and Windows (AES-GCM)', () => {
  const v10 = encryptChromiumForTest('sess-value', { hostKey: '.bilibili.com' });
  assert.equal(decryptChromiumValue(v10, { hostKey: '.bilibili.com', dbVersion: 24 }), 'sess-value');
  assert.equal(decryptChromiumValue(v10, { hostKey: '.example.com', dbVersion: 24 }), null);

  const v11 = encryptChromiumForTest('jct-value', { hostKey: '.bilibili.com', password: 'keyring-secret', prefix: 'v11' });
  assert.equal(decryptChromiumValue(v11, { hostKey: '.bilibili.com', dbVersion: 24, keyringPassword: 'keyring-secret' }), 'jct-value');
  assert.equal(decryptChromiumValue(v11, { hostKey: '.bilibili.com', dbVersion: 24, keyringPassword: 'wrong' }), null);

  const macV10 = encryptChromiumForTest('mac-sess', { hostKey: '.bilibili.com', password: 'mac-keychain-pass', prefix: 'v10', iterations: 1003 });
  assert.equal(
    decryptChromiumValue(macV10, { hostKey: '.bilibili.com', dbVersion: 24, keyringPassword: 'mac-keychain-pass', platform: 'darwin' }),
    'mac-sess'
  );
  assert.equal(
    decryptChromiumValue(macV10, { hostKey: '.bilibili.com', dbVersion: 24, keyringPassword: 'wrong', platform: 'darwin' }),
    null
  );

  const winKey = crypto.randomBytes(32);
  const winV10 = encryptChromiumForTest('win-sess', { hostKey: '.bilibili.com', prefix: 'v10', masterKey: winKey });
  assert.equal(
    decryptChromiumValue(winV10, { hostKey: '.bilibili.com', dbVersion: 24, platform: 'win32', masterKey: winKey }),
    'win-sess'
  );
  assert.equal(
    decryptChromiumValue(Buffer.from('v20xxxxxxxxxxxxxxx'), { hostKey: '.bilibili.com', dbVersion: 24, platform: 'win32', masterKey: winKey }),
    null
  );
});

test('browser cookie import reads only Bilibili login cookies from Firefox and Chromium profiles', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-browser-home-'));
  try {
    const ffRoot = path.join(home, '.config/mozilla/firefox');
    await fs.mkdir(path.join(ffRoot, 'abc.default-release'), { recursive: true });
    await fs.writeFile(path.join(ffRoot, 'profiles.ini'), '[Profile0]\nName=default-release\nIsRelative=1\nPath=abc.default-release\n');
    const ff = new DatabaseSync(path.join(ffRoot, 'abc.default-release', 'cookies.sqlite'));
    ff.exec('CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, expiry INTEGER, lastAccessed INTEGER)');
    const future = Math.floor(Date.now() / 1000) + 86400;
    const ins = ff.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?)');
    ins.run('SESSDATA', 'ff-sess', '.bilibili.com', future, 2);
    ins.run('bili_jct', 'ff-jct', '.bilibili.com', future, 2);
    ins.run('DedeUserID', '42', '.bilibili.com', future, 2);
    ins.run('SESSDATA', 'other-site', '.example.com', future, 3);
    ins.run('buvid3', 'not-auth', '.bilibili.com', future, 2);
    ff.close();

    const crDir = path.join(home, '.config/chromium/Default');
    await fs.mkdir(crDir, { recursive: true });
    const cr = new DatabaseSync(path.join(crDir, 'Cookies'));
    cr.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    cr.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    const crIns = cr.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)');
    crIns.run('SESSDATA', '', encryptChromiumForTest('cr-sess', { hostKey: '.bilibili.com' }), '.bilibili.com', 13456060814355779n, 13406060814355779n);
    crIns.run('bili_jct', '', encryptChromiumForTest('cr-jct', { hostKey: '.bilibili.com', password: 'kr', prefix: 'v11' }), '.bilibili.com', 0, 1);
    crIns.run('SESSDATA', '', encryptChromiumForTest('cn-sess', { hostKey: '.bilibili.cn' }), '.bilibili.cn', 0, 1);
    crIns.run('SESSDATA', '', encryptChromiumForTest('fake', { hostKey: '.notbilibili.cn.evil' }), '.notbilibili.cn.evil', 0, 1);
    cr.close();

    // Chrome-like profile: the session only exists under .bilibili.cn / .biligame.com, not .bilibili.com
    const chDir = path.join(home, '.config/google-chrome/Default');
    await fs.mkdir(chDir, { recursive: true });
    const ch = new DatabaseSync(path.join(chDir, 'Cookies'));
    ch.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    ch.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    const chIns = ch.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)');
    chIns.run('SESSDATA', '', encryptChromiumForTest('game-sess', { hostKey: '.biligame.com' }), '.biligame.com', 0, 1);
    chIns.run('SESSDATA', '', encryptChromiumForTest('cn-only', { hostKey: '.bilibili.cn' }), '.bilibili.cn', 0, 1);
    ch.close();

    const sources = await listBrowserCookieSources({ home, platform: 'linux' });
    assert.deepEqual(sources.map((s) => [s.browser, s.hasBiliLogin]), [['firefox', true], ['chromium', true], ['chrome', true]]);
    assert.deepEqual(await readBilibiliCookieCandidates(sources[2]), ['SESSDATA=cn-only', 'SESSDATA=game-sess']);

    assert.deepEqual(await readBilibiliCookieCandidates(sources[0]), ['SESSDATA=ff-sess; bili_jct=ff-jct; DedeUserID=42']);
    assert.deepEqual(
      await readBilibiliCookieCandidates(sources[1], { keyringLookup: async () => 'kr' }),
      ['SESSDATA=cr-sess; bili_jct=cr-jct', 'SESSDATA=cn-sess']
    );
    // macOS fixtures: Firefox + Chrome (v10, 1003 iterations via Keychain)
    const macFfRoot = path.join(home, 'Library/Application Support/Firefox');
    await fs.mkdir(path.join(macFfRoot, 'mac.default'), { recursive: true });
    await fs.writeFile(path.join(macFfRoot, 'profiles.ini'), '[Profile0]\nName=mac-ff\nIsRelative=1\nPath=mac.default\n');
    const macFf = new DatabaseSync(path.join(macFfRoot, 'mac.default', 'cookies.sqlite'));
    macFf.exec('CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, expiry INTEGER, lastAccessed INTEGER)');
    macFf.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?)').run('SESSDATA', 'mac-ff-sess', '.bilibili.com', future, 2);
    macFf.close();

    const macChromeDir = path.join(home, 'Library/Application Support/Google/Chrome/Default');
    await fs.mkdir(macChromeDir, { recursive: true });
    const macChrome = new DatabaseSync(path.join(macChromeDir, 'Cookies'));
    macChrome.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    macChrome.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    macChrome.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)').run(
      'SESSDATA',
      '',
      encryptChromiumForTest('mac-cr-sess', { hostKey: '.bilibili.com', password: 'mac-kr', prefix: 'v10', iterations: 1003 }),
      '.bilibili.com',
      0,
      1
    );
    macChrome.close();

    const macSources = await listBrowserCookieSources({ home, platform: 'darwin' });
    assert.deepEqual(macSources.map((s) => [s.browser, s.hasBiliLogin]), [['firefox', true], ['chrome', true]]);
    assert.deepEqual(await readBilibiliCookieCandidates(macSources[0]), ['SESSDATA=mac-ff-sess']);
    assert.deepEqual(
      await readBilibiliCookieCandidates(macSources[1], { keyringLookup: async () => 'mac-kr' }),
      ['SESSDATA=mac-cr-sess']
    );

    // Windows fixtures: Firefox + Edge (Network/Cookies AES-GCM + Local State DPAPI) + Chrome v20 App-Bound error
    const winEnv = {
      APPDATA: path.join(home, 'AppData/Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData/Local'),
    };
    const winFfRoot = path.join(winEnv.APPDATA, 'Mozilla/Firefox');
    await fs.mkdir(path.join(winFfRoot, 'win.default'), { recursive: true });
    await fs.writeFile(path.join(winFfRoot, 'profiles.ini'), '[Profile0]\nName=win-ff\nIsRelative=1\nPath=win.default\n');
    const winFf = new DatabaseSync(path.join(winFfRoot, 'win.default', 'cookies.sqlite'));
    winFf.exec('CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, expiry INTEGER, lastAccessed INTEGER)');
    winFf.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?)').run('SESSDATA', 'win-ff-sess', '.bilibili.com', future, 2);
    winFf.close();

    const winMasterKey = crypto.randomBytes(32);
    const wrappedDpapiBlob = Buffer.from('wrapped-win-key');
    const winEdgeRoot = path.join(winEnv.LOCALAPPDATA, 'Microsoft/Edge/User Data');
    await fs.mkdir(path.join(winEdgeRoot, 'Default/Network'), { recursive: true });
    await fs.writeFile(
      path.join(winEdgeRoot, 'Local State'),
      JSON.stringify({ os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), wrappedDpapiBlob]).toString('base64') } })
    );
    const winEdge = new DatabaseSync(path.join(winEdgeRoot, 'Default/Network/Cookies'));
    winEdge.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    winEdge.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    winEdge.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)').run(
      'SESSDATA',
      '',
      encryptChromiumForTest('win-edge-sess', { hostKey: '.bilibili.com', prefix: 'v10', masterKey: winMasterKey }),
      '.bilibili.com',
      0,
      1
    );
    winEdge.close();

    const winChromeRoot = path.join(winEnv.LOCALAPPDATA, 'Google/Chrome/User Data');
    await fs.mkdir(path.join(winChromeRoot, 'Default/Network'), { recursive: true });
    const winChrome = new DatabaseSync(path.join(winChromeRoot, 'Default/Network/Cookies'));
    winChrome.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    winChrome.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    winChrome.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)').run(
      'SESSDATA',
      '',
      Buffer.from('v20' + 'x'.repeat(40)),
      '.bilibili.com',
      0,
      1
    );
    winChrome.close();

    const winSources = await listBrowserCookieSources({ home, platform: 'win32', env: winEnv });
    assert.deepEqual(winSources.map((s) => [s.browser, s.hasBiliLogin]), [['firefox', true], ['chrome', true], ['edge', true]]);
    assert.deepEqual(await readBilibiliCookieCandidates(winSources[0]), ['SESSDATA=win-ff-sess']);
    assert.deepEqual(
      await readBilibiliCookieCandidates(winSources[2], {
        dpapiUnprotect: async (buf) => (buf.equals(wrappedDpapiBlob) ? winMasterKey : null),
      }),
      ['SESSDATA=win-edge-sess']
    );
    await assert.rejects(
      () => readBilibiliCookieCandidates(winSources[1]),
      /App-Bound/
    );
    assert.deepEqual(await listBrowserCookieSources({ home, platform: 'freebsd' }), []);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('/api/auth/browser-import requires a same-origin JSON request and stores the imported login', async () => {
  const seen = [];
  const fakeSource = { id: 'firefox:x', label: 'Firefox · test', browserLabel: 'Firefox', browser: 'firefox', kind: 'firefox', dbPath: '/secret/path', hasBiliLogin: true };
  const expiredSource = { id: 'chrome:Default', label: 'Chrome · old', browserLabel: 'Chrome', browser: 'chrome', kind: 'chromium', dbPath: '/secret/chrome', hasBiliLogin: true };
  const authManager = {
    load: async () => {},
    getActiveCookie: () => '',
    getPublicStatus: () => ({ loggedIn: seen.length > 0, source: seen.length ? 'browser' : 'none', user: null }),
    setManualCookie: async (cookie, opts) => {
      if (cookie === 'SESSDATA=expired') throw new Error('凭据无效或已过期');
      seen.push({ cookie, opts });
      return { loggedIn: true, source: 'browser', user: null };
    },
  };
  const server = createAppServer({
    host: '127.0.0.1',
    port: 0,
    authManager,
    listBrowserSourcesFn: async () => [fakeSource, expiredSource],
    readBrowserCookiesFn: async (source) => (source === expiredSource ? ['SESSDATA=expired'] : ['SESSDATA=expired', 'SESSDATA=abc; bili_jct=def']),
    verifyCookieFn: async (cookie) => (cookie === 'SESSDATA=abc; bili_jct=def'
      ? { isLogin: true, user: { uname: '弗里曼博士007' } }
      : { isLogin: false, user: null }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const list = await (await fetch(`${base}/api/auth/browser-sources`)).json();
    assert.deepEqual(list.sources, [
      { id: 'firefox:x', label: 'Firefox · test', browser: 'firefox', browserLabel: 'Firefox', hasBiliLogin: true, loginStatus: 'ok', uname: '弗里曼博士007' },
      { id: 'chrome:Default', label: 'Chrome · old', browser: 'chrome', browserLabel: 'Chrome', hasBiliLogin: true, loginStatus: 'expired', uname: '' },
    ]);
    assert.equal(JSON.stringify(list).includes('/secret'), false);

    const crossSite = await fetch(`${base}/api/auth/browser-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ id: 'firefox:x' }),
    });
    assert.equal(crossSite.status, 403);
    const formPost = await fetch(`${base}/api/auth/browser-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ id: 'firefox:x' }),
    });
    assert.equal(formPost.status, 403);
    assert.equal(seen.length, 0);

    const unknown = await fetch(`${base}/api/auth/browser-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'nope' }),
    });
    assert.equal(unknown.status, 404);

    const ok = await fetch(`${base}/api/auth/browser-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ id: 'firefox:x' }),
    });
    const okJson = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(okJson.auth.source, 'browser');
    assert.equal(JSON.stringify(okJson).includes('SESSDATA'), false);
    assert.deepEqual(seen, [{ cookie: 'SESSDATA=abc; bili_jct=def', opts: { overrideEnabled: false, verify: true, loginType: 'browser' } }]);
  } finally {
    server.close();
  }
});

test('all 23 locale dictionaries share identical keys and placeholders with declarative HTML bindings', async () => {
  const localeDir = path.resolve('public/locales');
  const files = (await fs.readdir(localeDir)).filter((f) => f.endsWith('.js')).sort();
  assert.equal(files.length, TARGET_LANGUAGES.length);
  for (const lang of TARGET_LANGUAGES) {
    assert.ok(files.includes(`${lang.code}.js`), `missing locale file for ${lang.code}`);
  }

  const zhMod = (await import('../public/locales/zh.js')).default;
  const zhKeys = Object.keys(zhMod).sort();
  const extractPlaceholders = (str) =>
    [...String(str).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();

  for (const lang of TARGET_LANGUAGES) {
    const dict = (await import(`../public/locales/${lang.code}.js`)).default;
    assert.deepEqual(Object.keys(dict).sort(), zhKeys, `key mismatch in ${lang.code}`);
    assert.ok(dict[`lang.${lang.code}`], `missing self lang label in ${lang.code}`);
    for (const key of zhKeys) {
      assert.equal(typeof dict[key], 'string', `${lang.code}:${key} must be string`);
      if (key !== 'auth.qrHintPrefix') {
        assert.ok(dict[key].length > 0, `${lang.code}:${key} must be non-empty`);
      }
      assert.deepEqual(
        extractPlaceholders(dict[key]),
        extractPlaceholders(zhMod[key]),
        `placeholder mismatch in ${lang.code}:${key}`
      );
    }
  }

  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  assert.match(html, /data-i18n="header\.searchButton"/);
  assert.match(html, /id="bvidLink"[^>]*>[\s\S]*id="bvidText"[\s\S]*data-i18n="player\.openBiliOrigin"/);
  assert.match(html, /class="panel-title-row summary-row"[\s\S]*data-i18n="common\.expand"[\s\S]*data-i18n="common\.collapse"/);
  assert.doesNotMatch(css, /content:\s*'(展开|收起)'/);
  assert.match(html, /data-i18n="home\.tabRecommended"/);
  assert.match(html, /data-i18n-label="common\.enable"/);
  assert.match(html, /data-i18n="auth\.intro"/);
  assert.match(html, /id="searchOrderMenu" class="header-pop-menu"[\s\S]*id="searchOrderBtn"[\s\S]*data-mirror="searchOrderSelect"[\s\S]*id="searchOrderSelect" hidden/);
  assert.match(html, /id="searchDurationMenu" class="header-pop-menu"[\s\S]*id="searchDurationBtn"[\s\S]*data-mirror="searchDurationSelect"[\s\S]*id="searchDurationSelect" hidden/);
  assert.match(html, /id="lmtTargetLangMenu" class="header-pop-menu[\s\S]*id="lmtTargetLangBtn"[\s\S]*data-mirror="lmtTargetLangSelect"[\s\S]*id="lmtTargetLangSelect" hidden/);
  assert.match(html, /id="lmtNativeTrackWrap"[\s\S]*id="lmtNativeTrackMenu" class="header-pop-menu lmt-lang-menu"[\s\S]*id="lmtNativeTrackBtn"[\s\S]*id="lmtNativeTrackPop"[\s\S]*id="lmtNativeTrackList"[\s\S]*id="lmtNativeTrackEmpty"/);
  assert.match(html, /id="playPauseBtn"[^>]*class="hud-btn hud-btn-icon"[\s\S]*class="hud-icon-play"[\s\S]*class="hud-icon-pause"/);
  assert.match(html, /id="stageFullscreenBtn"[^>]*class="hud-btn hud-btn-icon"[\s\S]*class="hud-icon-enter"[\s\S]*class="hud-icon-exit"/);
  assert.match(css, /#playPauseBtn:not\(\.is-playing\) \.hud-icon-pause/);
  assert.match(css, /#stageFullscreenBtn:not\(\.is-fullscreen\) \.hud-icon-exit/);
  assert.doesNotMatch(html + css, /header-select/);
  assert.match(css, /\.panel:has\(\.header-pop-menu\.open\)/);
  assert.match(css, /\.lmt-flow-step\.bp-node:has\(\.header-pop-menu\.open\)/);
  assert.match(css, /\[dir='rtl'\] \.hud-pop\.hud-pop-down/);
});

test('i18n runtime switches UI locales, applies DOM bindings, handles RTL and fallbacks, and updates controllers live', async () => {
  assert.equal(interpolate('Hello {name} ({count})', { name: 'Ada', count: 3 }), 'Hello Ada (3)');

  const attrMap = new Map();
  const makeBoundEl = (dataset = {}, initialText = '', childSpan = null) => ({
    dataset,
    textContent: initialText,
    placeholder: '',
    title: '',
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    querySelector(sel) { return sel === '.bp-toggle-label' ? childSpan : null; },
  });

  const labelSpan = makeBoundEl({}, '开启');
  const boundElements = [
    makeBoundEl({ i18n: 'home.tabRecommended' }, '推荐'),
    makeBoundEl({ i18nLabel: 'common.enable' }, '', labelSpan),
    makeBoundEl({ i18nPlaceholder: 'header.searchPlaceholder' }),
    makeBoundEl({ i18nTitle: 'header.brandTitle' }),
    makeBoundEl({ i18nAriaLabel: 'common.close' }),
  ];

  const fakeDoc = {
    documentElement: {
      lang: 'zh-CN',
      dir: 'ltr',
    },
    querySelectorAll(sel) {
      if (sel === '[data-i18n]') return [boundElements[0]];
      if (sel === '[data-i18n-label]') return [boundElements[1]];
      if (sel === '[data-i18n-placeholder]') return [boundElements[2]];
      if (sel === '[data-i18n-title]') return [boundElements[3]];
      if (sel === '[data-i18n-aria-label]') return [boundElements[4]];
      return [];
    },
  };

  const i18n = createI18n({ initialLocale: 'zh' });
  await i18n.setLocale('en', { root: fakeDoc });

  assert.equal(fakeDoc.documentElement.lang, 'en');
  assert.equal(fakeDoc.documentElement.dir, 'ltr');
  assert.equal(boundElements[0].textContent, 'Recommended');
  assert.equal(labelSpan.textContent, 'Enable');
  assert.match(boundElements[2].placeholder, /Search videos/);
  assert.equal(boundElements[3].title, 'Back to Home Feed');
  assert.equal(boundElements[4].attrs.get('aria-label'), 'Close');
  assert.equal(formatLanguageOptionLabel(TARGET_LANGUAGES[1], i18n.t), '日本語 · Japanese');
  assert.equal(getBilibiliUrlLabel('ja', i18n.t), 'Open on Bilibili Intl (/ja)');
  assert.match(formatCompactCount(1500000, 'en'), /1\.5M/);

  // Partial locale falls back to English first, then Simplified Chinese
  i18n.registerLocale('fr', { 'home.tabRecommended': 'Recommandés' });
  await i18n.setLocale('fr', { root: fakeDoc });
  assert.equal(boundElements[0].textContent, 'Recommandés');
  assert.equal(labelSpan.textContent, 'Enable');

  // Arabic switches document dir to RTL
  await i18n.setLocale('ar', { root: fakeDoc });
  assert.equal(fakeDoc.documentElement.lang, 'ar');
  assert.equal(fakeDoc.documentElement.dir, 'rtl');
  assert.equal(boundElements[0].textContent, 'مقترح');

  // Verify authUi and subtitleUi hot-swap dynamically on locale change
  await i18n.setLocale('en', { root: fakeDoc });
  const prevDoc = globalThis.document;
  globalThis.document = {
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
    createElement: () => ({
      className: '',
      textContent: '',
      title: '',
      children: [],
      style: {},
      classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      addEventListener() {},
      appendChild(c) { this.children.push(c); },
      append(...n) { this.children.push(...n); },
    }),
  };
  try {
    const authEls = {
      accountBtnText: { textContent: '' },
      authDot: { classList: { toggle() {} } },
      accountBtn: { classList: { toggle() {} }, addEventListener() {} },
      accountAvatar: { classList: { add() {}, remove() {} }, removeAttribute() {} },
      authModalTitle: { textContent: '' },
      authQrStatus: { textContent: '', classList: { toggle() {} } },
      authFuncHighResBtn: { classList: { toggle() {} }, setAttribute() {}, addEventListener() {} },
      authFuncSubtitleBtn: { classList: { toggle() {} }, setAttribute() {}, addEventListener() {} },
    };
    const authState = { auth: null, siteLoggedIn: false };
    const authCtrl = createAuthController({ elements: authEls, state: authState, t: i18n.t });
    authCtrl.applyAuthStatus({ loggedIn: false, source: 'none', user: null }, { notify: false });
    assert.equal(authEls.accountBtnText.textContent, 'Sign in');
    assert.equal(authEls.authModalTitle.textContent, 'Bilibili Sign In');

    await i18n.setLocale('ja', { root: fakeDoc });
    authCtrl.refreshI18n();
    assert.equal(authEls.accountBtnText.textContent, 'ログイン');
    assert.equal(authEls.authModalTitle.textContent, 'Bilibili ログイン');

    const subEls = {
      subtitleOverlay: { classList: { contains: () => true, add() {}, remove() {}, toggle() {} }, innerHTML: '', appendChild() {} },
      videoPlayer: { currentTime: 0, addEventListener() {}, removeEventListener() {} },
      lmtSourcePinText: { textContent: '' },
      lmtTranslatePinText: { textContent: '' },
      lmtOutputPinText: { textContent: '' },
      lmtNativeTrackList: { innerHTML: '', children: [], appendChild(c) { this.children.push(c); } },
      subtitlesSummaryHint: { textContent: '' },
    };
    const subState = {
      data: null,
      siteLang: 'ja',
      siteLoggedIn: false,
      subtitleEnabled: true,
      subtitleTranslateEnabled: true,
      subtitleBilingual: true,
    };
    const subCtrl = createSubtitleController({
      elements: subEls,
      state: subState,
      savePrefs: () => {},
      warmupTranslator: () => {},
      updateTranslatorTooltip: () => {},
      t: i18n.t,
    });
    subCtrl.syncPrefsUi();
    assert.equal(subEls.lmtSourcePinText.textContent, '公式字幕なし');
    assert.equal(subEls.lmtTranslatePinText.textContent, '日本語 へ翻訳');
    assert.equal(subEls.lmtNativeTrackList.children[0]?.textContent, '公式字幕にはログインが必要です');
  } finally {
    globalThis.document = prevDoc;
  }
  void attrMap;
});

test('pickPreferredSubtitleTrack and doesSubtitleTrackMatchLang prefer native tracks matching website language', () => {
  const multiTracks = [
    { id: '1', lan: 'zh-CN', lanDoc: '中文（中国）', aiType: 0, isAi: false },
    { id: '2', lan: 'ai-en', lanDoc: '英语（自动翻译）', aiType: 1, isAi: true },
    { id: '3', lan: 'en-US', lanDoc: '英语（美国）', aiType: 0, isAi: false },
    { id: '4', lan: 'ai-ja', lanDoc: '日语（自动生成）', aiType: 1, isAi: true },
    { id: '5', lan: 'zh-TW', lanDoc: '中文（繁体）', aiType: 0, isAi: false },
  ];

  assert.equal(doesSubtitleTrackMatchLang('en-US', 'en'), true);
  assert.equal(doesSubtitleTrackMatchLang('ai-ja', 'ja'), true);
  assert.equal(doesSubtitleTrackMatchLang('zh-TW', 'zh-hant'), true);
  assert.equal(doesSubtitleTrackMatchLang('zh-TW', 'zh'), false);
  assert.ok(scoreSubtitleTrackMatch(multiTracks[2], 'en') > scoreSubtitleTrackMatch(multiTracks[1], 'en'));

  // Prefers human English CC over AI English track
  assert.equal(pickPreferredSubtitleTrack(multiTracks, '', 'en')?.lan, 'en-US');
  // Falls back to matching AI track when no human track exists for Japanese
  assert.equal(pickPreferredSubtitleTrack(multiTracks, '', 'ja')?.lan, 'ai-ja');
  // Distinguishes Traditional Chinese from Simplified Chinese
  assert.equal(pickPreferredSubtitleTrack(multiTracks, '', 'zh-hant')?.lan, 'zh-TW');
  assert.equal(pickPreferredSubtitleTrack(multiTracks, '', 'zh')?.lan, 'zh-CN');
  // Falls back to default Chinese track when site language has no native track
  assert.equal(pickPreferredSubtitleTrack(multiTracks, '', 'fr')?.lan, 'zh-CN');
  // Explicit requested lan always overrides preferredLang
  assert.equal(pickPreferredSubtitleTrack(multiTracks, 'zh-TW', 'en')?.lan, 'zh-TW');
});

test('GET /api/subtitles forwards preferredLang and caches separately per preferredLang', async () => {
  const fetchCalls = [];
  const server = createAppServer({
    host: '127.0.0.1',
    port: 0,
    extractVideoFn: async (input, { cookie } = {}) => ({
      bvid: 'BV1XFyazBEvL',
      aid: 999001,
      cid: 888001,
      pageNumber: 1,
      timestamp: 0,
      title: `Mock ${input}`,
      partTitle: '',
      description: '',
      thumbnailUrl: '',
      duration: 120,
      pubdate: 0,
      uploader: { mid: 1, name: 'UP', avatarUrl: '' },
      stats: {},
      pages: [],
      relatedVideos: [],
      customCookie: cookie,
      deliveryMode: 'dash',
      videoStreams: [],
      audioStreams: [],
      durlStreams: [],
      mechanism: { mode: cookie ? 'cookie' : 'try_look', tryLook: !cookie },
    }),
    fetchSubtitlesFn: async ({ lan, preferredLang }) => {
      fetchCalls.push({ lan, preferredLang });
      const tracks = [
        { id: '1', lan: 'zh-CN', lanDoc: '中文', aiType: 0, isAi: false },
        { id: '2', lan: 'en-US', lanDoc: 'English', aiType: 0, isAi: false },
        { id: '3', lan: 'ja', lanDoc: '日本語', aiType: 0, isAi: false },
      ];
      const chosen = pickPreferredSubtitleTrack(tracks, lan, preferredLang);
      return {
        needLogin: false,
        hasCookie: true,
        tracks,
        selectedLan: chosen?.lan || null,
        selectedLanDoc: chosen?.lanDoc || '',
        items: [{ index: 0, from: 0, to: 3, content: `line-${chosen?.lan}` }],
      };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const extRes = await fetch(`http://127.0.0.1:${port}/api/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'BV1XFyazBEvL', cookie: 'sess=abc' }),
    });
    const extJson = await extRes.json();
    const sid = extJson.data.sessionId;

    const enRes = await fetch(`http://127.0.0.1:${port}/api/subtitles?session=${sid}&preferredLang=en`);
    const enJson = await enRes.json();
    assert.equal(enJson.selectedLan, 'en-US');

    // Different preferredLang must bypass the en cache entry and invoke fetchSubtitlesFn again
    const jaRes = await fetch(`http://127.0.0.1:${port}/api/subtitles?session=${sid}&preferredLang=ja`);
    const jaJson = await jaRes.json();
    assert.equal(jaJson.selectedLan, 'ja');

    // Repeated preferredLang=en hits the session cache
    const enCachedRes = await fetch(`http://127.0.0.1:${port}/api/subtitles?session=${sid}&preferredLang=en`);
    const enCachedJson = await enCachedRes.json();
    assert.equal(enCachedJson.selectedLan, 'en-US');

    assert.deepEqual(fetchCalls, [
      { lan: '', preferredLang: 'en' },
      { lan: '', preferredLang: 'ja' },
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('SubtitleRenderer skips MT completely when nativeMatchesTarget is true and restores when false', async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  let translateCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/translate')) {
      translateCalls += 1;
      return new Response(JSON.stringify({ ok: true, translations: ['translated-ja'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  globalThis.document = {
    createDocumentFragment: () => ({ children: [], appendChild(c) { this.children.push(c); } }),
    createElement: () => ({
      className: '',
      textContent: '',
      style: {},
      classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      appendChild() {},
      append() {},
    }),
  };

  try {
    const appended = [];
    const overlayEl = {
      innerHTML: '',
      textContent: '',
      classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
      appendChild(node) { appended.push(node); },
      replaceChildren(...nodes) { appended.splice(0, appended.length, ...nodes); },
    };
    const videoEl = { currentTime: 1, addEventListener() {}, removeEventListener() {} };
    const renderer = new SubtitleRenderer(overlayEl, videoEl);
    renderer.setTargetLang('ja');
    renderer.setTranslateEnabled(true);
    renderer.setBilingual(true);
    renderer.setNativeMatchesTarget(true);
    renderer.setItems([{ index: 0, from: 0, to: 4, content: 'これはネイティブ日本語字幕です' }]);

    assert.equal(renderer.isActiveTranslationEnabled(), false);
    assert.deepEqual(renderer.getStats(), { total: 1, translatable: 0, translated: 0 });

    renderer.renderCurrent();
    await renderer.translateAllRemaining();
    assert.equal(translateCalls, 0);

    const vttNative = renderer.exportVtt();
    assert.match(vttNative, /これはネイティブ日本語字幕です/);
    assert.doesNotMatch(vttNative, /translated-ja/);

    // Switching back to a non-matching track re-enables MT without losing translateEnabled preference
    renderer.setNativeMatchesTarget(false);
    assert.equal(renderer.isActiveTranslationEnabled(), true);
    assert.deepEqual(renderer.getStats(), { total: 1, translatable: 1, translated: 0 });
    await renderer.translateAllRemaining();
    assert.equal(translateCalls, 1);
    assert.deepEqual(renderer.getStats(), { total: 1, translatable: 1, translated: 1 });
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('createSubtitleController auto-selects matching native track, skips MT warmup, and updates on language change', async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const subRequests = [];
  let warmupCalls = 0;

  globalThis.fetch = async (url) => {
    const urlStr = String(url);
    if (urlStr.startsWith('/api/subtitles')) {
      subRequests.push(urlStr);
      const parsed = new URL(urlStr, 'http://127.0.0.1');
      const lan = parsed.searchParams.get('lan') || '';
      const pref = parsed.searchParams.get('preferredLang') || '';
      const tracks = [
        { id: '1', lan: 'zh-CN', lanDoc: '中文', aiType: 0, isAi: false },
        { id: '2', lan: 'en-US', lanDoc: 'English', aiType: 0, isAi: false },
        { id: '3', lan: 'ja', lanDoc: '日本語', aiType: 0, isAi: false },
      ];
      const chosen = pickPreferredSubtitleTrack(tracks, lan, pref);
      const sampleTextMap = {
        'zh-CN': '示例中文字幕',
        'en-US': 'Sample English line',
        ja: 'サンプル日本語字幕',
      };
      return new Response(JSON.stringify({
        ok: true,
        needLogin: false,
        hasCookie: true,
        tracks,
        selectedLan: chosen.lan,
        selectedLanDoc: chosen.lanDoc,
        items: [{ index: 0, from: 0, to: 3, content: sampleTextMap[chosen.lan] || 'Sample' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  const makeClassList = () => {
    const classes = new Set();
    return {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
        return classes.has(c);
      },
    };
  };

  globalThis.document = {
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
    createElement: () => ({
      className: '',
      type: '',
      textContent: '',
      title: '',
      dataset: {},
      children: [],
      style: {},
      attributes: {},
      listeners: {},
      classList: makeClassList(),
      setAttribute(k, v) { this.attributes[k] = String(v); },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      click() { this.listeners.click?.(); },
      appendChild(c) { this.children.push(c); },
      append(...n) { this.children.push(...n); },
    }),
  };

  try {
    const makeBtn = () => ({
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      attributes: {},
      classList: makeClassList(),
      setAttribute(k, v) { this.attributes[k] = String(v); },
      addEventListener() {},
    });
    const elements = {
      subtitleOverlay: {
        innerHTML: '',
        textContent: '',
        classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
        appendChild() {},
        replaceChildren() {},
      },
      videoPlayer: { currentTime: 0, addEventListener() {}, removeEventListener() {} },
      lmtSourcePinText: { textContent: '' },
      lmtTranslatePinText: { textContent: '' },
      lmtOutputPinText: { textContent: '' },
      lmtNativeTrackWrap: { classList: makeClassList() },
      lmtNativeTrackMenu: { classList: makeClassList() },
      lmtNativeTrackBtn: makeBtn(),
      lmtNativeTrackList: { innerHTML: '', children: [], appendChild(c) { this.children.push(c); } },
      lmtNativeTrackEmpty: { textContent: '', classList: makeClassList() },
      subtitlesSummaryHint: { textContent: '' },
      translateAllSubtitlesBtn: makeBtn(),
      downloadSubtitlesBtn: makeBtn(),
    };
    const state = {
      sessionId: 'sess-multi',
      data: { bvid: 'BV1XFyazBEvL', sessionId: 'sess-multi' },
      siteLang: 'en',
      siteLoggedIn: true,
      subtitleEnabled: true,
      subtitleTranslateEnabled: true,
      subtitleBilingual: true,
    };
    const controller = createSubtitleController({
      elements,
      state,
      savePrefs: () => {},
      warmupTranslator: () => { warmupCalls += 1; },
      updateTranslatorTooltip: () => {},
    });

    await controller.loadSubtitles('sess-multi');
    assert.equal(subRequests[0], '/api/subtitles?session=sess-multi&preferredLang=en');
    assert.match(elements.lmtSourcePinText.textContent, /English/);
    assert.equal(elements.lmtNativeTrackWrap.classList.contains('hidden'), false);
    assert.equal(elements.lmtNativeTrackEmpty.classList.contains('hidden'), true);
    assert.equal(elements.lmtNativeTrackBtn.textContent, 'English');
    assert.equal(elements.lmtNativeTrackList.children.length, 3);
    assert.equal(elements.lmtTranslatePinText.textContent, '无需翻译');
    assert.equal(elements.translateAllSubtitlesBtn.classList.contains('hidden'), true);
    assert.equal(warmupCalls, 0);

    // Switching website language to Japanese auto-switches to the native 'ja' track without MT warmup
    state.siteLang = 'ja';
    controller.setTargetLang('ja');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(subRequests[1], '/api/subtitles?session=sess-multi&lan=ja');
    assert.match(elements.lmtSourcePinText.textContent, /日本語/);
    assert.equal(elements.lmtNativeTrackBtn.textContent, '日本語');
    assert.equal(elements.lmtTranslatePinText.textContent, '无需翻译');
    assert.equal(elements.translateAllSubtitlesBtn.classList.contains('hidden'), true);
    assert.equal(warmupCalls, 0);

    // Switching website language to French (no native track) falls back to default Chinese and enables MT + warmup
    state.siteLang = 'fr';
    controller.setTargetLang('fr');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(subRequests[2], '/api/subtitles?session=sess-multi&preferredLang=fr');
    assert.match(elements.lmtSourcePinText.textContent, /中文/);
    assert.equal(elements.lmtNativeTrackBtn.textContent, '中文');
    assert.notEqual(elements.lmtTranslatePinText.textContent, '无需翻译');
    assert.equal(elements.translateAllSubtitlesBtn.classList.contains('hidden'), false);
    assert.equal(warmupCalls, 1);

    // Selecting an option from the native track dropdown closes the menu and switches tracks
    elements.lmtNativeTrackMenu.classList.add('open');
    elements.lmtNativeTrackBtn.setAttribute('aria-expanded', 'true');
    const enOpt = elements.lmtNativeTrackList.children.find((b) => b.textContent === 'English');
    assert.ok(enOpt);
    enOpt.click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(elements.lmtNativeTrackMenu.classList.contains('open'), false);
    assert.equal(elements.lmtNativeTrackBtn.attributes['aria-expanded'], 'false');
    assert.equal(subRequests[3], '/api/subtitles?session=sess-multi&lan=en-US');
    assert.equal(elements.lmtNativeTrackBtn.textContent, 'English');
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('createCommentsController omits local MT controls and only exposes view-original for Bilibili official translations', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  assert.doesNotMatch(html, /translateCommentsBtn|autoTranslateCommentsBtn/);
  assert.match(html, /<div class="seg-tabs" role="tablist">[\s\S]*class="seg-tab active" data-comment-sort="top" role="tab" aria-selected="true"[\s\S]*class="seg-tab" data-comment-sort="newest" role="tab" aria-selected="false"/);

  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const makeClassList = () => {
    const classes = new Set();
    return {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
        return classes.has(c);
      },
    };
  };
  const makeNode = (tag = 'div') => {
    const classList = makeClassList();
    let clsStr = '';
    return {
      tagName: tag.toUpperCase(),
      get className() { return clsStr; },
      set className(v) {
        clsStr = String(v);
        clsStr.split(/\s+/).filter(Boolean).forEach((c) => classList.add(c));
      },
      textContent: '',
      innerHTML: '',
      children: [],
      dataset: {},
      listeners: {},
      classList,
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      click() { this.listeners.click?.(); },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      append(...nodes) { this.children.push(...nodes); },
      querySelector() { return null; },
      remove() {},
    };
  };

  const translateCalls = [];
  globalThis.fetch = async (url) => {
    const urlStr = String(url);
    if (urlStr.startsWith('/api/translate')) {
      translateCalls.push(urlStr);
      throw new Error('Unexpected /api/translate call from commentsUi');
    }
    if (urlStr.startsWith('/api/comments?')) {
      return new Response(JSON.stringify({
        ok: true,
        totalCount: 2,
        nextOffset: '',
        isEnd: true,
        items: [
          {
            rpid: '1',
            author: { name: 'UserA', level: 4, avatarUrl: '' },
            text: '感谢分享[辣眼睛]真棒',
            originalText: '感谢分享[辣眼睛]真棒',
            hasOfficialTranslation: false,
            emotes: {
              '[辣眼睛]': {
                url: 'https://i0.hdslb.com/bfs/emote/35d62c496d1e4ea9e091243fa812866f5fecc101.png',
                size: 1,
                title: '辣眼睛',
              },
            },
            ctime: 1700000000,
            likeCount: 5,
            hasReplies: false,
            replyCount: 0,
            pictures: [],
          },
          {
            rpid: '2',
            author: { name: 'UserB', level: 6, avatarUrl: '' },
            text: 'Great video!',
            originalText: '好棒的视频[贴纸]',
            hasOfficialTranslation: true,
            emotes: {
              '[贴纸]': {
                url: 'https://i0.hdslb.com/bfs/emote/sticker.png',
                size: 2,
                title: '贴纸',
              },
            },
            ctime: 1700000001,
            likeCount: 10,
            hasReplies: false,
            replyCount: 0,
            pictures: [],
          },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };

  try {
    const elements = {
      commentSortTabs: [],
      commentsError: makeNode('div'),
      commentsLoadMoreBtn: makeNode('button'),
      commentsList: makeNode('div'),
      commentsStatusText: makeNode('span'),
      commentsTotalCount: makeNode('span'),
    };
    const state = {
      data: { sessionId: 'sess-cm' },
      siteLang: 'en',
      commentSort: 'top',
      commentNextOffset: '',
      commentIsEnd: false,
    };
    const commentsCtrl = createCommentsController({
      elements,
      state,
      formatCount: (n) => String(n),
      formatUnixTime: (sec) => String(sec),
    });

    await commentsCtrl.loadComments('sess-cm');
    assert.equal(translateCalls.length, 0);
    assert.equal(elements.commentsList.children.length, 2);

    const collectBy = (node, pred) => {
      const hits = pred(node) ? [node] : [];
      for (const child of node.children || []) hits.push(...collectBy(child, pred));
      return hits;
    };
    const row1Buttons = collectBy(elements.commentsList.children[0], (n) => n.tagName === 'BUTTON');
    const row2Buttons = collectBy(elements.commentsList.children[1], (n) => n.tagName === 'BUTTON');

    // Verify Bilibili inline emote rendered cleanly inside comment-text
    const row1TextP = collectBy(elements.commentsList.children[0], (n) => n.tagName === 'P')[0];
    assert.equal(row1TextP.children.length, 3);
    assert.equal(row1TextP.children[0].textContent, '感谢分享');
    assert.equal(row1TextP.children[1].tagName, 'IMG');
    assert.equal(row1TextP.children[1].src, 'https://i0.hdslb.com/bfs/emote/35d62c496d1e4ea9e091243fa812866f5fecc101.png');
    assert.equal(row1TextP.children[1].alt, '[辣眼睛]');
    assert.equal(row1TextP.children[1].referrerPolicy, 'no-referrer');
    assert.match(row1TextP.children[1].className, /comment-emote-sm/);
    assert.equal(row1TextP.children[2].textContent, '真棒');

    // No local translate button for plain comments
    assert.equal(row1Buttons.length, 0);
    // Bilibili official translation keeps 查看原文 toggle button only and renders sticker emotes in original box
    assert.equal(row2Buttons.length, 1);
    assert.equal(row2Buttons[0].textContent, '查看原文');
    row2Buttons[0].click();
    assert.equal(row2Buttons[0].textContent, '收起原文');
    const row2OrigBox = collectBy(elements.commentsList.children[1], (n) => n.classList?.contains('comment-translation'))[0];
    const origStickerImg = row2OrigBox.children.find((n) => n.tagName === 'IMG');
    assert.ok(origStickerImg);
    assert.equal(origStickerImg.src, 'https://i0.hdslb.com/bfs/emote/sticker.png');
    assert.match(origStickerImg.className, /comment-emote-lg/);
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('non-Chinese sourceLang tracks translate to non-Chinese targets and ASR clears nativeMatchesTarget lock', async () => {
  assert.equal(needsTranslation('Hello everyone', 'fr', { sourceLang: 'en-US' }), true);
  assert.equal(needsTranslation('Hola a todos', 'en', { sourceLang: 'es' }), true);
  assert.equal(needsTranslation('Привет мир', 'en'), true);
  assert.equal(needsTranslation('مرحبا', 'en'), true);
  assert.equal(needsTranslation('BGM', 'en', { sourceLang: 'zh-CN' }), false);

  let backendCalls = 0;
  const mockTr = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch) => {
        backendCalls += 1;
        return batch.map((txt) => ({ translation_text: `TR(${txt.trim()})` }));
      };
      fn.backend = 'node-llama-cpp';
      fn.modelLabel = 'Index-Translate-2B.Q4_K_M.gguf';
      return fn;
    },
  });
  const enToFr = await mockTr.translateTexts(['Hello everyone'], {
    mode: 'subtitle',
    targetLang: 'fr',
    sourceLang: 'en-US',
  });
  assert.equal(backendCalls, 1);
  assert.match(enToFr.translations[0], /^TR\(/);

  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const translateBodies = [];

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.startsWith('/api/subtitles')) {
      return new Response(JSON.stringify({
        ok: true,
        needLogin: false,
        hasCookie: true,
        tracks: [{ id: '2', lan: 'en-US', lanDoc: 'English', aiType: 0, isAi: false }],
        selectedLan: 'en-US',
        selectedLanDoc: 'English',
        items: [{ index: 0, from: 0, to: 3, content: 'Hello everyone' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr.startsWith('/api/asr/start')) {
      return new Response(JSON.stringify({
        ok: true,
        asr: {
          state: 'ready',
          processedSec: 5,
          durationSec: 5,
          newItems: [{ index: 0, from: 0, to: 3, content: '大家好欢迎收看' }],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr.startsWith('/api/translate')) {
      const parsed = JSON.parse(init.body || '{}');
      translateBodies.push(parsed);
      return new Response(JSON.stringify({
        ok: true,
        translations: parsed.texts.map((x) => `TR:${x}`),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  const makeClassList = () => {
    const classes = new Set();
    return {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
        return classes.has(c);
      },
    };
  };
  const makeNode = (tag = 'div') => {
    const classList = makeClassList();
    let clsStr = '';
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return clsStr; },
      set className(v) {
        clsStr = String(v);
        clsStr.split(/\s+/).filter(Boolean).forEach((c) => classList.add(c));
      },
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      children: [],
      style: {},
      attributes: {},
      listeners: {},
      classList,
      setAttribute(k, v) { this.attributes[k] = String(v); },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      click() { this.listeners.click?.(); },
      appendChild(c) { this.children.push(c); return c; },
      append(...n) { this.children.push(...n); },
      querySelector() { return null; },
    };
    return node;
  };
  globalThis.document = {
    createDocumentFragment: () => makeNode('frag'),
    createElement: (tag) => makeNode(tag),
  };

  try {
    const elements = {
      subtitleOverlay: makeNode('div'),
      videoPlayer: { currentTime: 0, addEventListener() {}, removeEventListener() {} },
      lmtSourcePinText: makeNode('span'),
      lmtPinSourceOut: makeNode('span'),
      lmtSourcePins: makeNode('div'),
      lmtPinTranslateIn: makeNode('span'),
      lmtPinTranslateOut: makeNode('span'),
      lmtTranslatePins: makeNode('div'),
      lmtTranslatePinText: makeNode('span'),
      lmtOutputPinText: makeNode('span'),
      lmtPinOutputIn: makeNode('span'),
      lmtOutputPins: makeNode('div'),
      lmtModeAsrBtn: makeNode('button'),
      lmtNativeTrackList: makeNode('div'),
      subtitlesSummaryHint: makeNode('span'),
      translateAllSubtitlesBtn: makeNode('button'),
      downloadSubtitlesBtn: makeNode('button'),
    };
    const state = {
      data: { bvid: 'BV1XFyazBEvL', sessionId: 'sess-cross' },
      siteLang: 'fr',
      siteLoggedIn: true,
      subtitleEnabled: true,
      subtitleTranslateEnabled: true,
      subtitleBilingual: true,
    };
    let warmupCount = 0;
    const controller = createSubtitleController({
      elements,
      state,
      savePrefs: () => {},
      warmupTranslator: () => { warmupCount += 1; },
      updateTranslatorTooltip: () => {},
    });

    // Only en-US track exists on a French target -> MT MUST activate with sourceLang forwarded
    await controller.loadSubtitles('sess-cross');
    assert.equal(elements.lmtTranslatePins.classList.contains('is-ok'), true);
    assert.equal(elements.translateAllSubtitlesBtn.classList.contains('hidden'), false);
    assert.equal(warmupCount, 1);

    elements.translateAllSubtitlesBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(translateBodies[0].targetLang, 'fr');
    assert.equal(translateBodies[0].sourceLang, 'en-US');

    // Switching siteLang to 'en' matches en-US -> MT turns off; switching to ASR must clear nativeMatchesTarget lock!
    state.siteLang = 'en';
    controller.setTargetLang('en');
    assert.equal(elements.lmtTranslatePinText.textContent, '无需翻译');

    elements.lmtModeAsrBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(elements.lmtTranslatePins.classList.contains('is-ok'), true);
    assert.equal(elements.translateAllSubtitlesBtn.classList.contains('hidden'), false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('downloadFileWithProgress rejects truncated downloads and ensureGgufModel replaces 0-byte placeholders', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-dl-hardening-'));
  try {
    const dest = path.join(tmpDir, 'partial.bin');
    await assert.rejects(
      () =>
        downloadFileWithProgress({
          url: 'https://example.com/model.gguf',
          destPath: dest,
          fetchFn: async () =>
            new Response('short', {
              status: 200,
              headers: { 'Content-Length': '1000' },
            }),
        }),
      /Incomplete download/
    );
    await assert.rejects(() => fs.stat(dest), { code: 'ENOENT' });
    await assert.rejects(() => fs.stat(`${dest}.part`), { code: 'ENOENT' });

    // A 0-byte GGUF file must NOT count as downloaded and must trigger a clean fetch
    const ggufPath = path.join(tmpDir, 'Index-Translate-2B.Q4_K_M.gguf');
    await fs.writeFile(ggufPath, '');
    assert.equal(isGgufModelDownloaded(tmpDir), false);

    let fetches = 0;
    const resolved = await ensureGgufModel(tmpDir, '', {
      fetchFn: async () => {
        fetches += 1;
        return new Response('valid-gguf-bytes', {
          status: 200,
          headers: { 'Content-Length': String('valid-gguf-bytes'.length) },
        });
      },
    });
    assert.equal(fetches, 1);
    assert.equal(resolved, ggufPath);
    assert.equal(isGgufModelDownloaded(tmpDir), true);
    assert.equal(await fs.readFile(ggufPath, 'utf8'), 'valid-gguf-bytes');

    // Auth manager atomic persist saves valid JSON cleanly across reloads
    const authPath = path.join(tmpDir, 'nested/bilibili-auth.json');
    const auth1 = createAuthManager({ persistPath: authPath });
    await auth1.setManualCookie('SESSDATA=atomic_sess; DedeUserID=9', { verify: false });
    const auth2 = createAuthManager({ persistPath: authPath });
    await auth2.load();
    assert.equal(auth2.getActiveCookie(), 'SESSDATA=atomic_sess; DedeUserID=9');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('persistent SQLite translation cache and ASR transcript cache survive restarts and allow force re-run', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-persist-'));
  try {
    const cacheDb = path.join(tmpDir, 'translation-cache.sqlite');
    let trCalls1 = 0;
    const t1 = createTranslator({
      cachePersistPath: cacheDb,
      maxCacheSize: 50,
      maxPersistentCacheSize: 5,
      loadPipeline: async () => async (batch) => {
        trCalls1 += 1;
        return batch.map((s) => ({ translation_text: `EN(${s.trim()})` }));
      },
    });

    const first = await t1.translateTexts(['测试缓存一', '测试缓存二'], { mode: 'subtitle', targetLang: 'en' });
    assert.deepEqual(first.translations, ['EN(测试缓存一)', 'EN(测试缓存二)']);
    assert.equal(first.translatedCount, 2);
    assert.equal(trCalls1, 1);
    await t1.shutdown();

    // Fresh translator instance after restart serves persisted rows without invoking the model
    let trCalls2 = 0;
    const t2 = createTranslator({
      cachePersistPath: cacheDb,
      loadPipeline: async () => async (batch) => {
        trCalls2 += 1;
        return batch.map((s) => ({ translation_text: `NEW(${s.trim()})` }));
      },
    });
    const second = await t2.translateTexts(['测试缓存一'], { mode: 'subtitle', targetLang: 'en' });
    assert.deepEqual(second.translations, ['EN(测试缓存一)']);
    assert.equal(second.cachedCount, 1);
    assert.equal(second.translatedCount, 0);
    assert.equal(trCalls2, 0);
    assert.equal(t2.getStatus().persistentCache, true);
    assert.equal(t2.getStatus().cacheSize, 2);
    await t2.shutdown();

    // ASR disk transcript cache persistence + force bypass test
    const transcriptDir = path.join(tmpDir, 'asr-transcripts');
    const asrModelDir = path.join(tmpDir, 'asr-models');
    const modelPaths = getAsrModelPaths(asrModelDir);
    await fs.mkdir(modelPaths.senseVoiceDir, { recursive: true });
    await fs.writeFile(modelPaths.vadModelPath, 'vad');
    await fs.writeFile(modelPaths.senseVoiceModelPath, 'model');
    await fs.writeFile(modelPaths.tokensPath, 'tokens');

    let decodeRuns = 0;
    const makeAsrDeps = () => ({
      cacheDir: asrModelDir,
      transcriptCacheDir: transcriptDir,
      fetchFn: async () => new Response(Buffer.from('audio'), { status: 200 }),
      loadSherpaModule: async () => ({
        OfflineRecognizer: {
          async createAsync() {
            return {
              createStream: () => ({ acceptWaveform() {} }),
              async decodeAsync() {
                decodeRuns += 1;
                return { text: decodeRuns === 1 ? '第一遍识音。' : '强制重新识音。' };
              },
            };
          },
        },
        Vad: class {
          constructor() { this.items = []; }
          acceptWaveform() {}
          flush() { this.items.push({ start: 0, samples: new Float32Array(16000) }); }
          isEmpty() { return this.items.length === 0; }
          front() { return this.items[0]; }
          pop() { this.items.shift(); }
        },
      }),
      spawnFn: () => {
        const cp = new EventEmitter();
        cp.stdin = new PassThrough();
        cp.stdin.on('error', () => {});
        cp.stdout = new PassThrough();
        cp.stderr = new PassThrough();
        cp.killed = false;
        cp.exitCode = null;
        cp.kill = () => { cp.killed = true; cp.exitCode = 0; };
        cp.stdin.on('finish', () => {
          cp.stdout.push(Buffer.alloc(3072));
          cp.stdout.push(null);
          setTimeout(() => {
            cp.exitCode = 0;
            cp.emit('close', 0);
          }, 10);
        });
        return cp;
      },
    });

    const asr1 = createAsrService(makeAsrDeps());
    const sessionA = {
      bvid: 'BV1persist01',
      aid: 12345,
      cid: 67890,
      duration: 10,
      audioStreams: [{ id: 30216, bandwidth: 64000, candidateUrls: ['https://cdn.example/a.m4s'] }],
    };
    const job1 = asr1.startJob(sessionA);
    for (let i = 0; i < 40 && job1.state !== 'ready'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(job1.state, 'ready');
    assert.equal(job1.items[0].content, '第一遍识音。');
    assert.equal(decodeRuns, 1);
    await asr1.shutdown();

    // New ASR instance after restart serves cached transcript instantly even if network/models fail
    const asr2 = createAsrService({
      cacheDir: asrModelDir,
      transcriptCacheDir: transcriptDir,
      fetchFn: async () => { throw new Error('Should not fetch audio when transcript is cached'); },
      loadSherpaModule: async () => { throw new Error('Should not load sherpa when transcript is cached'); },
    });
    const sessionB = {
      bvid: 'BV1persist01',
      aid: 12345,
      cid: 67890,
      duration: 10,
      audioStreams: [{ id: 30216, bandwidth: 64000, candidateUrls: ['https://cdn.example/a.m4s'] }],
    };
    const job2 = asr2.startJob(sessionB);
    assert.equal(job2.state, 'ready');
    assert.equal(job2.items[0].content, '第一遍识音。');
    await asr2.shutdown();

    // Force restart bypasses cached file and overwrites it with fresh ASR output
    const asr3 = createAsrService(makeAsrDeps());
    const sessionC = { ...sessionB };
    const job3 = asr3.startJob(sessionC, { force: true });
    for (let i = 0; i < 40 && job3.state !== 'ready'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(job3.state, 'ready');
    assert.equal(job3.items[0].content, '强制重新识音。');
    assert.equal(decodeRuns, 2);
    await asr3.shutdown();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


test('translator never downloads implicitly and installs / uninstalls its model on request', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-translate-model-'));
  const savedBaseUrl = process.env.TRANSLATOR_BASE_URL;
  const savedModelPath = process.env.LLAMA_MODEL_PATH;
  delete process.env.TRANSLATOR_BASE_URL;
  delete process.env.LLAMA_MODEL_PATH;
  try {
    await assert.rejects(requireGgufModel(tmpDir), (err) => err.code === 'MODEL_NOT_INSTALLED' && err.category === 'translate');

    let releaseDownload;
    const disposed = [];
    const translator = createTranslator({
      cacheDir: tmpDir,
      loadPipeline: async (cacheDir) => {
        await requireGgufModel(cacheDir);
        const runner = async (batch) => batch.map(() => ({ translation_text: 'hello world' }));
        runner.dispose = async () => { disposed.push(true); };
        return runner;
      },
      installGgufFn: async (cacheDir, _explicit, { onProgress, signal }) => {
        onProgress({ receivedBytes: 50, totalBytes: 100, percent: 50, file: 'model.gguf' });
        await new Promise((resolve, reject) => {
          releaseDownload = resolve;
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
        const target = path.join(cacheDir, 'Index-Translate-2B.Q4_K_M.gguf');
        await fs.writeFile(target, 'gguf-bytes');
        return target;
      },
    });

    assert.equal(translator.getModelInfo().state, 'not_installed');
    await assert.rejects(
      translator.translateTexts(['你好世界'], { targetLang: 'en' }),
      (err) => err.code === 'MODEL_NOT_INSTALLED'
    );
    assert.equal(translator.getStatus().state, 'not_installed');
    assert.equal(translator.getStatus().errorCode, 'MODEL_NOT_INSTALLED');

    // cancel an install in progress
    const cancelled = translator.installModel();
    assert.equal(translator.getModelInfo().state, 'downloading');
    assert.equal(translator.getModelInfo().download.percent, 50);
    translator.cancelInstall();
    await assert.rejects(cancelled);
    assert.equal(translator.getModelInfo().state, 'not_installed');
    assert.equal(translator.getModelInfo().error, null);

    // full install, then use, then uninstall
    const installing = translator.installModel();
    assert.equal(translator.installModel(), installing, 'concurrent installs share one download');
    await new Promise((r) => setImmediate(r));
    releaseDownload();
    await installing;
    assert.equal(translator.getModelInfo().installed, true);
    const result = await translator.translateTexts(['你好世界'], { targetLang: 'en' });
    assert.equal(result.translations[0], 'hello world');
    assert.equal(translator.getModelInfo().state, 'in_use');

    await translator.uninstallModel();
    assert.equal(disposed.length, 1);
    assert.equal(translator.getModelInfo().state, 'not_installed');
    assert.equal(isGgufModelDownloaded(tmpDir), false);

    const external = createTranslator({ cacheDir: tmpDir, engine: 'openai', baseUrl: 'http://127.0.0.1:1' });
    assert.equal(external.getModelInfo().managed, false);
    assert.equal(external.getModelInfo().installed, true);
    await assert.rejects(external.uninstallModel());
  } finally {
    if (savedBaseUrl !== undefined) process.env.TRANSLATOR_BASE_URL = savedBaseUrl;
    if (savedModelPath !== undefined) process.env.LLAMA_MODEL_PATH = savedModelPath;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ASR service reports a missing model on jobs and installs / uninstalls model files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-asr-model-'));
  try {
    await assert.rejects(requireAsrModels(tmpDir), (err) => err.code === 'MODEL_NOT_INSTALLED' && err.category === 'asr');

    const service = createAsrService({
      cacheDir: tmpDir,
      idleTimeoutMs: 0,
      installModelsFn: async (cacheDir, { onProgress }) => {
        const paths = getAsrModelPaths(cacheDir);
        await fs.mkdir(paths.senseVoiceDir, { recursive: true });
        onProgress({ receivedBytes: 1, totalBytes: 2, percent: 50, file: 'model.int8.onnx' });
        await fs.writeFile(paths.vadModelPath, 'vad');
        await fs.writeFile(paths.senseVoiceModelPath, 'model');
        await fs.writeFile(paths.tokensPath, 'tokens');
        return paths;
      },
    });

    const job = service.startJob({ duration: 10, bvid: 'BV1xx411c7mD', cid: 1 });
    for (let i = 0; i < 50 && job.state !== 'error'; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const status = service.formatJobStatus(job, 0);
    assert.equal(status.state, 'error');
    assert.equal(status.errorCode, 'MODEL_NOT_INSTALLED');
    assert.equal(service.getModelInfo().state, 'not_installed');

    await service.installModel();
    assert.equal(isAsrModelsDownloaded(tmpDir), true);
    assert.equal(service.getModelInfo().state, 'installed');
    assert.ok(service.getModelInfo().sizeBytes > 0);

    await service.uninstallModel();
    assert.equal(isAsrModelsDownloaded(tmpDir), false);
    assert.equal(service.getModelInfo().state, 'not_installed');
    assert.deepEqual(await fs.readdir(tmpDir), []);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('/api/models lists categories, guards writes, and /api/translate reports a missing model', async () => {
  const calls = [];
  const makeOwner = (id, category) => ({
    getModelInfo: () => ({ id, category, name: id, managed: true, installed: false, state: 'not_installed', sizeBytes: 1 }),
    installModel: async () => { calls.push(['install', id]); },
    uninstallModel: async () => { calls.push(['uninstall', id]); },
    cancelInstall: () => { calls.push(['cancel', id]); },
  });
  const { ModelNotInstalledError } = await import('../src/bilibili/models.js');
  const translator = {
    ...makeOwner('tr-model', 'translate'),
    getStatus: () => ({ state: 'not_installed' }),
    translateTexts: async () => { throw new ModelNotInstalledError('translate', '未安装翻译模型'); },
  };
  const asrService = { ...makeOwner('asr-model', 'asr'), getModelStatus: () => ({}) };
  const server = createAppServer({ host: '127.0.0.1', port: 0, translator, asrService });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body, headers = {}) => fetch(`${base}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  try {
    const list = await (await fetch(`${base}/api/models`)).json();
    assert.deepEqual(list.categories.map((c) => [c.id, c.models.map((m) => m.id)]), [['asr', ['asr-model']], ['translate', ['tr-model']]]);

    assert.equal((await post('/api/models/install', { id: 'tr-model' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal(calls.length, 0);

    assert.equal((await post('/api/models/install', { id: 'tr-model' })).status, 200);
    assert.equal((await post('/api/models/cancel', { id: 'tr-model' })).status, 200);
    assert.equal((await post('/api/models/uninstall', { id: 'asr-model' })).status, 200);
    assert.equal((await post('/api/models/uninstall', { id: 'nope' })).status, 404);
    assert.deepEqual(calls, [['install', 'tr-model'], ['cancel', 'tr-model'], ['uninstall', 'asr-model']]);

    const tr = await post('/api/translate', { texts: ['你好'], targetLang: 'en' });
    const trJson = await tr.json();
    assert.equal(tr.status, 409);
    assert.equal(trJson.code, 'MODEL_NOT_INSTALLED');
    assert.equal(trJson.category, 'translate');
  } finally {
    server.close();
  }
});

test('multi-user HttpOnly auth session isolation separates logins, subtitle caches, and disk files per browser', async () => {
  assert.equal(isValidAuthSessionId('../etc/passwd'), false);
  assert.equal(isValidAuthSessionId('a1b2c3d4e5f60718293a4b5c6d7e8f90'), true);

  const sessionsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-multi-auth-'));
  const store = createAuthSessionStore({ sessionsDir });
  await assert.rejects(() => store.getManager('../bad'), /Invalid auth session id/);

  const verifyCookieFn = async (cookie) => {
    if (cookie.includes('tok_user_a')) return { isLogin: true, user: { mid: 111, uname: 'Alice', face: '' } };
    if (cookie.includes('tok_user_b')) return { isLogin: true, user: { mid: 222, uname: 'Bob', face: '' } };
    return { isLogin: false, user: null };
  };
  const authFetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/x/web-interface/nav')) {
      const ck = init.headers?.Cookie || '';
      const nav = await verifyCookieFn(ck);
      return new Response(
        JSON.stringify({ code: 0, data: nav.isLogin ? { isLogin: true, ...nav.user } : { isLogin: false } }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };
  const serverOpts = () => ({
    host: '127.0.0.1',
    port: 0,
    authSessionsDir: sessionsDir,
    authFetcher,
    extractVideoFn: async (_input, { cookie }) => ({
      bvid: 'BV1multi0001',
      aid: 555,
      cid: 666,
      pageNumber: 1,
      timestamp: 0,
      title: 'Multi User Video',
      partTitle: '',
      description: '',
      thumbnailUrl: '',
      duration: 20,
      pubdate: 0,
      uploader: { mid: 1, name: 'Up', avatarUrl: '' },
      stats: {},
      pages: [],
      relatedVideos: [],
      customCookie: cookie,
      deliveryMode: 'dash',
      videoStreams: [],
      audioStreams: [],
      durlStreams: [],
      mechanism: { mode: cookie ? 'cookie' : 'try_look' },
    }),
    fetchSubtitlesFn: async ({ cookie }) => ({
      needLogin: !cookie,
      hasCookie: Boolean(cookie),
      tracks: cookie ? [{ lan: 'zh-CN', lanDoc: '中文', isAi: false }] : [],
      selectedLan: cookie ? 'zh-CN' : null,
      selectedLanDoc: cookie ? '中文' : '',
      items: cookie ? [{ index: 0, from: 0, to: 2, content: `sub:${cookie}` }] : [],
    }),
  });

  const makeBrowser = (getBase) => {
    const jar = new Map();
    const lastSetHeaders = [];
    const req = async (urlPath, init = {}) => {
      const headers = { ...(init.headers || {}) };
      if (jar.size > 0) {
        headers.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      }
      const res = await fetch(`${getBase()}${urlPath}`, { ...init, headers });
      const scList = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const sc of scList) {
        lastSetHeaders.push(sc);
        const pair = String(sc).split(';')[0] || '';
        const eq = pair.indexOf('=');
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      return res;
    };
    return { req, jar, lastSetHeaders };
  };

  let server1 = createAppServer(serverOpts());
  await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
  let base = `http://127.0.0.1:${server1.address().port}`;
  const browserA = makeBrowser(() => base);
  const browserB = makeBrowser(() => base);

  try {
    // Both browsers get separate HttpOnly SameSite=Lax cookies on initial load
    const stA1 = await (await browserA.req('/api/status')).json();
    const stB1 = await (await browserB.req('/api/status')).json();
    assert.equal(stA1.auth.loggedIn, false);
    assert.equal(stB1.auth.loggedIn, false);
    assert.notEqual(browserA.jar.get('biliweb_sid'), browserB.jar.get('biliweb_sid'));
    assert.match(browserA.lastSetHeaders[0], /HttpOnly/i);
    assert.match(browserA.lastSetHeaders[0], /SameSite=Lax/i);

    // Browser A logs in as Alice; Browser B must stay logged out and isolated!
    const loginA = await (await browserA.req('/api/auth/cookie', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookie: 'SESSDATA=tok_user_a; DedeUserID=111' }),
    })).json();
    assert.equal(loginA.auth.user.uname, 'Alice');

    const stB2 = await (await browserB.req('/api/auth/status')).json();
    assert.equal(stB2.auth.loggedIn, false);

    // Browser B logs in as Bob; Browser A must still be Alice!
    const loginB = await (await browserB.req('/api/auth/cookie', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookie: 'SESSDATA=tok_user_b; DedeUserID=222' }),
    })).json();
    assert.equal(loginB.auth.user.uname, 'Bob');

    const stA2 = await (await browserA.req('/api/auth/status')).json();
    assert.equal(stA2.auth.user.uname, 'Alice');

    // Both extract & fetch subtitles with their own isolated cookies
    const exA = await (await browserA.req('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'BV1multi0001' }),
    })).json();
    const exB = await (await browserB.req('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'BV1multi0001' }),
    })).json();
    const subA = await (await browserA.req(`/api/subtitles?session=${exA.data.sessionId}`)).json();
    const subB = await (await browserB.req(`/api/subtitles?session=${exB.data.sessionId}`)).json();
    assert.match(subA.items[0].content, /tok_user_a/);
    assert.match(subB.items[0].content, /tok_user_b/);

    // Browser A logs out -> Browser B remains logged in as Bob!
    await browserA.req('/api/auth/logout', { method: 'POST' });
    assert.equal((await (await browserA.req('/api/auth/status')).json()).auth.loggedIn, false);
    assert.equal((await (await browserB.req('/api/auth/status')).json()).auth.user.uname, 'Bob');

    // Restart server -> Browser B reloads Bob from disk; brand-new Browser C starts logged out!
    await new Promise((resolve) => server1.close(resolve));
    const server2 = createAppServer(serverOpts());
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server2.address().port}`;
    try {
      const stBAfterRestart = await (await browserB.req('/api/auth/status')).json();
      assert.equal(stBAfterRestart.auth.loggedIn, true);
      assert.equal(stBAfterRestart.auth.user.uname, 'Bob');

      const browserC = makeBrowser(() => base);
      const stC = await (await browserC.req('/api/auth/status')).json();
      assert.equal(stC.auth.loggedIn, false);
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  } finally {
    await fs.rm(sessionsDir, { recursive: true, force: true });
  }
});

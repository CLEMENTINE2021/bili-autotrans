import os from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';

import { doesSubtitleTrackMatchLang, scoreSubtitleTrackMatch } from '../public/langDetect.js';
import { buildWebVttContent, findActiveSubtitles, formatVttTimestamp } from '../public/subtitleRenderer.js';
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
  fetchWithTimeout,
  getDefaultCookies,
  normalizeCookieInput,
  resetVisitorSession,
  RiskControlError,
} from '../src/bilibili/cookies.js';
import { encodeToBase64SubString, forgeDevice, getDmImgParams } from '../src/bilibili/deviceForger.js';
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
import { buildSearchUrl, normalizeSearchItem, parseDurationString } from '../src/bilibili/search.js';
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

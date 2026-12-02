import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createAppServer } from '../src/server.js';
import { createAuthSessionStore, isValidAuthSessionId } from '../src/bilibili/auth.js';
import { pickPreferredSubtitleTrack } from '../src/bilibili/subtitles.js';
import { buildIndexTranslateMessages, createTranslator } from '../src/bilibili/translator.js';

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

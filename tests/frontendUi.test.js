import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildBilibiliVideoUrl,
  buildBiliLocaleJson,
  getBilibiliUrlLabel,
  looksLikeChineseLeakForJa,
  needsResidualTranslation,
  NON_JIS_SIMPLIFIED_CHARS,
} from '../public/langDetect.js';
import { SubtitleRenderer } from '../public/subtitleRenderer.js';
import {
  createI18n,
  formatCompactCount,
  formatLanguageOptionLabel,
  interpolate,
} from '../public/i18n.js';
import { createAuthController } from '../public/authUi.js';
import { createCommentsController } from '../public/commentsUi.js';
import { createSubtitleController } from '../public/subtitleUi.js';
import { pickPreferredSubtitleTrack } from '../src/bilibili/subtitles.js';
import { createTranslator, needsTranslation, TARGET_LANGUAGES } from '../src/bilibili/translator.js';


/** All stylesheets in the order index.html links them, joined into one string. */
async function readStylesheets() {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const hrefs = [...html.matchAll(/<link rel="stylesheet" href="\/([^"]+\.css)"/g)].map((m) => m[1]);
  const parts = await Promise.all(hrefs.map((href) => fs.readFile(path.resolve('public', href), 'utf8')));
  return parts.join('\n');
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
  const css = await readStylesheets();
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
    hudSubtitleBtn: makeEl('button'),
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
    assert.equal(elements.hudSubtitleBtn.getAttribute('aria-pressed'), 'true');
    elements.hudSubtitleBtn.click();
    assert.equal(state.subtitleEnabled, false);
    assert.equal(elements.hudSubtitleBtn.classList.contains('active'), false);
    assert.equal(elements.lmtSubtitleEnableBtn.getAttribute('aria-checked'), 'false');
    elements.lmtSubtitleEnableBtn.click();
    assert.equal(elements.hudSubtitleBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(elements.hudSubtitleBtn.classList.contains('active'), true);
    assert.equal(state.subtitleTranslateEnabled, true);
    assert.equal(state.subtitleBilingual, true);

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

test('header icon buttons keep their icons and accessible names when the language changes', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const header = html.match(/<header class="app-header">([\s\S]*?)<\/header>/)[1];
  for (const id of ['searchTranslateBtn', 'searchBtn', 'otherSettingsBtn', 'modelManagerBtn', 'siteLangBtn', 'accountBtn']) {
    const button = header.match(new RegExp(`<button([^>]*id="${id}"[^>]*)>([\\s\\S]*?)</button>`));
    assert.ok(button, id);
    const [, attributes, body] = button;
    // The i18n runtime replaces textContent on elements with data-i18n.
    assert.doesNotMatch(attributes, /\bdata-i18n=/, id);
    assert.match(body, /<svg [^>]*aria-hidden="true"/, id);
    assert.match(attributes + body, /aria-label=|<span[^>]*>[^<]+<\/span>/, id);
  }
});

test('Top header exposes Bilibili login button and auth modal without forbidden legacy identifiers', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await readStylesheets();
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
  assert.match(els.accountBtn.title, /小明/);
  assert.equal(els.authDot.classList.contains('ready'), true);
  assert.equal(els.accountAvatar.classList.contains('hidden'), false);
  assert.equal(state.siteLoggedIn, true);
  assert.equal(changes.length, 1);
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
  const css = await readStylesheets();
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

// Every key whose value is still the English text must be listed in the fixture, so a new UI string
// cannot ship untranslated by accident. When a value really is the same word in a language ("ASR",
// "Original"), add the key to tests/fixtures/i18n-same-as-english.json.
test('no locale silently falls back to English for a new UI string', async () => {
  const allowed = JSON.parse(await fs.readFile(path.resolve('tests/fixtures/i18n-same-as-english.json'), 'utf8'));
  const en = (await import('../public/locales/en.js')).default;
  const files = (await fs.readdir(path.resolve('public/locales'))).filter((f) => f.endsWith('.js'));
  for (const file of files) {
    const code = file.replace(/\.js$/, '');
    if (code === 'en') continue;
    const dict = (await import(`../public/locales/${file}`)).default;
    const allow = new Set(allowed[code] || []);
    const untranslated = Object.keys(en).filter((key) => dict[key] === en[key] && !allow.has(key));
    assert.deepEqual(untranslated, [], `${code}: still English`);
  }
});

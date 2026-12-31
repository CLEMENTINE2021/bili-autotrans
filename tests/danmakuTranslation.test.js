import assert from 'node:assert/strict';
import test from 'node:test';
import { DanmakuRenderer } from '../public/danmakuRenderer.js';

const item = (text, time, mode = 'scroll') => ({ text, time, mode, size: 25, officialTranslated: true });

function makeRenderer(t, translateTexts) {
  const video = Object.assign(new EventTarget(), { currentTime: 360, paused: false, playbackRate: 1 });
  const layer = { clientWidth: 800, clientHeight: 400, appendChild() {}, classList: { toggle() {} } };
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  globalThis.window = {};
  globalThis.document = { createElement: () => ({ style: {}, classList: { add() {} }, remove() {} }) };
  const renderer = new DanmakuRenderer(layer, video, { translateTexts });
  t.after(() => {
    renderer.destroy();
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  });
  return renderer;
}

test('prefetch translates only remaining Chinese and renders repeated items directly from cache', async t => {
  const calls = [];
  const r = makeRenderer(t, async (texts, lang, mode) => {
    calls.push({ texts, lang, mode });
    return ['Hello'];
  });
  r.items = [item('Hello!', 361), item('你好', 362), item('你好', 363, 'top'), item('666', 364), item('稍后', 390)];
  await r.prefetchLookahead(360);
  r.step(0, 362);
  r.step(1, 363);
  assert.deepEqual(calls, [{ texts: ['你好'], lang: 'en', mode: 'danmaku' }]);
  assert.deepEqual(r.activeScroll.map(e => e.el.textContent), ['Hello!', 'Hello']);
  assert.equal(r.activeFixed[0].el.textContent, 'Hello');
});

test('a late result updates visible XML fallback comments without duplicating in-flight requests', async t => {
  let calls = 0;
  const { promise, resolve } = Promise.withResolvers();
  const r = makeRenderer(t, () => { calls++; return promise; });
  r.items = [{ ...item('支持', 361), officialTranslated: false }];
  const pending = r.prefetchLookahead(360);
  r.step(0, 361);
  assert.equal(r.activeScroll[0].el.textContent, '支持');
  r.nextCheckMs = 0;
  await r.prefetchLookahead(361);
  resolve(['Support']);
  await pending;
  assert.equal(calls, 1);
  assert.equal(r.activeScroll[0].el.textContent, 'Support');
});

test('seek, language change and model removal discard stale translations', async t => {
  const r = makeRenderer(t, async () => ['Old result']);
  for (const cancel of [() => r.resyncToCurrentTime(), () => r.setTargetLang('de'), () => r.setTranslateEnabled(false)]) {
    r.items = [item('你好', 361)];
    const pending = r.prefetchLookahead(360);
    const { signal } = r.translationRequest;
    cancel();
    await pending;
    assert.equal(signal.aborted, true);
    assert.equal(r.translationCache.size, 0);
  }
  await r.prefetchLookahead(360);
  assert.equal(r.translationCache.size, 0);
});

test('original Chinese, valid Japanese and disabled danmaku do not use the model', async t => {
  let calls = 0;
  const r = makeRenderer(t, async () => { calls++; return []; });
  r.setTargetLang('zh');
  r.items = [item('你好', 361)];
  await r.prefetchLookahead(360);
  r.setTargetLang('ja');
  r.items = [item('時間', 361)];
  await r.prefetchLookahead(360);
  r.setEnabled(false);
  r.items = [item('这是什么', 361)];
  await r.prefetchLookahead(360);
  assert.equal(calls, 0);
});

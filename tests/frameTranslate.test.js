import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFrameTranslator, frameBounds, frameTextLayout } from '../public/frameTranslate.js';

const line = (text, y = 10, score = 0.95) => ({ text, score, box: { x0: 10, y0: y, x1: 120, y1: y + 20 } });
const frame = (...lines) => ({ width: 640, height: 360, lines });

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const video = Object.assign(new EventTarget(), {
    paused: true, readyState: 4, videoWidth: 640, videoHeight: 360,
  });
  const state = { enabled: true, lang: 'en', errors: [], calls: [], captures: 0 };
  const controller = createFrameTranslator({
    video,
    isEnabled: () => state.enabled,
    getTargetLang: () => state.lang,
    recognize: async () => {
      state.captures++;
      return frame(line('你好'), line('误识别', 33, 0.58), line('123', 90));
    },
    translateTexts: async (texts, lang, mode, options) => {
      state.calls.push({ texts, lang, mode, options });
      return [lang === 'en' ? 'Hello' : 'Bonjour'];
    },
    render: (result) => { state.result = result; },
    setBusy: (busy) => { state.busy = busy; },
    onError: (err) => state.errors.push(err),
    ...overrides,
  });
  const emit = (name) => video.dispatchEvent(new Event(name));
  const flush = async () => {
    t.mock.timers.tick(350);
    await setImmediate();
  };
  return { state, video, controller, emit, flush };
}

test('only a settled pause captures a frame, following settings, seek and target language', async (t) => {
  const { state, video, controller, emit, flush } = setup(t);
  emit('loadeddata');
  emit('seeked');
  await flush();
  assert.equal(state.captures, 0);
  emit('pause');
  video.paused = false;
  emit('play');
  await flush();
  assert.equal(state.captures, 0);

  video.paused = true;
  state.enabled = false;
  emit('pause');
  await flush();
  assert.equal(state.captures, 0);
  state.enabled = true;
  controller.refresh();
  await flush();
  assert.equal(state.result.blocks[0].text, 'Hello');
  assert.deepEqual(state.calls[0].texts, ['你好']);
  assert.equal(state.calls[0].lang, 'en');
  assert.equal(state.calls[0].options.sourceLang, 'und');
  assert.equal(state.busy, false);

  emit('seeking');
  assert.equal(state.result, null);
  emit('seeked');
  emit('seeking');
  emit('seeked');
  await flush();
  assert.equal(state.captures, 2);
  state.lang = 'fr';
  controller.refresh({ reuseOcr: true });
  assert.equal(state.result, null);
  await flush();
  assert.equal(state.result.blocks[0].text, 'Bonjour');
  assert.equal(state.captures, 2);
  state.enabled = false;
  controller.refresh();
  assert.equal(state.result, null);
  await flush();
  assert.equal(state.captures, 2);
  state.enabled = true;
  video.ended = true;
  emit('pause');
  emit('ended');
  await flush();
  assert.equal(state.captures, 2);
});

test('resuming or switching sources discards delayed OCR and translation responses', async (t) => {
  const read = Promise.withResolvers();
  const translate = Promise.withResolvers();
  let readSignal;
  let translateSignal;
  const { state, video, emit, flush } = setup(t, {
    recognize: (_, signal) => {
      readSignal = signal;
      return read.promise;
    },
    translateTexts: (_, lang, mode, { signal }) => {
      translateSignal = signal;
      return translate.promise;
    },
  });
  emit('pause');
  await flush();
  assert.equal(state.busy, true);
  video.paused = false;
  emit('play');
  assert.equal(state.busy, false);
  assert.equal(readSignal.aborted, true);
  read.resolve(frame(line('欢迎')));
  await flush();
  assert.equal(translateSignal, undefined);

  video.paused = true;
  emit('pause');
  await flush();
  assert.equal(translateSignal.aborted, false);
  emit('emptied');
  assert.equal(translateSignal.aborted, true);
  translate.resolve(['Welcome']);
  await flush();
  assert.equal(state.result, null);
  assert.equal(state.busy, false);
  assert.deepEqual(state.errors, []);
});

test('no boxes for empty, numeric or unchanged text, missing models can be retried', async (t) => {
  const err = Object.assign(new Error('Missing'), { code: 'MODEL_NOT_INSTALLED', category: 'ocr' });
  const reads = [err, frame(), frame(line('123')), frame(line('Hello'), line('world', 34))];
  const inputs = [];
  const { state, controller, emit, flush } = setup(t, {
    recognize: async () => {
      const result = reads.shift();
      if (result instanceof Error) throw result;
      return result;
    },
    translateTexts: async (texts) => { inputs.push(texts); return texts; },
  });
  emit('pause');
  await flush();
  assert.deepEqual(state.errors, [err]);
  assert.equal(state.busy, false);
  while (reads.length) {
    controller.refresh();
    await flush();
    assert.equal(state.result, null);
  }
  assert.deepEqual(inputs, [['Hello world']]);
});

test('frame coordinates follow the contained video and reserve visible controls', () => {
  const video = { clientWidth: 1000, clientHeight: 600, videoWidth: 400, videoHeight: 800 };
  const controls = { offsetHeight: 70 };
  assert.deepEqual(frameBounds(video, controls), { left: 350, top: 0, width: 300, height: 600, bottom: 530 });
  video.videoWidth = 2000;
  assert.deepEqual(frameBounds(video, controls), { left: 0, top: 100, width: 1000, height: 400, bottom: 400 });
  assert.equal(frameBounds(video, controls, { offsetHeight: 90, offsetTop: 440 }).bottom, 336);
});

test('small frame labels follow local glyph height without a viewport-wide font minimum', () => {
  const image = { width: 1280, height: 720 };
  const block = { box: { x0: 50, y0: 25, x1: 120, y1: 35 }, lineCount: 1 };
  const normal = frameTextLayout(block, image, image);
  assert.equal(normal.fontSize, 9);
  assert.deepEqual([normal.cx, normal.cy], [85, 30]);
  const full = frameTextLayout(block, image, { width: 2560, height: 1440 });
  assert.ok(full.fontSize <= 20);
  const small = frameTextLayout(block, image, { width: 640, height: 360 });
  assert.ok(small.fontSize <= 6);
  const wider = { width: 2560, height: 720 };
  assert.equal(frameTextLayout(block, wider, wider).fontSize, normal.fontSize);
});

test('multi-line and vertical labels do not take the full box height as the font size', () => {
  const image = { width: 1280, height: 720 };
  const box = { x0: 0, y0: 0, x1: 150, y1: 60 };
  const title = frameTextLayout({ box }, image, image);
  const paragraph = frameTextLayout({ box, lineCount: 4 }, image, image);
  const vertical = frameTextLayout({ box: { ...box, x1: 15 } }, image, image);
  assert.equal(paragraph.fontSize, title.fontSize / 4);
  assert.equal(vertical.fontSize, paragraph.fontSize);
  assert.ok(vertical.maxWidth < title.maxWidth);
});

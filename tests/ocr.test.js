import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCoverOcr } from '../public/coverOcr.js';
import { createCoverTranslator, layoutBlock, normalizeCoverSettings } from '../public/coverTranslate.js';
import {
  ctcDecode,
  dbPostprocess,
  groupLines,
  layoutBoxFromQuad,
  minAreaRect,
  parseDictText,
  planDetResize,
  planRecWidth,
  scaleBoxes,
  toDetTensor,
} from '../public/ocrCore.js';
import {
  createOcrComponent,
  parseCharacterDict,
  parsePamRgba,
  resizeRgbaBilinear,
  resolveCoverImageUrl,
  resolveOcrWorkerCount,
  warpQuadRgbaBilinear,
} from '../src/bilibili/ocr.js';
import { isModelNotInstalledError } from '../src/bilibili/models.js';
import { createAppServer } from '../src/server.js';

test('planDetResize keeps the aspect ratio on a multiple of 32 and caps the long side', () => {
  assert.deepEqual(planDetResize(640, 360), { width: 640, height: 352 });
  const big = planDetResize(3840, 2160);
  assert.ok(Math.max(big.width, big.height) <= 960);
  assert.equal(big.width % 32, 0);
  assert.equal(big.height % 32, 0);
  assert.ok(planDetResize(20, 20).width >= 32);
});

test('toDetTensor writes normalized BGR planes', () => {
  const rgba = new Uint8ClampedArray([255, 0, 0, 255]); // one red pixel
  const out = toDetTensor(rgba, 1, 1);
  assert.equal(out.length, 3);
  assert.ok(out[0] < 0, 'blue plane is below the mean');
  assert.ok(out[2] > 1, 'red plane is above the mean');
});

test('dbPostprocess finds text blocks, drops weak and tiny ones, and grows boxes by the unclip distance', () => {
  const w = 40;
  const h = 20;
  const prob = new Float32Array(w * h);
  const fill = (x0, y0, x1, y1, v) => {
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) prob[y * w + x] = v;
  };
  fill(10, 8, 29, 11, 0.9); // a text line
  fill(2, 2, 3, 3, 0.9); // too small
  fill(2, 15, 12, 18, 0.45); // above the threshold but below the box score
  const boxes = dbPostprocess(prob, w, h);
  assert.equal(boxes.length, 1);
  assert.ok(boxes[0].x0 < 10 && boxes[0].x1 > 30, 'box is wider than the core');
  assert.ok(boxes[0].score > 0.85);
});

function slantedLine(width, height, { cx, cy, length, thickness, degrees }) {
  const prob = new Float32Array(width * height);
  const a = (degrees * Math.PI) / 180;
  const ux = Math.cos(a);
  const uy = Math.sin(a);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const along = (x - cx) * ux + (y - cy) * uy;
      const across = -(x - cx) * uy + (y - cy) * ux;
      if (Math.abs(along) <= length / 2 && Math.abs(across) <= thickness / 2) prob[y * width + x] = 0.95;
    }
  }
  return prob;
}

test('minAreaRect hugs a rotated bar instead of its bounding square', () => {
  const rect = minAreaRect([[0, 0], [10, 10], [8, 12], [-2, 2]]);
  assert.ok(Math.abs(rect.area - 40) < 1, `area ${rect.area}`);
  assert.ok(rect.area < 12 * 12 * 0.6, 'much smaller than the axis-aligned box');
});

test('dbPostprocess keeps a slanted line as one tight rotated box', () => {
  const prob = slantedLine(160, 120, { cx: 80, cy: 60, length: 100, thickness: 8, degrees: 30 });
  const boxes = dbPostprocess(prob, 160, 120);
  assert.equal(boxes.length, 1, 'a slanted line used to score too low inside its bounding box and vanish');
  const layout = layoutBoxFromQuad(boxes[0].quad);
  const w = layout.x1 - layout.x0;
  const h = layout.y1 - layout.y0;
  assert.ok(w > 95 && w < 125, `the line is about 100 long, got ${w}`);
  assert.ok(h < 30, `and only a few pixels tall once straightened, got ${h}`);
  const [q0, q1] = boxes[0].quad;
  const angle = (Math.atan2(q1[1] - q0[1], q1[0] - q0[0]) * 180) / Math.PI;
  assert.ok(Math.abs(angle - 30) < 4, `text direction ${angle}`);
});

test('dbPostprocess reads a steep line top to bottom and upright text left to right', () => {
  const steep = dbPostprocess(slantedLine(100, 160, { cx: 50, cy: 80, length: 110, thickness: 8, degrees: 90 }), 100, 160);
  assert.equal(steep.length, 1);
  const [s0, s1] = steep[0].quad;
  assert.ok(s1[1] - s0[1] > 100 && Math.abs(s1[0] - s0[0]) < 3, 'runs downwards');
  const flat = dbPostprocess(slantedLine(160, 100, { cx: 80, cy: 50, length: 110, thickness: 8, degrees: 0 }), 160, 100);
  const [f0, f1, , f3] = flat[0].quad;
  assert.ok(f1[0] - f0[0] > 100 && Math.abs(f1[1] - f0[1]) < 3, 'runs rightwards');
  assert.ok(f3[1] > f0[1], 'the second edge points down');
});

test('dbPostprocess returns boxes in reading order', () => {
  const w = 60;
  const h = 40;
  const prob = new Float32Array(w * h);
  const fill = (x0, y0, x1, y1) => {
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) prob[y * w + x] = 0.95;
  };
  fill(30, 25, 50, 30); // lower
  fill(34, 5, 55, 10); // upper right
  fill(4, 5, 20, 10); // upper left
  const boxes = dbPostprocess(prob, w, h);
  assert.deepEqual(boxes.map((b) => Math.round(b.x0 / 10)), [0, 3, 3]);
  assert.ok(boxes[0].y0 < boxes[2].y0);
});

test('scaleBoxes maps detector pixels back to the cover and clamps them', () => {
  const [box] = scaleBoxes([{ x0: 0, y0: 0, x1: 700, y1: 100, score: 1 }], { width: 640, height: 352 }, { width: 320, height: 176 });
  assert.equal(box.x1, 320);
  assert.equal(box.y1, 50);
});

test('planRecWidth pads short text to 320 and stretches long text up to 3200', () => {
  assert.equal(planRecWidth(100, 48), 320);
  assert.equal(planRecWidth(960, 48), 960);
  assert.equal(planRecWidth(100000, 48), 3200);
});

test('ctcDecode collapses repeats, skips blanks and averages the kept scores', () => {
  // classes: 0 blank, 1 "a", 2 "b"
  const steps = [
    [0.1, 0.8, 0.1], // a
    [0.1, 0.8, 0.1], // a (repeat)
    [0.9, 0.05, 0.05], // blank
    [0.1, 0.8, 0.1], // a again after a blank
    [0.05, 0.05, 0.9], // b
  ];
  const data = Float32Array.from(steps.flat());
  const out = ctcDecode(data, steps.length, 3, ['a', 'b']);
  assert.equal(out.text, 'aab');
  assert.ok(Math.abs(out.score - (0.8 + 0.8 + 0.9) / 3) < 1e-6);
  assert.deepEqual(parseDictText('甲\n乙\n'), ['甲', '乙']);
});

test('groupLines merges stacked lines of equal height and keeps distant text apart', () => {
  const line = (text, x0, y0, x1, y1) => ({ text, box: { x0, y0, x1, y1 } });
  const groups = groupLines([
    line('第一行', 10, 10, 110, 40),
    line('第二行', 12, 44, 108, 74),
    line('角落', 300, 200, 340, 220),
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].text, '第一行第二行');
  assert.equal(groups[0].lineCount, 2);
  assert.equal(groups[0].box.y1, 74);
});

test('parseCharacterDict reads quoted and plain YAML scalars and keeps the ideographic space', () => {
  const yaml = [
    'PostProcess:',
    '  name: CTCLabelDecode',
    '  character_dict:',
    '  - 　',
    '  - 一',
    "  - '0'",
    "  - ''''",
    '  - \'"\'',
    '  - "\\\\"',
    '  - a',
    'Other: 1',
    '',
  ].join('\n');
  assert.deepEqual(parseCharacterDict(yaml), ['　', '一', '0', "'", '"', '\\', 'a']);
  assert.throws(() => parseCharacterDict('A: 1\n'), /character_dict/);
});

test('layoutBlock wraps on word boundaries, stays readable and stays inside the cover', () => {
  const cover = { width: 640, height: 360 };
  const narrow = layoutBlock('Sorrow', { x0: 100, y0: 100, x1: 150, y1: 130 }, cover);
  assert.deepEqual(narrow.lines, ['Sorrow'], 'a word is never split');
  assert.ok(narrow.fontSize >= cover.width * 0.05);

  const long = layoutBlock(
    'Long live the day when the unworthy produce great works',
    { x0: 40, y0: 20, x1: 600, y1: 120 },
    cover,
    2
  );
  assert.ok(long.lines.length >= 2);
  for (const l of long.lines) assert.ok(!/^\s|\s$/.test(l));
  assert.ok(long.cx > 0 && long.cx < cover.width && long.cy > 0 && long.cy < cover.height);

  const edge = layoutBlock('Hello world', { x0: 0, y0: 0, x1: 40, y1: 20 }, cover);
  assert.ok(edge.cx > 0 && edge.cy > 0, 'the centre is pushed in from the corner');
});

test('layoutBlock keeps lettering readable on a small thumbnail', () => {
  const box = { x0: 40, y0: 40, x1: 200, y1: 80 };
  const large = layoutBlock('Hello', box, { width: 640, height: 360, displayWidth: 245 });
  const small = layoutBlock('Hello', box, { width: 640, height: 360, displayWidth: 120 });
  // 12 screen px at 120 px wide is 64 cover px; at 245 px wide it is 31.3.
  assert.ok(small.fontSize >= 64 - 1e-6, `small font ${small.fontSize}`);
  assert.ok(small.fontSize > large.fontSize);
});

test('layoutBlock never makes a word wider than the cover', () => {
  const box = { x0: 10, y0: 10, x1: 80, y1: 40 };
  const cover = { width: 640, height: 360, displayWidth: 60 };
  const out = layoutBlock('Internationalization', box, cover);
  assert.deepEqual(out.lines, ['Internationalization']);
  assert.ok(out.fontSize * 12 <= cover.width * 0.94 + 1e-6, `font ${out.fontSize}`);
});

test('normalizeCoverSettings falls back to "hover" for anything unknown and drops old keys', () => {
  assert.deepEqual(normalizeCoverSettings(null), { mode: 'hover' });
  assert.deepEqual(normalizeCoverSettings({ mode: 'all', display: 'always' }), { mode: 'all' });
  assert.deepEqual(normalizeCoverSettings({ mode: 'off' }), { mode: 'off' });
  assert.deepEqual(normalizeCoverSettings({ mode: 'x' }), { mode: 'hover' });
});

const createdLayers = [];

function fakeNode(tag) {
  const node = {
    tag,
    className: '',
    style: {},
    children: [],
    classes: new Set(),
    classList: { add: (c) => node.classes.add(c), remove: (c) => node.classes.delete(c) },
    setAttribute() {},
    appendChild(child) {
      node.children.push(child);
      return child;
    },
    remove() {
      node.removed = true;
    },
  };
  return node;
}

globalThis.document = {
  createElement: (tag) => {
    const node = fakeNode(tag);
    createdLayers.push(node);
    return node;
  },
};
globalThis.requestAnimationFrame = (fn) => fn();

function fakeElement() {
  const listeners = new Map();
  const el = {
    ...fakeNode('div'),
    clientWidth: 245,
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    querySelectorAll: () => el.children.filter((c) => !c.removed),
    querySelector: () => null,
    fire(type) {
      listeners.get(type)?.({ currentTarget: el });
    },
  };
  return el;
}

test('cover translator reads a cover once, reports a missing model once, and skips Chinese', async () => {
  const recognized = [];
  let ocrError = null;
  const ocr = {
    recognize: async (url) => {
      recognized.push(url);
      if (ocrError) throw ocrError;
      return { width: 640, height: 360, lines: [{ text: '你好世界', box: { x0: 10, y0: 10, x1: 200, y1: 50 } }] };
    },
    reset() {},
  };
  const translated = [];
  const missing = [];
  let lang = 'en';
  const timers = [];
  const translator = createCoverTranslator({
    ocr,
    translateTexts: async (texts) => {
      translated.push(...texts);
      return texts.map(() => 'Hello world');
    },
    getTargetLang: () => lang,
    onMissingModel: (category) => missing.push(category),
    settings: { mode: 'hover' },
    root: { dataset: {} },
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
  });

  const a = fakeElement();
  translator.attach(a, 'https://i0.hdslb.com/bfs/archive/a.jpg');
  a.fire('mouseenter');
  assert.equal(timers.length, 1, 'hovering schedules the work after a short delay');
  await timers.pop()();
  assert.deepEqual(recognized, ['https://i0.hdslb.com/bfs/archive/a.jpg']);
  assert.deepEqual(translated, ['你好世界']);
  // First the lettering as read (dashed boxes holding the original text), then the translation over it.
  const draft = createdLayers.find((n) => n.className === 'cover-tr cover-tr-draft');
  assert.ok(draft, 'the original text is shown first');
  assert.equal(draft.children[0].textContent, '你好世界');
  assert.equal(a.children.filter((c) => c.className === 'cover-tr').length, 1, 'the translation layer follows');
  assert.ok(draft.classes.has('cover-tr-leave'), 'the original-text layer fades out');

  // Same cover on another card: the stored result is reused.
  const a2 = fakeElement();
  translator.attach(a2, 'https://i0.hdslb.com/bfs/archive/a.jpg');
  a2.fire('mouseenter');
  await timers.pop()();
  assert.equal(recognized.length, 1);

  // Missing OCR model: reported once, then no more attempts until reset().
  ocrError = Object.assign(new Error('missing'), { code: 'MODEL_NOT_INSTALLED' });
  const b = fakeElement();
  translator.attach(b, 'https://i0.hdslb.com/bfs/archive/b.jpg');
  b.fire('mouseenter');
  await timers.pop()();
  const c = fakeElement();
  translator.attach(c, 'https://i0.hdslb.com/bfs/archive/c.jpg');
  c.fire('mouseenter');
  await timers.pop()();
  assert.deepEqual(missing, ['ocr']);

  // Chinese site language: nothing is scheduled.
  lang = 'zh';
  const d = fakeElement();
  translator.attach(d, 'https://i0.hdslb.com/bfs/archive/d.jpg');
  d.fire('mouseenter');
  assert.equal(timers.length, 0);
});

function tarEntry(name, data) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

function archive(entries) {
  return Buffer.concat([...entries.map(([n, d]) => tarEntry(n, Buffer.from(d))), Buffer.alloc(1024)]);
}

test('OCR component downloads both archives, verifies them and keeps only the model files and dictionary', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-test-'));
  try {
    const det = archive([
      ['PP-OCRv5_mobile_det_onnx_infer/inference.onnx', 'DETMODEL'],
      ['PP-OCRv5_mobile_det_onnx_infer/inference.yml', 'ignored'],
      ['PP-OCRv5_mobile_det_onnx_infer/.cache/huggingface/download/inference.onnx.metadata', 'junk'],
    ]);
    const rec = archive([
      ['PP-OCRv5_mobile_rec_onnx_infer/inference.onnx', 'RECMODEL'],
      ['PP-OCRv5_mobile_rec_onnx_infer/inference.yml', 'PostProcess:\n  character_dict:\n  - 甲\n  - 乙\n'],
    ]);
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const parts = [
      { key: 'det', archive: 'det.tar', sha256: sha(det), bytes: det.length },
      { key: 'rec', archive: 'rec.tar', sha256: sha(rec), bytes: rec.length },
    ];
    const bodies = { '/det.tar': det, '/rec.tar': rec };
    const fetchFn = async (url) => {
      const body = bodies[new URL(url).pathname];
      return new Response(body, { status: body ? 200 : 404, headers: { 'content-length': String(body?.length || 0) } });
    };

    const component = createOcrComponent({ dataDir: dir, fetchFn, baseUrl: 'https://models.test', parts });
    assert.equal(component.getModelInfo().installed, false);
    assert.throws(() => component.fileFor('det.onnx'), (err) => isModelNotInstalledError(err) && err.category === 'ocr');
    assert.throws(() => component.fileFor('../x'), /未知/);

    const info = await component.installModel();
    assert.equal(info.installed, true);
    assert.equal(await fs.readFile(component.fileFor('det.onnx'), 'utf8'), 'DETMODEL');
    assert.equal(await fs.readFile(component.fileFor('rec.onnx'), 'utf8'), 'RECMODEL');
    assert.equal(await fs.readFile(component.fileFor('dict.txt'), 'utf8'), '甲\n乙\n');

    await component.uninstallModel();
    assert.equal(component.getModelInfo().installed, false);

    // A tampered archive is rejected and leaves nothing behind.
    const tampered = createOcrComponent({
      dataDir: dir,
      fetchFn,
      baseUrl: 'https://models.test',
      parts: [{ ...parts[0], sha256: 'f'.repeat(64) }, parts[1]],
    });
    await assert.rejects(tampered.installModel(), /校验失败/);
    assert.equal(tampered.getModelInfo().installed, false);
    assert.match(tampered.getModelInfo().error, /校验失败/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('image helpers parse PAM RGBA, resize/warp bilinearly, and normalize hdslb URLs', () => {
  const header = Buffer.from('P7\nWIDTH 2\nHEIGHT 2\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n', 'ascii');
  const pixels = Buffer.from([
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 255, 255, 255, 0, 255,
  ]);
  const parsed = parsePamRgba(Buffer.concat([header, pixels]));
  assert.equal(parsed.width, 2);
  assert.equal(parsed.height, 2);
  assert.deepEqual([...parsed.rgba.slice(0, 4)], [255, 0, 0, 255]);

  const resized = resizeRgbaBilinear(parsed.rgba, 2, 2, 4, 4);
  assert.equal(resized.length, 4 * 4 * 4);
  assert.equal(resized[0], 255);

  const warped = warpQuadRgbaBilinear(resized, 4, 4, {
    quad: [[0, 0], [4, 0], [4, 4], [0, 4]],
  });
  assert.equal(warped.width % 16, 0);
  assert.equal(warped.rgba.length, warped.width * 48 * 4);

  assert.equal(
    resolveCoverImageUrl('https://i0.hdslb.com/bfs/archive/abc.jpg'),
    'https://i0.hdslb.com/bfs/archive/abc.jpg@640w_360h_1c.jpg'
  );
  assert.equal(
    resolveCoverImageUrl('/api/cover?url=' + encodeURIComponent('https://i1.hdslb.com/bfs/archive/xyz.png@320w_180h.webp')),
    'https://i1.hdslb.com/bfs/archive/xyz.png@320w_180h.webp'
  );
  assert.throws(() => resolveCoverImageUrl('https://example.com/evil.jpg'), /仅支持抓取 B 站封面图片/);
});

test('createOcrComponent recognizes covers on backend, deduplicates cache, and prioritizes queued jobs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-ocr-rec-'));
  try {
    const modelDir = path.join(dir, 'ocr', 'ppocr-v5-mobile');
    await fs.mkdir(modelDir, { recursive: true });
    await fs.writeFile(path.join(modelDir, 'det.onnx'), 'DET');
    await fs.writeFile(path.join(modelDir, 'rec.onnx'), 'REC');
    await fs.writeFile(path.join(modelDir, 'dict.txt'), '甲\n乙\n');

    let releaseFirstFetch;
    const firstFetchGate = new Promise((resolve) => {
      releaseFirstFetch = resolve;
    });
    const fetchOrder = [];
    let releasedCount = 0;

    const fetchFn = async (url) => {
      fetchOrder.push(url);
      if (fetchOrder.length === 1) await firstFetchGate;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    };

    const decodeImageFn = async () => ({
      width: 160,
      height: 96,
      rgba: new Uint8ClampedArray(160 * 96 * 4).fill(255),
    });

    const loadOrtModule = async () => ({
      Tensor: class Tensor {
        constructor(type, data, dims) {
          this.type = type;
          this.data = data;
          this.dims = dims;
        }
      },
      InferenceSession: {
        create: async (bytes) => {
          const kind = Buffer.from(bytes).toString('utf8');
          if (kind === 'DET') {
            return {
              inputNames: ['x'],
              outputNames: ['prob'],
              run: async (feeds) => {
                const [, , h, w] = feeds.x.dims;
                const prob = new Float32Array(h * w);
                for (let y = 16; y < 48; y += 1) {
                  for (let x = 20; x < 100; x += 1) {
                    prob[y * w + x] = 0.9;
                  }
                }
                return { prob: { data: prob, dims: [1, 1, h, w] } };
              },
              release: async () => {
                releasedCount += 1;
              },
            };
          }
          return {
            inputNames: ['x'],
            outputNames: ['logits'],
            run: async () => {
              // dict has ['甲', '乙'], so class indices are: 0=blank, 1='甲', 2='乙', 3=' '
              const classes = 4;
              const steps = 3;
              const data = new Float32Array(steps * classes).fill(-10);
              data[0 * classes + 1] = 8; // 甲
              data[1 * classes + 0] = 8; // blank
              data[2 * classes + 2] = 8; // 乙
              return { logits: { data, dims: [1, steps, classes] } };
            },
            release: async () => {
              releasedCount += 1;
            },
          };
        },
      },
    });

    const uninstalled = createOcrComponent({
      dataDir: path.join(dir, 'empty'),
      fetchFn,
      loadOrtModule,
      decodeImageFn,
    });
    await assert.rejects(
      uninstalled.recognizeCover('https://i0.hdslb.com/bfs/archive/missing.jpg'),
      (err) => isModelNotInstalledError(err) && err.category === 'ocr'
    );
    const frame = { width: 160, height: 96, rgba: new Uint8ClampedArray(160 * 96 * 4) };
    await assert.rejects(
      uninstalled.recognizeFrame(frame),
      (err) => isModelNotInstalledError(err) && err.category === 'ocr'
    );

    const component = createOcrComponent({ dataDir: dir, fetchFn, loadOrtModule, decodeImageFn });

    const p1 = component.recognizeCover('https://i0.hdslb.com/bfs/archive/one.jpg');
    const p2 = component.recognizeCover('https://i0.hdslb.com/bfs/archive/two.jpg');
    const p3 = component.recognizeCover('https://i0.hdslb.com/bfs/archive/three.jpg', { priority: true });
    const abort = new AbortController();
    const cancelled = component.recognizeFrame(frame, { signal: abort.signal });
    abort.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    releaseFirstFetch();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.width, 160);
    assert.equal(r1.height, 96);
    assert.equal(r1.lines.length, 1);
    assert.equal(r1.lines[0].text, '甲乙');
    assert.equal(r2.lines[0].text, '甲乙');
    assert.equal(r3.lines[0].text, '甲乙');

    // Priority job p3 jumped ahead of p2 while p1 was fetching.
    assert.deepEqual(fetchOrder, [
      'https://i0.hdslb.com/bfs/archive/one.jpg@640w_360h_1c.jpg',
      'https://i0.hdslb.com/bfs/archive/three.jpg@640w_360h_1c.jpg',
      'https://i0.hdslb.com/bfs/archive/two.jpg@640w_360h_1c.jpg',
    ]);

    // Equivalent raw and /api/cover-wrapped URL hit the backend cache without another fetch.
    const cached = await component.recognizeCover('/api/cover?url=' + encodeURIComponent('https://i0.hdslb.com/bfs/archive/one.jpg'));
    assert.equal(cached.lines[0].text, '甲乙');
    const recognized = await component.recognizeFrame(frame);
    assert.equal(recognized.lines[0].text, '甲乙');
    assert.equal(fetchOrder.length, 3);

    await component.uninstallModel();
    assert.equal(releasedCount, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/ocr/frame accepts only bounded RGBA frames and reports missing models', async () => {
  const frames = [];
  const ocrComponent = {
    recognizeFrame: async (image, { signal }) => {
      assert.equal(signal.aborted, false);
      frames.push(image);
      if (frames.length === 1) {
        throw Object.assign(new Error('missing'), { code: 'MODEL_NOT_INSTALLED', category: 'ocr' });
      }
      return { width: image.width, height: image.height, lines: [] };
    },
  };
  const server = createAppServer({ port: 0, ocrComponent });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/ocr/frame`;
    const pixels = new Uint8ClampedArray([42, 50, 62, 255, 2, 5, 9, 255]);
    const post = (size, body = pixels, type = 'application/octet-stream') =>
      fetch(`${url}?${size}`, { method: 'POST', headers: { 'Content-Type': type }, body });
    const size = 'width=2&height=1';
    assert.equal((await post(size, '{}', 'application/json')).status, 415);
    for (const dimensions of ['', 'width=0&height=1', 'width=1.5&height=2', 'width=1281&height=1']) {
      assert.equal((await post(dimensions)).status, 400);
    }
    assert.equal((await post(size, pixels.slice(1))).status, 400);
    assert.equal((await post(size, new Uint8Array(12))).status, 400);
    assert.equal(frames.length, 0);
    const missing = await post(size);
    assert.equal(missing.status, 409);
    assert.equal((await missing.json()).category, 'ocr');
    const response = await post(size);
    assert.deepEqual(await response.json(), { ok: true, width: 2, height: 1, lines: [] });
    assert.deepEqual(frames[1], { width: 2, height: 1, rgba: pixels });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /api/ocr/recognize and createCoverOcr keep OCR server-side and handle missing model retries', async () => {
  let installed = false;
  let callCount = 0;
  const mockOcrComponent = {
    getModelInfo: () => ({ id: 'ppocr-v5-mobile', category: 'ocr', installed }),
    recognizeCover: async (url, { priority } = {}) => {
      callCount += 1;
      if (!installed) {
        const err = new Error('封面文字识别模型尚未下载');
        err.code = 'MODEL_NOT_INSTALLED';
        err.category = 'ocr';
        err.statusCode = 409;
        throw err;
      }
      return {
        width: 640,
        height: 360,
        lines: [{ text: priority ? `PRI:${url}` : url, score: 0.99, box: { left: 0.1, top: 0.1, width: 0.4, height: 0.1 } }],
      };
    },
  };

  const server = createAppServer({ host: '127.0.0.1', port: 0, ocrComponent: mockOcrComponent });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const client = createCoverOcr({
      endpoint: `${baseUrl}/api/ocr/recognize`,
      fetchFn: fetch,
    });

    // Legacy client-side ORT and OCR model file routes are gone.
    const ortRes = await fetch(`${baseUrl}/vendor/ort/ort.wasm.bundle.min.mjs`);
    assert.equal(ortRes.status, 404);
    const fileRes = await fetch(`${baseUrl}/api/ocr/files/det.onnx`);
    assert.equal(fileRes.status, 404);

    // Uninstalled -> 409 MODEL_NOT_INSTALLED and NOT cached on the client.
    await assert.rejects(
      client.recognize('https://i0.hdslb.com/bfs/archive/demo.jpg'),
      (err) => err.code === 'MODEL_NOT_INSTALLED' && err.category === 'ocr' && err.status === 409
    );

    // Once installed on backend, retry succeeds and then caches client-side.
    installed = true;
    const ok1 = await client.recognize('https://i0.hdslb.com/bfs/archive/demo.jpg', { priority: true });
    assert.equal(ok1.width, 640);
    assert.equal(ok1.lines[0].text, 'PRI:https://i0.hdslb.com/bfs/archive/demo.jpg');
    const ok2 = await client.recognize('https://i0.hdslb.com/bfs/archive/demo.jpg');
    assert.deepEqual(ok2, ok1);
    assert.equal(callCount, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('resolveOcrWorkerCount clamps bounds and createOcrComponent processes multiple covers concurrently with priority', async () => {
  assert.equal(resolveOcrWorkerCount(null, 2), 1);
  assert.equal(resolveOcrWorkerCount(null, 4), 2);
  assert.equal(resolveOcrWorkerCount(null, 12), 4);
  assert.equal(resolveOcrWorkerCount(16, 12), 8);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-ocr-conc-'));
  try {
    const modelDir = path.join(dir, 'ocr', 'ppocr-v5-mobile');
    await fs.mkdir(modelDir, { recursive: true });
    await fs.writeFile(path.join(modelDir, 'det.onnx'), 'DET');
    await fs.writeFile(path.join(modelDir, 'rec.onnx'), 'REC');
    await fs.writeFile(path.join(modelDir, 'dict.txt'), '甲\n');

    let inFlight = 0;
    let maxInFlight = 0;
    const gates = [];
    const started = [];

    const fetchFn = async (url) => {
      started.push(url);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => gates.push(() => {
        inFlight -= 1;
        resolve();
      }));
      return new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    };

    const component = createOcrComponent({
      dataDir: dir,
      concurrency: 2,
      fetchFn,
      decodeImageFn: async () => ({ width: 64, height: 64, rgba: new Uint8ClampedArray(64 * 64 * 4).fill(255) }),
      loadOrtModule: async () => ({
        Tensor: class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } },
        InferenceSession: {
          create: async () => ({
            inputNames: ['x'],
            outputNames: ['out'],
            run: async (feeds) => {
              const [, , h, w] = feeds.x.dims;
              return { out: { data: new Float32Array(h * w), dims: [1, 1, h, w] } };
            },
            release: async () => {},
          }),
        },
      }),
    });

    assert.equal(component.getConcurrency(), 2);

    const p1 = component.recognizeCover('https://i0.hdslb.com/bfs/archive/a.jpg');
    const p2 = component.recognizeCover('https://i0.hdslb.com/bfs/archive/b.jpg');
    const p3 = component.recognizeCover('https://i0.hdslb.com/bfs/archive/c.jpg');
    const p4 = component.recognizeCover('https://i0.hdslb.com/bfs/archive/d.jpg', { priority: true });

    // Wait until the first 2 slots enter fetch simultaneously.
    while (gates.length < 2) await new Promise((r) => setTimeout(r, 5));
    assert.equal(maxInFlight, 2);

    // Release active jobs as they arrive; d (priority) must run before c.
    while (started.length < 4 || gates.length > 0) {
      if (gates.length > 0) gates.shift()();
      await new Promise((r) => setTimeout(r, 5));
    }

    await Promise.all([p1, p2, p3, p4]);
    assert.deepEqual(started, [
      'https://i0.hdslb.com/bfs/archive/a.jpg@640w_360h_1c.jpg',
      'https://i0.hdslb.com/bfs/archive/b.jpg@640w_360h_1c.jpg',
      'https://i0.hdslb.com/bfs/archive/d.jpg@640w_360h_1c.jpg',
      'https://i0.hdslb.com/bfs/archive/c.jpg@640w_360h_1c.jpg',
    ]);

    await component.shutdown();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

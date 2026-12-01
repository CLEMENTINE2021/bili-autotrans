/**
 * Web Worker that reads the text on a video cover: ONNX Runtime Web (WASM, one thread) running the PP-OCRv5
 * detector and recognizer. Models come from this server (/api/ocr/files/*) and covers from its image proxy.
 *
 * Messages in:  { type: 'init', id, ortUrl, wasmPath, files: { det, rec, dict } }
 *               { type: 'recognize', id, url }
 * Messages out: { type: 'ready'|'result'|'error', id, ... }
 */
import {
  REC_HEIGHT,
  ctcDecode,
  dbPostprocess,
  isVerticalCrop,
  parseDictText,
  planDetResize,
  planRecWidth,
  scaleBoxes,
  toDetTensor,
  toRecTensor,
} from './ocrCore.js?v=1';

const MAX_BOXES = 40;
const MIN_TEXT_SCORE = 0.5;

let ort = null;
let detSession = null;
let recSession = null;
let dict = [];
let initPromise = null;

async function fetchBytes(url) {
  const res = await fetch(url);
  if (!res.ok) {
    let code = '';
    try {
      code = (await res.json())?.code || '';
    } catch {
      // not JSON
    }
    const err = new Error(`HTTP ${res.status}`);
    err.code = code;
    err.status = res.status;
    throw err;
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function init({ ortUrl, wasmPath, files }) {
  ort = await import(ortUrl);
  ort.env.wasm.wasmPaths = wasmPath;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  const [detBytes, recBytes, dictBytes] = await Promise.all([
    fetchBytes(files.det),
    fetchBytes(files.rec),
    fetchBytes(files.dict),
  ]);
  const options = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  detSession = await ort.InferenceSession.create(detBytes, options);
  recSession = await ort.InferenceSession.create(recBytes, options);
  dict = parseDictText(new TextDecoder().decode(dictBytes));
}

function ensureInit(message) {
  if (!initPromise) {
    initPromise = init(message).catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

async function detect(bitmap) {
  const plan = planDetResize(bitmap.width, bitmap.height);
  const canvas = new OffscreenCanvas(plan.width, plan.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, plan.width, plan.height);
  const { data } = ctx.getImageData(0, 0, plan.width, plan.height);
  const input = new ort.Tensor('float32', toDetTensor(data, plan.width, plan.height), [1, 3, plan.height, plan.width]);
  const out = await detSession.run({ [detSession.inputNames[0]]: input });
  const map = out[detSession.outputNames[0]];
  const boxes = dbPostprocess(map.data, plan.width, plan.height);
  return scaleBoxes(boxes, plan, { width: bitmap.width, height: bitmap.height });
}

/** Crops a box out of the cover, turns vertical text upright, and scales it to the recognizer's height. */
function cropForRecognition(bitmap, box) {
  const sx = Math.max(0, Math.floor(box.x0));
  const sy = Math.max(0, Math.floor(box.y0));
  const sw = Math.max(1, Math.min(bitmap.width - sx, Math.ceil(box.x1 - box.x0)));
  const sh = Math.max(1, Math.min(bitmap.height - sy, Math.ceil(box.y1 - box.y0)));

  let source = bitmap;
  let srcX = sx;
  let srcY = sy;
  let srcW = sw;
  let srcH = sh;
  if (isVerticalCrop(sw, sh)) {
    const turned = new OffscreenCanvas(sh, sw);
    const tctx = turned.getContext('2d');
    tctx.translate(0, sw);
    tctx.rotate(-Math.PI / 2);
    tctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    source = turned;
    srcX = 0;
    srcY = 0;
    srcW = sh;
    srcH = sw;
  }

  const width = planRecWidth(srcW, srcH);
  const contentWidth = Math.min(width, Math.max(1, Math.ceil((REC_HEIGHT * srcW) / srcH)));
  const canvas = new OffscreenCanvas(width, REC_HEIGHT);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, srcX, srcY, srcW, srcH, 0, 0, contentWidth, REC_HEIGHT);
  const { data } = ctx.getImageData(0, 0, width, REC_HEIGHT);
  return { tensor: toRecTensor(data, width, REC_HEIGHT, contentWidth), width };
}

async function recognizeBox(bitmap, box) {
  const { tensor, width } = cropForRecognition(bitmap, box);
  const input = new ort.Tensor('float32', tensor, [1, 3, REC_HEIGHT, width]);
  const out = await recSession.run({ [recSession.inputNames[0]]: input });
  const result = out[recSession.outputNames[0]];
  const [, steps, classes] = result.dims;
  // The training dictionary gets one more entry (a space) after its last character.
  if (classes === dict.length + 2) dict.push(' ');
  return ctcDecode(result.data, steps, classes, dict);
}

async function recognize({ url }) {
  const res = await fetch(url);
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const bitmap = await createImageBitmap(await res.blob());
  try {
    const boxes = (await detect(bitmap)).slice(0, MAX_BOXES);
    const lines = [];
    for (const box of boxes) {
      const { text, score } = await recognizeBox(bitmap, box);
      if (text.trim() && score >= MIN_TEXT_SCORE) lines.push({ text, score, box });
    }
    return { width: bitmap.width, height: bitmap.height, lines };
  } finally {
    bitmap.close?.();
  }
}

self.onmessage = async (event) => {
  const message = event.data || {};
  const { type, id } = message;
  try {
    if (type === 'init') {
      await ensureInit(message);
      self.postMessage({ type: 'ready', id });
    } else if (type === 'recognize') {
      if (!initPromise) throw new Error('OCR worker is not initialised');
      await initPromise;
      self.postMessage({ type: 'result', id, ...(await recognize(message)) });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id, error: err?.message || String(err), code: err?.code || '', status: err?.status || 0 });
  }
};

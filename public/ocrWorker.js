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
  layoutBoxFromQuad,
  parseDictText,
  planDetResize,
  planRecWidth,
  scaleBoxes,
  toDetTensor,
  toRecTensor,
} from './ocrCore.js?v=2';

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

/**
 * Cuts a text box out of the cover as an upright strip of the recognizer's height. The box is a quad
 * (possibly tilted); an affine transform maps it onto the strip, so slanted and vertical text arrive upright.
 */
function cropForRecognition(bitmap, box) {
  const [q0, q1, , q3] = box.quad;
  const e1 = [q1[0] - q0[0], q1[1] - q0[1]];
  const e2 = [q3[0] - q0[0], q3[1] - q0[1]];
  const srcW = Math.max(1, Math.hypot(e1[0], e1[1]));
  const srcH = Math.max(1, Math.hypot(e2[0], e2[1]));
  const width = planRecWidth(srcW, srcH);
  const contentWidth = Math.min(width, Math.max(1, Math.ceil((REC_HEIGHT * srcW) / srcH)));
  const canvas = new OffscreenCanvas(width, REC_HEIGHT);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  // source point = q0 + s * e1 + t * e2 for s, t in [0, 1]; strip point = (s * contentWidth, t * REC_HEIGHT)
  const det = e1[0] * e2[1] - e1[1] * e2[0] || 1e-6;
  const a = (contentWidth * e2[1]) / det;
  const c = (-contentWidth * e2[0]) / det;
  const b = (-REC_HEIGHT * e1[1]) / det;
  const d = (REC_HEIGHT * e1[0]) / det;
  ctx.setTransform(a, b, c, d, -(a * q0[0] + c * q0[1]), -(b * q0[0] + d * q0[1]));
  ctx.drawImage(bitmap, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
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
      // The page lays text out over an upright box with the same centre and size as the (maybe tilted) line.
      if (text.trim() && score >= MIN_TEXT_SCORE) lines.push({ text, score, box: layoutBoxFromQuad(box.quad) });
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

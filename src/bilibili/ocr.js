/**
 * Cover and paused-frame OCR (PaddleOCR PP-OCRv5 mobile, ONNX): downloaded on demand into the user data directory
 * and executed on the Node.js backend via onnxruntime-web (WASM) + ffmpeg image decoding. Nothing is
 * downloaded implicitly and browsers never download ONNX models or run OCR locally.
 *
 * The two official model archives are fetched from the PaddleOCR model host, checked against pinned SHA-256
 * values, and only `inference.onnx` (and the recognizer's character list) are kept.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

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
} from '../../public/ocrCore.js';
import { APP_ROOT, DATA_DIR } from '../paths.js';
import { ByteQueue, headerString } from './gpu.js';
import { ModelNotInstalledError } from './models.js';
import { downloadFileWithProgress } from './translator.js';

export const OCR_MODEL_ID = 'ppocr-v5-mobile';
export const OCR_FILE_NAMES = ['det.onnx', 'rec.onnx', 'dict.txt'];
export const MAX_COVER_BYTES = 4 * 1024 * 1024;
export const COVER_HOST_PATTERN = /^[a-z0-9-]+\.hdslb\.com$/i;
const DEFAULT_BASE_URL = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0';
const MAX_OCR_CACHE = 400;
const MAX_BOXES = 40;
const MIN_TEXT_SCORE = 0.5;
const MAX_IMAGE_DIM = 8192;
const OCR_WORKER_URL = new URL('./ocrWorker.js', import.meta.url);
const MAX_WORKER_THREADS = 8;

export function resolveOcrWorkerCount(override = null, cpuCount = os.cpus()?.length || 2) {
  const envRaw = Number.parseInt(process.env.BILI_AUTOTRANS_OCR_THREADS || '', 10);
  const raw = Number.isFinite(override) && override > 0 ? override : envRaw;
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(1, Math.min(MAX_WORKER_THREADS, Math.floor(raw)));
  }
  return Math.max(1, Math.min(4, Math.floor(Math.max(2, cpuCount) / 2)));
}

const PARTS = [
  {
    key: 'det',
    archive: 'PP-OCRv5_mobile_det_onnx_infer.tar',
    sha256: '781056046c9ed77a15c94681605db6a0f62317c2e9cce6931c71da2478d4bc30',
    bytes: 4843520,
  },
  {
    key: 'rec',
    archive: 'PP-OCRv5_mobile_rec_onnx_infer.tar',
    sha256: 'f7e792bc836f36e7ef895ad47c426d75b0b75b1650caa6d63fe9418441ffba8c',
    bytes: 16701440,
  },
];
const TOTAL_BYTES = PARTS.reduce((sum, p) => sum + p.bytes, 0);

export function ocrComponentDir(dataDir = DATA_DIR) {
  return path.join(dataDir, 'ocr', 'ppocr-v5-mobile');
}

/** Reads the `character_dict` list of a PaddleOCR `inference.yml` (a block list of YAML scalars). */
export function parseCharacterDict(yamlText) {
  const lines = String(yamlText).split('\n');
  const start = lines.findIndex((l) => /^\s*character_dict:\s*$/.test(l));
  if (start === -1) throw new Error('inference.yml has no character_dict');
  const indent = /^(\s*)/.exec(lines[start])[1].length;
  const itemPrefix = `${' '.repeat(indent)}- `;
  const chars = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const raw = lines[i].replace(/\r$/, '');
    if (!raw.startsWith(itemPrefix)) {
      if (raw.trim() === '' && i === lines.length - 1) break;
      break;
    }
    chars.push(parseYamlScalar(raw.slice(itemPrefix.length)));
  }
  if (chars.length === 0) throw new Error('character_dict is empty');
  return chars;
}

function parseYamlScalar(value) {
  if (value.startsWith("'")) {
    const end = value.lastIndexOf("'");
    return value.slice(1, end).replace(/''/g, "'");
  }
  if (value.startsWith('"')) {
    const end = value.lastIndexOf('"');
    return JSON.parse(`"${value.slice(1, end).replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1').replace(/\\U([0-9a-fA-F]{8})/g, (_m, h) => String.fromCodePoint(Number.parseInt(h, 16)))}"`);
  }
  // Plain scalar: only ASCII blanks are insignificant (U+3000 is a real, listed character).
  return value.replace(/[ \t]+$/, '');
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await streamPipeline(fsSync.createReadStream(filePath), hash);
  return hash.digest('hex');
}

/** Calls onFile(name, data) for each regular file of an uncompressed tar archive. */
async function readTar(tarPath, onFile, { signal } = {}) {
  const queue = new ByteQueue();
  let current = null;
  let longName = '';
  for await (const chunk of fsSync.createReadStream(tarPath)) {
    if (signal?.aborted) throw new DOMException('Install cancelled', 'AbortError');
    queue.push(chunk);
    for (;;) {
      if (!current) {
        if (queue.length < 512) break;
        const header = queue.take(512);
        if (header.every((b) => b === 0)) continue;
        const prefix = headerString(header, 345, 155);
        const name = headerString(header, 0, 100);
        const size = Number.parseInt(headerString(header, 124, 12).trim() || '0', 8);
        if (!Number.isFinite(size) || size < 0) throw new Error('Corrupt model archive');
        current = {
          name: prefix ? `${prefix}/${name}` : name,
          size,
          padded: Math.ceil(size / 512) * 512,
          type: String.fromCharCode(header[156] || 0x30),
        };
      }
      if (queue.length < current.padded) break;
      const data = queue.take(current.padded).subarray(0, current.size);
      const entry = current;
      current = null;
      if (entry.type === 'L') {
        longName = headerString(data, 0, data.length);
      } else if (entry.type === '0' || entry.type === '\0') {
        const name = longName || entry.name;
        longName = '';
        await onFile(name, data);
      } else {
        longName = '';
      }
    }
  }
}

function sampleBilinearRgba(srcRgba, srcW, srcH, sx, sy) {
  const cx = Math.max(0, Math.min(srcW - 1, sx));
  const cy = Math.max(0, Math.min(srcH - 1, sy));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(srcW - 1, x0 + 1);
  const y1 = Math.min(srcH - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const i00 = (y0 * srcW + x0) * 4;
  const i10 = (y0 * srcW + x1) * 4;
  const i01 = (y1 * srcW + x0) * 4;
  const i11 = (y1 * srcW + x1) * 4;
  return [
    Math.round(srcRgba[i00] * w00 + srcRgba[i10] * w10 + srcRgba[i01] * w01 + srcRgba[i11] * w11),
    Math.round(srcRgba[i00 + 1] * w00 + srcRgba[i10 + 1] * w10 + srcRgba[i01 + 1] * w01 + srcRgba[i11 + 1] * w11),
    Math.round(srcRgba[i00 + 2] * w00 + srcRgba[i10 + 2] * w10 + srcRgba[i01 + 2] * w01 + srcRgba[i11 + 2] * w11),
    Math.round(srcRgba[i00 + 3] * w00 + srcRgba[i10 + 3] * w10 + srcRgba[i01 + 3] * w01 + srcRgba[i11 + 3] * w11),
  ];
}

/** Resamples an RGBA image buffer cleanly via bilinear interpolation. */
export function resizeRgbaBilinear(srcRgba, srcW, srcH, dstW, dstH) {
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let dy = 0; dy < dstH; dy += 1) {
    const sy = (dy + 0.5) * scaleY - 0.5;
    for (let dx = 0; dx < dstW; dx += 1) {
      const sx = (dx + 0.5) * scaleX - 0.5;
      const [r, g, b, a] = sampleBilinearRgba(srcRgba, srcW, srcH, sx, sy);
      const off = (dy * dstW + dx) * 4;
      out[off] = r;
      out[off + 1] = g;
      out[off + 2] = b;
      out[off + 3] = a;
    }
  }
  return out;
}

/** Cuts and straightens a text box quad into a `REC_HEIGHT`-tall RGBA strip for CRNN recognition. */
export function warpQuadRgbaBilinear(srcRgba, srcW, srcH, box) {
  const [q0, q1, , q3] = box.quad;
  const e1x = q1[0] - q0[0];
  const e1y = q1[1] - q0[1];
  const e2x = q3[0] - q0[0];
  const e2y = q3[1] - q0[1];
  const srcBoxW = Math.max(1, Math.hypot(e1x, e1y));
  const srcBoxH = Math.max(1, Math.hypot(e2x, e2y));
  const width = planRecWidth(srcBoxW, srcBoxH);
  const contentWidth = Math.min(width, Math.max(1, Math.ceil((REC_HEIGHT * srcBoxW) / srcBoxH)));
  const rgba = new Uint8ClampedArray(width * REC_HEIGHT * 4);

  for (let y = 0; y < REC_HEIGHT; y += 1) {
    const t = (y + 0.5) / REC_HEIGHT;
    for (let x = 0; x < contentWidth; x += 1) {
      const s = (x + 0.5) / contentWidth;
      const sx = q0[0] + s * e1x + t * e2x;
      const sy = q0[1] + s * e1y + t * e2y;
      const [r, g, b, a] = sampleBilinearRgba(srcRgba, srcW, srcH, sx, sy);
      const off = (y * width + x) * 4;
      rgba[off] = r;
      rgba[off + 1] = g;
      rgba[off + 2] = b;
      rgba[off + 3] = a;
    }
  }
  return { rgba, width, contentWidth };
}

/** Parses a Portable Arbitrary Map (`P7`) RGBA image emitted by ffmpeg into `{ width, height, rgba }`. */
export function parsePamRgba(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const endIdx = data.indexOf('ENDHDR\n');
  if (endIdx < 0) throw new Error('无效的 PAM 图像头');
  const header = data.subarray(0, endIdx).toString('ascii');
  const width = Number.parseInt(header.match(/^WIDTH\s+(\d+)/m)?.[1] || '0', 10);
  const height = Number.parseInt(header.match(/^HEIGHT\s+(\d+)/m)?.[1] || '0', 10);
  const depth = Number.parseInt(header.match(/^DEPTH\s+(\d+)/m)?.[1] || '0', 10);
  if (!(width > 0) || !(height > 0) || width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM || depth !== 4) {
    throw new Error('不支持的封面图像尺寸或像素格式');
  }
  const pixelStart = endIdx + 7;
  const expectedBytes = width * height * 4;
  if (data.length < pixelStart + expectedBytes) {
    throw new Error('封面像素数据不完整');
  }
  const copy = new Uint8ClampedArray(expectedBytes);
  copy.set(data.subarray(pixelStart, pixelStart + expectedBytes));
  return { width, height, rgba: copy };
}

/** Validates and normalizes a Bilibili cover image URL to match the CDN resize rule. */
export function resolveCoverImageUrl(rawUrl) {
  let candidate = String(rawUrl || '').trim();
  if (candidate.startsWith('/api/cover?')) {
    const parsedProxy = new URL(candidate, 'http://localhost');
    candidate = parsedProxy.searchParams.get('url') || '';
  }
  const target = new URL(candidate);
  if (target.protocol !== 'https:' || !COVER_HOST_PATTERN.test(target.hostname) || target.username || target.password) {
    const err = new Error('仅支持抓取 B 站封面图片');
    err.statusCode = 400;
    throw err;
  }
  if (!target.pathname.includes('@')) {
    target.pathname = `${target.pathname}@640w_360h_1c.jpg`;
  }
  return target.toString();
}

export async function fetchCoverBytes(rawUrl, { fetchFn = fetch } = {}) {
  const url = resolveCoverImageUrl(rawUrl);
  const res = await fetchFn(url, {
    headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': 'Mozilla/5.0' },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  const type = String(res.headers?.get?.('content-type') || '');
  if (!res.ok || !type.startsWith('image/')) {
    const err = new Error(`抓取封面失败 (HTTP ${res.status})`);
    err.statusCode = 502;
    throw err;
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > MAX_COVER_BYTES) {
    const err = new Error('封面图片体积过大');
    err.statusCode = 502;
    throw err;
  }
  return { url, type, body };
}

export async function decodeImageWithFfmpeg(imageBuf, { ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg', spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const cp = spawnFn(
      ffmpegBin,
      ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'pam', '-pix_fmt', 'rgba', 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    cp.stdout.on('data', (chunk) => outChunks.push(chunk));
    cp.stderr.on('data', (chunk) => errChunks.push(chunk));
    cp.on('error', (err) => {
      const msg = err?.code === 'ENOENT' ? '需要本机安装 ffmpeg 才能解码封面图片' : err.message;
      finish(new Error(msg));
    });
    cp.on('close', (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        finish(new Error(stderr ? `ffmpeg 解码封面失败: ${stderr}` : `ffmpeg 解码封面失败 (code ${code})`));
        return;
      }
      try {
        finish(null, parsePamRgba(Buffer.concat(outChunks)));
      } catch (parseErr) {
        finish(parseErr);
      }
    });
    cp.stdin.on('error', () => {});
    cp.stdin.end(imageBuf);
  });
}

export async function defaultLoadOrtModule() {
  const distDir = path.join(APP_ROOT, 'node_modules', 'onnxruntime-web', 'dist');
  const mod = await import(pathToFileURL(path.join(distDir, 'ort.wasm.bundle.min.mjs')).href);
  const ort = mod.default || mod;
  ort.env.wasm.wasmPaths = pathToFileURL(`${distDir}${path.sep}`).href;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
  return ort;
}

export async function createOrtSessionsFromFiles(ort, detPath, recPath, dictPath) {
  const [detBytes, recBytes, dictText] = await Promise.all([
    fs.readFile(detPath),
    fs.readFile(recPath),
    fs.readFile(dictPath, 'utf8'),
  ]);
  const options = { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 };
  const [detSession, recSession] = await Promise.all([
    ort.InferenceSession.create(detBytes, options),
    ort.InferenceSession.create(recBytes, options),
  ]);
  return { ort, detSession, recSession, dict: parseDictText(dictText) };
}

/** Runs DBNet text detection and CRNN text recognition over an RGBA image using preloaded ORT sessions. */
export async function recognizeRgbaWithSessions({ width, height, rgba }, { ort, detSession, recSession, dict }) {
  const plan = planDetResize(width, height);
  const detRgba =
    plan.width === width && plan.height === height
      ? rgba
      : resizeRgbaBilinear(rgba, width, height, plan.width, plan.height);
  const detInput = new ort.Tensor('float32', toDetTensor(detRgba, plan.width, plan.height), [1, 3, plan.height, plan.width]);
  const detOut = await detSession.run({ [detSession.inputNames[0]]: detInput });
  const probMap = detOut[detSession.outputNames[0]];
  const boxes = scaleBoxes(dbPostprocess(probMap.data, plan.width, plan.height), plan, { width, height }).slice(0, MAX_BOXES);

  const lines = [];
  for (const box of boxes) {
    const crop = warpQuadRgbaBilinear(rgba, width, height, box);
    const recTensor = toRecTensor(crop.rgba, crop.width, REC_HEIGHT, crop.contentWidth);
    const recInput = new ort.Tensor('float32', recTensor, [1, 3, REC_HEIGHT, crop.width]);
    const recOut = await recSession.run({ [recSession.inputNames[0]]: recInput });
    const result = recOut[recSession.outputNames[0]];
    const [, steps, classes] = result.dims;
    if (classes === dict.length + 2) dict.push(' ');
    const { text, score } = ctcDecode(result.data, steps, classes, dict);
    if (text.trim() && score >= MIN_TEXT_SCORE) {
      lines.push({ text, score, box: layoutBoxFromQuad(box.quad) });
    }
  }
  return { width, height, lines };
}

function createOcrWorkerPool({ maxWorkers, getModelPaths }) {
  const slots = [];
  const waiters = [];
  let nextMsgId = 1;

  function removeSlot(slot) {
    const idx = slots.indexOf(slot);
    if (idx >= 0) slots.splice(idx, 1);
  }

  function spawnSlot() {
    const paths = getModelPaths();
    const worker = new Worker(OCR_WORKER_URL, { workerData: paths });
    const slot = {
      worker,
      busy: true,
      failed: false,
      currentId: 0,
      resolveCurrent: null,
      rejectCurrent: null,
      readyPromise: null,
    };

    slot.readyPromise = new Promise((resolve, reject) => {
      const cleanup = () => {
        worker.off('message', onReadyMsg);
        worker.off('error', onEarlyErr);
        worker.off('exit', onEarlyExit);
      };
      const onReadyMsg = (msg) => {
        if (msg?.type === 'ready') {
          cleanup();
          resolve();
        } else if (msg?.type === 'init_error') {
          cleanup();
          slot.failed = true;
          reject(new Error(msg.error || 'OCR worker 初始化失败'));
        }
      };
      const onEarlyErr = (err) => {
        cleanup();
        slot.failed = true;
        reject(err);
      };
      const onEarlyExit = (code) => {
        cleanup();
        slot.failed = true;
        reject(new Error(`OCR worker 提前退出 (${code})`));
      };
      worker.on('message', onReadyMsg);
      worker.on('error', onEarlyErr);
      worker.on('exit', onEarlyExit);
    });

    worker.on('message', (msg) => {
      if (!msg || msg.id !== slot.currentId) return;
      const resolve = slot.resolveCurrent;
      const reject = slot.rejectCurrent;
      slot.currentId = 0;
      slot.resolveCurrent = null;
      slot.rejectCurrent = null;
      if (msg.type === 'result') resolve?.(msg.result);
      else reject?.(new Error(msg.error || 'OCR worker 推理失败'));
    });

    const handleFailure = (err) => {
      slot.failed = true;
      removeSlot(slot);
      const reject = slot.rejectCurrent;
      slot.currentId = 0;
      slot.resolveCurrent = null;
      slot.rejectCurrent = null;
      reject?.(err);
      dispatchNextWaiter();
    };
    worker.on('error', handleFailure);
    worker.on('exit', (code) => {
      if (!slot.failed) handleFailure(new Error(`OCR worker 意外退出 (${code})`));
    });

    slots.push(slot);
    return slot;
  }

  function dispatchNextWaiter() {
    while (waiters.length > 0) {
      const idle = slots.find((s) => !s.busy && !s.failed);
      if (idle) {
        idle.busy = true;
        idle.worker.ref();
        waiters.shift().resolve(idle);
        continue;
      }
      if (slots.length < maxWorkers) {
        let slot;
        try {
          slot = spawnSlot();
        } catch (err) {
          waiters.shift().reject(err);
          continue;
        }
        const waiter = waiters.shift();
        slot.readyPromise.then(
          () => waiter.resolve(slot),
          (err) => {
            removeSlot(slot);
            waiter.reject(err);
            dispatchNextWaiter();
          }
        );
        continue;
      }
      break;
    }
  }

  async function acquireSlot() {
    const idle = slots.find((s) => !s.busy && !s.failed);
    if (idle) {
      idle.busy = true;
      idle.worker.ref();
      return idle;
    }
    if (slots.length < maxWorkers) {
      const slot = spawnSlot();
      try {
        await slot.readyPromise;
        return slot;
      } catch (err) {
        removeSlot(slot);
        dispatchNextWaiter();
        throw err;
      }
    }
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  }

  function releaseSlot(slot) {
    if (slot.failed || !slots.includes(slot)) {
      removeSlot(slot);
      dispatchNextWaiter();
      return;
    }
    if (waiters.length > 0) {
      waiters.shift().resolve(slot);
      return;
    }
    slot.busy = false;
    slot.worker.unref();
  }

  async function run(image) {
    const slot = await acquireSlot();
    try {
      const id = nextMsgId++;
      const rgba = image.rgba instanceof Uint8ClampedArray ? image.rgba : new Uint8ClampedArray(image.rgba);
      const transferable =
        rgba.buffer instanceof ArrayBuffer && rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength
          ? [rgba.buffer]
          : [];
      return await new Promise((resolve, reject) => {
        slot.currentId = id;
        slot.resolveCurrent = resolve;
        slot.rejectCurrent = reject;
        slot.worker.postMessage(
          { type: 'run', id, width: image.width, height: image.height, rgba },
          transferable
        );
      });
    } finally {
      releaseSlot(slot);
    }
  }

  async function terminateAll() {
    while (waiters.length > 0) {
      waiters.shift().reject(new Error('OCR worker pool terminated'));
    }
    const active = slots.splice(0);
    await Promise.all(
      active.map(async (slot) => {
        slot.failed = true;
        const reject = slot.rejectCurrent;
        slot.currentId = 0;
        slot.resolveCurrent = null;
        slot.rejectCurrent = null;
        reject?.(new Error('OCR worker pool terminated'));
        await slot.worker.terminate().catch(() => {});
      })
    );
  }

  return { run, terminateAll };
}

/**
 * @param {object} [options]
 * @param {string} [options.baseUrl] Where the two archives live (mirror override: BILI_AUTOTRANS_OCR_BASE_URL).
 */
export function createOcrComponent({
  dataDir = DATA_DIR,
  fetchFn = fetch,
  baseUrl = process.env.BILI_AUTOTRANS_OCR_BASE_URL || DEFAULT_BASE_URL,
  parts = PARTS,
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
  loadOrtModule = null,
  decodeImageFn = null,
  concurrency = null,
} = {}) {
  const root = ocrComponentDir(dataDir);
  const totalBytes = parts.reduce((sum, p) => sum + p.bytes, 0) || TOTAL_BYTES;
  const downloadState = { active: false, file: null, receivedBytes: 0, totalBytes: 0, percent: 0 };
  const useInProcessOrt = typeof loadOrtModule === 'function';
  const maxConcurrency = useInProcessOrt
    ? concurrency
      ? resolveOcrWorkerCount(concurrency)
      : 1
    : resolveOcrWorkerCount(concurrency);
  let installPromise = null;
  let installAbort = null;
  let installError = null;
  let sessionsPromise = null;
  let loadedSessions = null;
  const resultCache = new Map();
  const jobQueue = [];
  let activeSlots = 0;

  const workerPool = useInProcessOrt
    ? null
    : createOcrWorkerPool({
        maxWorkers: maxConcurrency,
        getModelPaths: () => ({
          detPath: fileFor('det.onnx'),
          recPath: fileFor('rec.onnx'),
          dictPath: fileFor('dict.txt'),
        }),
      });

  function resetDownloadState() {
    Object.assign(downloadState, { active: false, file: null, receivedBytes: 0, totalBytes: 0, percent: 0 });
  }

  function isInstalled() {
    return OCR_FILE_NAMES.every((name) => {
      try {
        return fsSync.statSync(path.join(root, name)).size > 0;
      } catch {
        return false;
      }
    });
  }

  function getModelInfo() {
    const installed = isInstalled();
    return {
      id: OCR_MODEL_ID,
      category: 'ocr',
      name: 'PaddleOCR PP-OCRv5 mobile',
      managed: true,
      installed,
      state: installPromise ? 'downloading' : installed ? 'installed' : 'not_installed',
      sizeBytes: totalBytes,
      download: installPromise ? { ...downloadState } : null,
      error: installError,
    };
  }

  /** Absolute path of a model file for the page to fetch; throws ModelNotInstalledError when missing. */
  function fileFor(name) {
    if (!OCR_FILE_NAMES.includes(name)) {
      const err = new Error('未知的文件');
      err.statusCode = 404;
      throw err;
    }
    if (!isInstalled()) {
      throw new ModelNotInstalledError('ocr', '封面文字识别模型尚未下载');
    }
    return path.join(root, name);
  }

  async function install() {
    const info = getModelInfo();
    if (info.installed) return info;
    if (installPromise) return installPromise;

    installAbort = new AbortController();
    const { signal } = installAbort;
    installError = null;
    downloadState.active = true;
    downloadState.totalBytes = totalBytes;
    const workDir = path.join(path.dirname(root), `work-${crypto.randomBytes(4).toString('hex')}`);

    installPromise = (async () => {
      await fs.mkdir(workDir, { recursive: true });
      const staged = path.join(workDir, 'staged');
      await fs.mkdir(staged, { recursive: true });
      let doneBytes = 0;
      for (const part of parts) {
        const archivePath = path.join(workDir, part.archive);
        await downloadFileWithProgress({
          url: `${String(baseUrl).replace(/\/+$/, '')}/${part.archive}`,
          destPath: archivePath,
          fetchFn,
          signal,
          onProgress: ({ receivedBytes }) => {
            const received = doneBytes + receivedBytes;
            Object.assign(downloadState, {
              active: true,
              file: part.archive,
              receivedBytes: received,
              totalBytes,
              percent: Math.min(99, Math.floor((received / totalBytes) * 100)),
            });
          },
        });
        if ((await sha256File(archivePath)) !== part.sha256) {
          throw new Error('OCR 模型校验失败（SHA-256 不一致），已丢弃下载内容');
        }
        doneBytes += part.bytes;

        let sawModel = false;
        await readTar(
          archivePath,
          async (name, data) => {
            const base = path.posix.basename(name);
            if (name.includes('/.cache/')) return;
            if (base === 'inference.onnx') {
              await fs.writeFile(path.join(staged, `${part.key}.onnx`), data);
              sawModel = true;
            } else if (base === 'inference.yml' && part.key === 'rec') {
              const dict = parseCharacterDict(data.toString('utf8'));
              await fs.writeFile(path.join(staged, 'dict.txt'), `${dict.join('\n')}\n`);
            }
          },
          { signal }
        );
        if (!sawModel) throw new Error('OCR 模型压缩包里没有 inference.onnx');
        await fs.rm(archivePath, { force: true });
      }
      if (!OCR_FILE_NAMES.every((n) => fsSync.existsSync(path.join(staged, n)))) {
        throw new Error('OCR 模型文件不完整');
      }
      await fs.rm(root, { recursive: true, force: true });
      await fs.mkdir(path.dirname(root), { recursive: true });
      await fs.rename(staged, root);
      return getModelInfo();
    })()
      .catch((err) => {
        const aborted = signal.aborted || err?.name === 'AbortError';
        installError = aborted ? null : err?.message || String(err);
        throw err;
      })
      .finally(async () => {
        resetDownloadState();
        installPromise = null;
        installAbort = null;
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      });
    return installPromise;
  }

  function cancelInstall() {
    installAbort?.abort();
  }

  async function ensureSessions() {
    if (!isInstalled()) {
      throw new ModelNotInstalledError('ocr', '封面文字识别模型尚未下载');
    }
    if (loadedSessions) return loadedSessions;
    if (!sessionsPromise) {
      sessionsPromise = (async () => {
        const ort = await loadOrtModule();
        loadedSessions = await createOrtSessionsFromFiles(
          ort,
          fileFor('det.onnx'),
          fileFor('rec.onnx'),
          fileFor('dict.txt')
        );
        return loadedSessions;
      })().catch((err) => {
        sessionsPromise = null;
        throw err;
      });
    }
    return sessionsPromise;
  }

  async function releaseSessions() {
    const current = loadedSessions;
    loadedSessions = null;
    sessionsPromise = null;
    await current?.detSession?.release?.().catch(() => {});
    await current?.recSession?.release?.().catch(() => {});
  }

  async function runRecognitionOnImage({ url, image }) {
    if (!image) {
      const { body } = await fetchCoverBytes(url, { fetchFn });
      const decode = decodeImageFn || ((buf) => decodeImageWithFfmpeg(buf, { ffmpegBin }));
      image = await decode(body);
    }
    if (workerPool) {
      if (!isInstalled()) {
        throw new ModelNotInstalledError('ocr', '封面文字识别模型尚未下载');
      }
      return workerPool.run(image);
    }
    const sessions = await ensureSessions();
    return recognizeRgbaWithSessions(image, sessions);
  }

  function drainQueue() {
    while (activeSlots < maxConcurrency && jobQueue.length > 0) {
      const job = jobQueue.shift();
      activeSlots += 1;
      runRecognitionOnImage(job)
        .then(job.resolve, job.reject)
        .finally(() => {
          activeSlots -= 1;
          drainQueue();
        });
    }
  }

  function enqueue(input, priority, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const job = { ...input, resolve, reject };
      signal?.addEventListener('abort', () => {
        const index = jobQueue.indexOf(job);
        if (index < 0) return; // An active inference finishes in its worker.
        jobQueue.splice(index, 1);
        reject(signal.reason);
      }, { once: true });
      if (priority) jobQueue.unshift(job);
      else jobQueue.push(job);
      drainQueue();
    });
  }

  // Frames share the cover worker pool, but never enter its URL cache or ffmpeg decoder.
  async function recognizeFrame(image, { signal } = {}) {
    if (!isInstalled()) throw new ModelNotInstalledError('ocr', '文字识别模型尚未下载');
    if (jobQueue.filter((job) => job.image).length >= 8) {
      throw Object.assign(new Error('OCR queue full'), { statusCode: 429 });
    }
    return enqueue({ image }, true, signal);
  }

  function recognizeCover(rawUrl, { priority = false } = {}) {
    if (!isInstalled()) {
      return Promise.reject(new ModelNotInstalledError('ocr', '封面文字识别模型尚未下载'));
    }
    let normalizedUrl;
    try {
      normalizedUrl = resolveCoverImageUrl(rawUrl);
    } catch (err) {
      return Promise.reject(err);
    }

    const cached = resultCache.get(normalizedUrl);
    if (cached) {
      if (priority) {
        const idx = jobQueue.findIndex((j) => j.url === normalizedUrl);
        if (idx > 0) jobQueue.unshift(jobQueue.splice(idx, 1)[0]);
      }
      return cached;
    }

    const promise = enqueue({ url: normalizedUrl }, priority);
    resultCache.set(normalizedUrl, promise);
    promise.catch(() => {
      if (resultCache.get(normalizedUrl) === promise) resultCache.delete(normalizedUrl);
    });
    if (resultCache.size > MAX_OCR_CACHE) {
      resultCache.delete(resultCache.keys().next().value);
    }
    return promise;
  }

  function rejectQueuedJobs(err) {
    while (jobQueue.length > 0) {
      jobQueue.shift().reject(err);
    }
  }

  async function shutdown() {
    resultCache.clear();
    rejectQueuedJobs(new Error('OCR 服务已关闭'));
    await workerPool?.terminateAll();
    await releaseSessions();
  }

  async function uninstall() {
    if (installPromise) {
      cancelInstall();
      await installPromise.catch(() => {});
    }
    installError = null;
    resultCache.clear();
    rejectQueuedJobs(new ModelNotInstalledError('ocr', '封面文字识别模型尚未下载'));
    await workerPool?.terminateAll();
    await releaseSessions();
    await fs.rm(root, { recursive: true, force: true });
  }

  return {
    getModelInfo,
    installModel: install,
    cancelInstall,
    uninstallModel: uninstall,
    shutdown,
    fileFor,
    isInstalled,
    recognizeCover,
    recognizeFrame,
    getConcurrency: () => maxConcurrency,
    clearCache: () => resultCache.clear(),
  };
}

import { MAX_FRAME_SIDE } from '../../../public/ocrCore.js';
import { DEFAULT_TARGET_LANG, TARGET_LANGUAGES } from '../../bilibili/translator.js';
import { HttpError } from '../http.js';

const TRANSLATE_MODES = new Set(['comment', 'subtitle', 'cover']);

// Accept only the bounded, tightly packed pixels produced by canvas.getImageData().
async function readFrame({ req, query }) {
  if (req.headers['content-type'] !== 'application/octet-stream') {
    throw new HttpError(415, 'Expected raw RGBA pixels');
  }
  const width = Number(query.get('width'));
  const height = Number(query.get('height'));
  if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= MAX_FRAME_SIDE)) {
    throw new HttpError(400, 'Invalid frame dimensions');
  }
  const size = width * height * 4;
  const length = req.headers['content-length'];
  if (length !== undefined && Number(length) !== size) {
    throw new HttpError(400, 'Wrong frame size');
  }
  const rgba = new Uint8ClampedArray(size);
  let offset = 0;
  for await (const chunk of req) {
    if (offset + chunk.length > size) throw new HttpError(413, 'Frame too large');
    rgba.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== size) throw new HttpError(400, 'Incomplete frame');
  return { width, height, rgba };
}

export function translateRoutes({ translator, ocrComponent }) {
  return [
    {
      method: 'GET',
      path: '/api/translate/languages',
      handler(ctx) {
        const status = translator.getStatus();
        ctx.json(200, {
          ok: true,
          languages: status.languages || TARGET_LANGUAGES,
          defaultTargetLang: status.defaultTargetLang || DEFAULT_TARGET_LANG,
          translator: status,
        });
      },
    },
    {
      method: 'POST',
      path: '/api/translate/warmup',
      limit: { bucket: 'warmup', max: 20, windowMs: 60_000 },
      handler(ctx) {
        translator.warmup();
        ctx.json(200, { ok: true, translator: translator.getStatus() });
      },
    },
    {
      method: 'POST',
      path: '/api/translate',
      concurrency: { bucket: 'translate', max: 4, queue: 64 },
      async handler(ctx) {
        const body = await ctx.body(128 * 1024);
        const texts = Array.isArray(body.texts) ? body.texts.slice(0, 40) : [];
        const mode = TRANSLATE_MODES.has(body.mode) ? body.mode : 'danmaku';
        const targetLang = typeof body.targetLang === 'string' ? body.targetLang : DEFAULT_TARGET_LANG;
        const sourceLang = typeof body.sourceLang === 'string' ? body.sourceLang : '';
        const abortController = new AbortController();
        ctx.res.on('close', () => {
          if (!ctx.res.writableEnded) abortController.abort();
        });
        const result = await translator.translateTexts(texts, {
          mode,
          targetLang,
          sourceLang,
          signal: abortController.signal,
        });
        if (!ctx.res.writableEnded) {
          ctx.json(200, { ok: true, ...result, translator: translator.getStatus() });
        }
      },
    },
    {
      method: 'POST',
      path: '/api/ocr/frame',
      limit: { bucket: 'frame', max: 30, windowMs: 60_000 },
      concurrency: { bucket: 'frame', max: 1, queue: 2 },
      async handler(ctx) {
        if (!ocrComponent) throw new HttpError(404, 'OCR not available');
        const abort = new AbortController();
        ctx.res.once('close', () => abort.abort());
        const frame = await readFrame(ctx);
        const result = await ocrComponent.recognizeFrame(frame, { signal: abort.signal });
        if (!abort.signal.aborted) ctx.json(200, { ok: true, ...result });
      },
    },
    {
      method: 'POST',
      path: '/api/ocr/recognize',
      concurrency: { bucket: 'ocr', max: 4, queue: 64 },
      async handler(ctx) {
        if (!ocrComponent) throw new HttpError(404, 'OCR not available');
        const body = await ctx.body();
        const result = await ocrComponent.recognizeCover(String(body.url || ''), {
          priority: Boolean(body.priority),
        });
        ctx.json(200, { ok: true, ...result });
      },
    },
  ];
}

import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../paths.js';
import { ModelNotInstalledError } from './models.js';
import {
  CJK_RE,
  DEFAULT_TARGET_LANG,
  EXACT_TOKEN_RE,
  hasChinese,
  needsTranslation,
  resolveTargetLanguage,
  TARGET_LANGUAGES,
  TOKEN_SPLIT_RE,
} from '../../public/langDetect.js';

export {
  DEFAULT_TARGET_LANG,
  hasChinese,
  needsTranslation,
  resolveTargetLanguage,
  TARGET_LANGUAGES,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const DEFAULT_CACHE_DIR = path.join(DATA_DIR, 'models');
export const DEFAULT_TRANSLATION_CACHE_DB = path.join(DATA_DIR, 'translation-cache.sqlite');
const DEFAULT_BIN_DIR = path.join(ROOT_DIR, 'bin');
const DEFAULT_GGUF_FILENAME = 'Index-Translate-2B.Q4_K_M.gguf';
const DEFAULT_GGUF_REPO = 'IndexTeam/Index-Translate-2B-GGUF';
export const TRANSLATE_MODEL_ID = 'index-translate-2b-q4km';
const TRANSLATE_MODEL_APPROX_BYTES = 1312164352;

/**
 * Collapses long runs of repeated Chinese laugh/filler characters so variants share one cache slot.
 */
export function normalizeTranslationKey(text) {
  return String(text || '').replace(/(哈|啊|哦|呵){4,}/g, '$1$1$1');
}

const RUNAWAY_CJK_RE = /[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/g;

/**
 * True when a "translation" is really an answer: far longer than the source could need, or formatted
 * like a chat reply (bold, numbered lists, bullets) when the source was not. The small model does this
 * when the text is a question ("为什么美国好像不反腐" -> an essay on corruption).
 */
export function isRunawayTranslation(original, translated) {
  const orig = String(original || '').trim();
  const out = String(translated || '').trim();
  if (!out || out === orig) return false;
  const cjk = (orig.match(RUNAWAY_CJK_RE) || []).length;
  const other = orig.replace(/\s/g, '').length - cjk;
  const limit = cjk * 6 + Math.max(0, other) * 2.5 + 20;
  if (out.length > limit) return true;
  const chatty = /\*\*|\n\s*(?:\d+\.|[-*•])\s+\S/;
  return chatty.test(out) && !chatty.test(orig);
}

export function cleanTranslation(translated, original = '', { mode } = {}) {
  let out = String(translated || '')
    .replace(/^<think>[\s\S]*?<\/think>\s*/i, '')
    .replace(/^<\/think>\s*/i, '')
    .trim();
  if (!String(original).includes('♪')) {
    out = out.replace(/^♪+\s*/g, '').replace(/\s*♪+$/g, '').trim();
  }
  const orig = String(original || '');
  if (!orig.startsWith('"') && !orig.startsWith('“') && /^"[^"]+"$/.test(out)) {
    out = out.slice(1, -1).trim();
  }
  out = out.replace(/!{2,}/g, '!').replace(/\?{2,}/g, '?').replace(/\.{4,}/g, '...');
  if (mode === 'danmaku') {
    out = out
      .replace(/^(?:It seems that|It appears that|Looks like|It turns out that)\s+/i, '')
      .replace(/[。.]+$/, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!orig.includes('(') && /\s+\($/.test(out)) {
      out = out.replace(/\s+\($/, '').trim();
    }
  }
  return out;
}

export function buildIndexTranslateMessages(
  text,
  { mode = 'comment', targetLang = DEFAULT_TARGET_LANG } = {}
) {
  const lang = resolveTargetLanguage(targetLang);
  const normalized = String(text || '').replace(/UP主/g, 'up主');
  if (mode === 'term') {
    return [
      {
        role: 'user',
        content: `请将以下词语翻译为${lang.promptName}，直接输出翻译结果：\n\n${normalized}`,
      },
    ];
  }
  if (mode === 'danmaku') {
    return [
      {
        role: 'user',
        content: `请将以下视频弹幕翻译成${lang.promptName}，并且严格遵循所有约束要求。\n\n【源文】\n${normalized}\n\n【约束要求】\n1. 【注意】采用简短精炼的${lang.promptName}弹幕口语风格。\n\n只输出译文，不要有任何额外说明。`,
      },
    ];
  }
  if (mode === 'cover') {
    return [
      {
        role: 'user',
        content: `请将以下视频封面上的文字翻译成${lang.promptName}，要求极其简短，像封面大字标题一样精炼，能省略的词就省略，只输出译文，不要回答、解释或补充任何内容：\n\n${normalized}`,
      },
    ];
  }
  if (mode === 'subtitle') {
    return [
      {
        role: 'user',
        content: `请将以下视频字幕准确自然地翻译为${lang.promptName}，保留口语语境并简洁清晰，只输出译文，不要有任何额外说明：\n\n${normalized}`,
      },
    ];
  }
  return [
    {
      role: 'user',
      content: `请将以下文本翻译为${lang.promptName}，直接输出翻译结果，不要进行任何解释。\n\n${normalized}`,
    },
  ];
}

/**
 * Splits a string into translatable text chunks and preserved tokens (URLs / [emojis]).
 */
export function splitPreservedSegments(text, { targetLang = DEFAULT_TARGET_LANG, sourceLang = '' } = {}) {
  const raw = String(text || '');
  const parts = raw.split(TOKEN_SPLIT_RE).filter((p) => p.length > 0);
  return parts.map((part) => ({
    text: part,
    preserve: EXACT_TOKEN_RE.test(part) || !needsTranslation(part, targetLang, { sourceLang }),
  }));
}

function chunkLongText(text, maxChars = 160) {
  if (text.length <= maxChars) return [text];
  const sentences = text.split(/(?<=[。！？；\n])/);
  const chunks = [];
  let buf = '';
  for (const s of sentences) {
    if (!s) continue;
    if ((buf + s).length <= maxChars) {
      buf += s;
    } else {
      if (buf) chunks.push(buf);
      if (s.length <= maxChars) {
        buf = s;
      } else {
        for (let i = 0; i < s.length; i += maxChars) {
          chunks.push(s.slice(i, i + maxChars));
        }
        buf = '';
      }
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

function countCjkChars(text) {
  return (String(text || '').match(/[\u4e00-\u9fff]/g) || []).length;
}

/**
 * Retries or patches isolated untranslated Chinese spans so mixed-language leaks never surface
 * when targeting non-CJK languages.
 */
/** One more try with the plain subtitle prompt and a tight token budget; keeps the source text if that also runs on. */
async function retryRunaway({ orig, translator, mode, targetLang, signal }) {
  const out = await translator([orig], {
    num_beams: 1,
    max_new_tokens: Math.min(96, Math.max(24, Math.ceil(orig.length * 2) + 12)),
    mode: 'subtitle',
    targetLang,
    signal,
  });
  const item = Array.isArray(out) ? out[0] : out;
  const retried = cleanTranslation(item?.translation_text || '', orig, { mode });
  return retried && !isRunawayTranslation(orig, retried) ? retried : orig;
}

export async function repairChineseLeak({
  cleaned,
  orig,
  translator,
  mode = 'danmaku',
  targetLang = DEFAULT_TARGET_LANG,
  maxNewTokens = 64,
  signal,
}) {
  if (resolveTargetLanguage(targetLang).allowCjkOutput || !hasChinese(cleaned)) {
    return cleaned;
  }

  let best = cleaned;
  const sanitizedOrig = String(orig || '').replace(/[（【《「]+$/, '').trim() || orig;
  const retryMode = sanitizedOrig.length <= 4 ? 'term' : 'comment';
  const retryOut = await translator([sanitizedOrig], {
    num_beams: 1,
    max_new_tokens: maxNewTokens,
    mode: retryMode,
    targetLang,
    temperature: 0.35,
    signal,
  });
  const retryItem = Array.isArray(retryOut) ? retryOut[0] : retryOut;
  const retryCleaned = cleanTranslation(retryItem?.translation_text || '', orig, { mode });
  if (retryCleaned && !hasChinese(retryCleaned)) {
    return retryCleaned;
  }
  if (retryCleaned && countCjkChars(retryCleaned) < countCjkChars(best)) {
    best = retryCleaned;
  }

  const leakedSpans = [...new Set(best.match(/[\u4e00-\u9fff]+/g) || [])].slice(0, 3);
  if (leakedSpans.length === 0) return best;

  let patched = best;
  for (const span of leakedSpans) {
    if (signal?.aborted) {
      throw new DOMException('Translation aborted', 'AbortError');
    }
    const spanOut = await translator([span], {
      num_beams: 1,
      max_new_tokens: 24,
      mode: 'term',
      targetLang,
      temperature: 0.35,
      signal,
    });
    const spanItem = Array.isArray(spanOut) ? spanOut[0] : spanOut;
    const spanCleaned = cleanTranslation(spanItem?.translation_text || '', span, { mode: 'danmaku' });
    if (spanCleaned && !hasChinese(spanCleaned)) {
      patched = patched.replaceAll(span, ` ${spanCleaned} `);
    }
  }

  patched = patched
    .replace(/。/g, '.')
    .replace(/，/g, ', ')
    .replace(/[“”]/g, '"')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/"\s+([^"]+?)\s+"/g, '"$1"')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleanTranslation(patched, orig, { mode }) || best;
}

function isLikelyValidTranslation(text) {
  const s = String(text || '').trim();
  return s.length > 0 && !hasChinese(s);
}

/**
 * Builds an OpenAI-compatible HTTP runner targeting llama-server, Ollama (/v1), or local APIs.
 */
export function createOpenAiRunner({
  baseUrl,
  apiKey = '',
  apiModel = 'Index-Translate-2B',
  fetchFn = fetch,
  backend = 'openai-compat',
  device = 'external',
  dispose = null,
} = {}) {
  const endpoint = `${String(baseUrl || '').replace(/\/+$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const runBatch = async (texts, options = {}) => {
    const out = [];
    for (const item of texts) {
      if (options.signal?.aborted) {
        throw new DOMException('Translation aborted', 'AbortError');
      }
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: apiModel,
          messages: buildIndexTranslateMessages(item, {
            mode: options.mode,
            targetLang: options.targetLang,
          }),
          temperature: options.temperature ?? 0,
          max_tokens: options.max_new_tokens || 96,
        }),
        signal: options.signal,
      });
      if (!res.ok) {
        throw new Error(`OpenAI-compatible translator HTTP ${res.status}`);
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content ?? '';
      out.push({ translation_text: content });
    }
    return out;
  };
  runBatch.preferredBatchSize = 1;
  runBatch.supportsLeakRepair = true;
  runBatch.backend = backend;
  runBatch.device = device;
  runBatch.modelLabel = apiModel;
  runBatch.dispose = dispose;
  return runBatch;
}

async function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForLlamaHealth(baseUrl, childState, { timeoutMs = 20000, fetchFn = fetch } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childState.exited) {
      throw new Error(`llama-server exited early (code ${childState.exitCode})`);
    }
    try {
      const res = await fetchFn(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {
      // Server still initializing model weights
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for llama-server /health');
}

async function fileExists(filePath) {
  if (!filePath) return false;
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function discoverLlamaArtifacts(cacheDir) {
  const binCandidates = [
    process.env.LLAMA_SERVER_BIN,
    path.join(DEFAULT_BIN_DIR, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'),
  ].filter(Boolean);

  let foundBin = null;
  for (const bin of binCandidates) {
    if (await fileExists(bin)) {
      foundBin = bin;
      break;
    }
  }
  if (!foundBin) return null;

  if (process.env.LLAMA_MODEL_PATH && (await fileExists(process.env.LLAMA_MODEL_PATH))) {
    return { binPath: foundBin, ggufModelPath: process.env.LLAMA_MODEL_PATH };
  }

  const defaultGguf = path.join(cacheDir, DEFAULT_GGUF_FILENAME);
  if (await fileExists(defaultGguf)) {
    return { binPath: foundBin, ggufModelPath: defaultGguf };
  }
  return null;
}

/**
 * Starts llama-server with GPU acceleration first (Vulkan/Metal/CUDA), runs a live
 * smoke test, and automatically falls back to CPU (--n-gpu-layers 0) if GPU fails.
 */
export async function createManagedLlamaRunner({
  binPath,
  ggufModelPath,
  host = '127.0.0.1',
  ctxSize = 1024,
  startupTimeoutMs = 20000,
  spawnFn = spawn,
  fetchFn = fetch,
  allocatePortFn = allocateFreePort,
  waitForHealthFn = waitForLlamaHealth,
} = {}) {
  let fallbackReason = null;

  const tryStart = async (nGpuLayers, deviceLabel) => {
    const port = await allocatePortFn(host);
    const args = [
      '-m',
      ggufModelPath,
      '--host',
      host,
      '--port',
      String(port),
      '-c',
      String(ctxSize),
      '-ngl',
      String(nGpuLayers),
    ];
    const child = spawnFn(binPath, args, { stdio: 'ignore' });
    const childState = { exited: false, exitCode: null };
    child.once?.('exit', (code) => {
      childState.exited = true;
      childState.exitCode = code;
    });

    const killChild = () => {
      try {
        if (!childState.exited && !child.killed) {
          child.kill('SIGTERM');
        }
      } catch {
        // Best-effort process cleanup
      }
    };

    const baseUrl = `http://${host}:${port}`;
    try {
      await waitForHealthFn(baseUrl, childState, { timeoutMs: startupTimeoutMs, fetchFn });
      const runner = createOpenAiRunner({
        baseUrl: `${baseUrl}/v1`,
        apiModel: path.basename(ggufModelPath),
        fetchFn,
        backend: 'llama-server',
        device: deviceLabel,
        dispose: killChild,
      });
      const smoke = await runner(['你好'], { max_new_tokens: 24 });
      if (!isLikelyValidTranslation(smoke?.[0]?.translation_text)) {
        throw new Error('llama-server smoke test produced empty/invalid translation');
      }
      runner.fallbackReason = fallbackReason;
      return runner;
    } catch (err) {
      killChild();
      throw err;
    }
  };

  try {
    return await tryStart(99, 'gpu');
  } catch (gpuErr) {
    fallbackReason = `llama-server GPU failed (${gpuErr?.message || gpuErr}); fell back to CPU`;
    const cpuRunner = await tryStart(0, 'cpu');
    cpuRunner.fallbackReason = fallbackReason;
    return cpuRunner;
  }
}

export async function downloadFileWithProgress({ url, destPath, fetchFn = fetch, onProgress, signal } = {}) {
  const res = await fetchFn(url, signal ? { signal } : undefined);
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${url} (HTTP ${res.status})`);
  }
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const totalBytes = Number(res.headers?.get?.('content-length') || 0) || 0;
  let receivedBytes = 0;
  const tmpPath = `${destPath}.part`;
  const progressStream = new Transform({
    transform(chunk, _enc, cb) {
      receivedBytes += chunk.length;
      if (typeof onProgress === 'function') {
        const percent = totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : 0;
        onProgress({ receivedBytes, totalBytes, percent, file: path.basename(destPath) });
      }
      cb(null, chunk);
    },
  });
  try {
    await streamPipeline(
      Readable.fromWeb(res.body),
      progressStream,
      fsSync.createWriteStream(tmpPath),
      ...(signal ? [{ signal }] : [])
    );
    if (receivedBytes <= 0 || (totalBytes > 0 && receivedBytes !== totalBytes)) {
      throw new Error(`Incomplete download for ${url} (${receivedBytes}/${totalBytes || '?'} bytes)`);
    }
    await fs.rename(tmpPath, destPath);
    return destPath;
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function hasNonEmptyFileSync(filePath) {
  try {
    const st = fsSync.statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function hasNonEmptyFile(filePath) {
  try {
    const st = await fs.stat(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

export function isGgufModelDownloaded(cacheDir = DEFAULT_CACHE_DIR, explicitModelPath = '') {
  if (explicitModelPath && hasNonEmptyFileSync(explicitModelPath)) {
    return true;
  }
  return hasNonEmptyFileSync(path.join(cacheDir, DEFAULT_GGUF_FILENAME));
}

export async function ensureGgufModel(
  cacheDir,
  explicitModelPath = '',
  {
    hfEndpoint = process.env.HF_ENDPOINT || 'https://huggingface.co',
    fetchFn = fetch,
    onProgress,
    signal,
  } = {}
) {
  if (explicitModelPath && (await hasNonEmptyFile(explicitModelPath))) {
    return explicitModelPath;
  }
  await fs.mkdir(cacheDir, { recursive: true });
  const targetPath = path.join(cacheDir, DEFAULT_GGUF_FILENAME);
  if (await hasNonEmptyFile(targetPath)) {
    return targetPath;
  }

  const hfBase = String(hfEndpoint || 'https://huggingface.co').replace(/\/+$/, '');
  const url = `${hfBase}/${DEFAULT_GGUF_REPO}/resolve/main/${DEFAULT_GGUF_FILENAME}`;
  return downloadFileWithProgress({ url, destPath: targetPath, fetchFn, onProgress, signal });
}

/** Resolves the GGUF path without downloading; throws ModelNotInstalledError when it is missing. */
export async function requireGgufModel(cacheDir, explicitModelPath = '') {
  if (explicitModelPath && (await hasNonEmptyFile(explicitModelPath))) {
    return explicitModelPath;
  }
  const targetPath = path.join(cacheDir, DEFAULT_GGUF_FILENAME);
  if (await hasNonEmptyFile(targetPath)) {
    return targetPath;
  }
  throw new ModelNotInstalledError('translate', '未安装翻译模型，请先在模型管理中安装');
}

async function defaultLoadNodeLlamaModule() {
  return import('node-llama-cpp');
}

/**
 * Loads Bilibili Index-Translate-2B GGUF via node-llama-cpp preferring GPU
 * (Vulkan / Metal / CUDA) with automatic smoke-tested CPU fallback.
 */
export async function createNodeLlamaRunner({
  modelPath,
  requestedGpu = 'auto',
  contextSize = 1024,
  loadLlamaModule = defaultLoadNodeLlamaModule,
} = {}) {
  const { getLlama, LlamaChatSession, QwenChatWrapper } = await loadLlamaModule();
  const wantsGpu = requestedGpu !== false && requestedGpu !== 'cpu';
  const attemptPlan = wantsGpu
    ? [
        { gpu: requestedGpu === 'gpu' ? 'auto' : requestedGpu, gpuLayers: 99, label: null },
        { gpu: false, gpuLayers: 0, label: 'cpu' },
      ]
    : [{ gpu: false, gpuLayers: 0, label: 'cpu' }];

  let fallbackReason = null;
  let lastError = null;

  for (let i = 0; i < attemptPlan.length; i++) {
    const attempt = attemptPlan[i];
    let llama = null;
    let model = null;
    let ctx = null;
    try {
      llama = await getLlama({ gpu: attempt.gpu, build: 'never', logLevel: 'error' });
      if (wantsGpu && i === 0 && llama.gpu === false) {
        fallbackReason = 'No supported GPU backend detected by node-llama-cpp; using CPU';
      }
      const gpuLayers = llama.gpu === false ? 0 : attempt.gpuLayers;
      model = await llama.loadModel({ modelPath, gpuLayers });
      ctx = await model.createContext({ contextSize });
      const sequence = ctx.getSequence();
      const chatWrapper =
        typeof QwenChatWrapper === 'function'
          ? new QwenChatWrapper({ variation: '3.5', thoughts: 'modelInitiated' })
          : undefined;
      const session = new LlamaChatSession({
        contextSequence: sequence,
        ...(chatWrapper ? { chatWrapper } : {}),
      });
      const gpuDevices = llama.gpu === false ? [] : await llama.getGpuDeviceNames().catch(() => []);

      const dispose = async () => {
        await ctx.dispose().catch(() => {});
        await model.dispose().catch(() => {});
        await llama.dispose().catch(() => {});
      };

      const runSingleBatch = async (texts, options = {}) => {
        const out = [];
        for (const item of texts) {
          if (options.signal?.aborted) {
            throw new DOMException('Translation aborted', 'AbortError');
          }
          await session.setChatHistory([]);
          const promptText = buildIndexTranslateMessages(item, {
            mode: options.mode,
            targetLang: options.targetLang,
          })[0].content;
          const temp = typeof options.temperature === 'number' ? options.temperature : 0;
          const promptOpts = {
            maxTokens: options.max_new_tokens || 96,
            temperature: temp,
            signal: options.signal,
            responsePrefix: '<think>\n</think>\n\n',
          };
          const rawAns = await session.prompt(promptText, promptOpts);
          if (options.signal?.aborted) {
            throw new DOMException('Translation aborted', 'AbortError');
          }
          const ans = String(rawAns || '')
            .replace(/^<think>[\s\S]*?<\/think>\s*/i, '')
            .replace(/^<\/think>\s*/i, '');
          out.push({ translation_text: ans });
        }
        return out;
      };
      runSingleBatch.preferredBatchSize = 1;
      runSingleBatch.supportsLeakRepair = true;
      runSingleBatch.backend = 'node-llama-cpp';
      runSingleBatch.device = attempt.label || (llama.gpu === false ? 'cpu' : String(llama.gpu));
      runSingleBatch.gpuDevices = gpuDevices;
      runSingleBatch.modelLabel = path.basename(modelPath);
      runSingleBatch.fallbackReason = fallbackReason;
      runSingleBatch.dispose = dispose;

      // Verify runtime output cleanly before committing GPU backend
      const smoke = await runSingleBatch(['你好'], { max_new_tokens: 24, targetLang: 'en' });
      if (!isLikelyValidTranslation(smoke?.[0]?.translation_text)) {
        throw new Error(`node-llama-cpp (${runSingleBatch.device}) smoke test produced invalid output`);
      }

      return runSingleBatch;
    } catch (err) {
      lastError = err;
      await ctx?.dispose?.().catch(() => {});
      await model?.dispose?.().catch(() => {});
      await llama?.dispose?.().catch(() => {});
      if (i === 0 && wantsGpu) {
        fallbackReason = `node-llama-cpp GPU failed (${err?.message || err}); fell back to CPU`;
      }
    }
  }

  throw lastError || new Error('Failed to initialize node-llama-cpp runner');
}

async function defaultLoadPipeline(cacheDir, options = {}) {
  const engine = options.engine || process.env.TRANSLATOR_ENGINE || 'auto';
  const baseUrl = options.baseUrl ?? process.env.TRANSLATOR_BASE_URL ?? '';
  const apiKey = options.apiKey ?? process.env.TRANSLATOR_API_KEY ?? '';
  const apiModel = options.apiModel ?? process.env.TRANSLATOR_API_MODEL ?? 'Index-Translate-2B';
  const requestedDevice = options.device ?? process.env.TRANSLATOR_DEVICE ?? 'auto';
  const explicitBin = options.llamaServerBin || process.env.LLAMA_SERVER_BIN;
  const explicitGguf = options.ggufModelPath || process.env.LLAMA_MODEL_PATH;

  if (engine === 'openai' || (engine === 'auto' && baseUrl)) {
    return createOpenAiRunner({
      baseUrl,
      apiKey,
      apiModel,
      backend: 'openai-compat',
      device: 'external',
    });
  }

  if (engine === 'llama-server' || (engine === 'auto' && explicitBin)) {
    const discovered =
      explicitBin && explicitGguf
        ? { binPath: explicitBin, ggufModelPath: explicitGguf }
        : await discoverLlamaArtifacts(cacheDir);
    if (discovered) {
      try {
        return await createManagedLlamaRunner(discovered);
      } catch (llamaErr) {
        if (engine === 'llama-server') {
          throw llamaErr;
        }
      }
    } else if (engine === 'llama-server') {
      throw new Error('llama-server binary or Index-Translate-2B GGUF not found');
    }
  }

  const ggufPath = await requireGgufModel(cacheDir, explicitGguf);
  return createNodeLlamaRunner({
    modelPath: ggufPath,
    requestedGpu: requestedDevice,
  });
}

export function createTranslator({
  modelId = DEFAULT_GGUF_FILENAME,
  cacheDir = DEFAULT_CACHE_DIR,
  maxCacheSize = 5000,
  cachePersistPath = null,
  maxPersistentCacheSize = 50000,
  engine = 'auto',
  device = 'auto',
  baseUrl,
  apiKey,
  apiModel,
  llamaServerBin,
  ggufModelPath,
  idleUnloadMs = 0,
  loadPipeline = defaultLoadPipeline,
  installGgufFn = ensureGgufModel,
} = {}) {
  let status = 'idle'; // idle | not_installed | downloading | loading | ready | error
  let lastErrorCode = null;
  let installPromise = null;
  let installAbort = null;
  let installError = null;
  let lastError = null;
  let activeBackend = 'node-llama-cpp';
  let activeDevice = device || process.env.TRANSLATOR_DEVICE || 'auto';
  let activeModelLabel = modelId;
  let activeGpuDevices = [];
  let fallbackReason = null;
  let loadedRunner = null;
  let pipelinePromise = null;
  let idleTimer = null;
  let queueTail = Promise.resolve();
  const cache = new Map();
  let persistentDb = null;
  let persistentInitPromise = null;
  let persistentDisabled = !cachePersistPath;
  let persistentCount = 0;
  let persistentWrites = 0;
  const downloadState = {
    active: false,
    file: null,
    receivedBytes: 0,
    totalBytes: 0,
    percent: 0,
  };

  async function ensurePersistentCache() {
    if (persistentDisabled || !cachePersistPath) return null;
    if (persistentDb) return persistentDb;
    if (!persistentInitPromise) {
      persistentInitPromise = (async () => {
        try {
          await fs.mkdir(path.dirname(cachePersistPath), { recursive: true });
          const { DatabaseSync } = await import('node:sqlite');
          const db = new DatabaseSync(cachePersistPath);
          db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE IF NOT EXISTS translations (
              cache_key TEXT PRIMARY KEY,
              value TEXT NOT NULL,
              updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_translations_updated ON translations(updated_at);
          `);
          const getStmt = db.prepare('SELECT value FROM translations WHERE cache_key = ?');
          const touchStmt = db.prepare('UPDATE translations SET updated_at = ? WHERE cache_key = ?');
          const setStmt = db.prepare(`
            INSERT INTO translations (cache_key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
              value = excluded.value,
              updated_at = excluded.updated_at
          `);
          const countStmt = db.prepare('SELECT COUNT(*) AS cnt FROM translations');
          const pruneStmt = db.prepare(`
            DELETE FROM translations
            WHERE cache_key IN (
              SELECT cache_key FROM translations ORDER BY updated_at ASC LIMIT ?
            )
          `);
          persistentCount = Number(countStmt.get()?.cnt) || 0;
          persistentDb = { db, getStmt, touchStmt, setStmt, countStmt, pruneStmt };
          return persistentDb;
        } catch {
          persistentDisabled = true;
          return null;
        }
      })();
    }
    return persistentInitPromise;
  }

  if (cachePersistPath) {
    void ensurePersistentCache();
  }

  function resetDownloadState() {
    downloadState.active = false;
    downloadState.file = null;
    downloadState.receivedBytes = 0;
    downloadState.totalBytes = 0;
    downloadState.percent = 0;
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function touchIdleTimer() {
    clearIdleTimer();
    if (idleUnloadMs > 0 && loadedRunner) {
      idleTimer = setTimeout(() => {
        shutdown().catch(() => {});
      }, idleUnloadMs);
      idleTimer.unref?.();
    }
  }

  function putMemoryCache(key, value) {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= maxCacheSize) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
  }

  function getCached(key) {
    if (cache.has(key)) {
      const val = cache.get(key);
      // refresh LRU order
      cache.delete(key);
      cache.set(key, val);
      return val;
    }
    if (!persistentDb) return null;
    try {
      const row = persistentDb.getStmt.get(key);
      if (!row || typeof row.value !== 'string') return null;
      persistentDb.touchStmt.run(Date.now(), key);
      putMemoryCache(key, row.value);
      return row.value;
    } catch {
      return null;
    }
  }

  function setCached(key, value) {
    putMemoryCache(key, value);
    if (!persistentDb) return;
    try {
      const now = Date.now();
      const res = persistentDb.setStmt.run(key, value, now);
      if (res?.changes > 0) {
        persistentWrites += 1;
        persistentCount = Math.max(persistentCount, Number(persistentDb.countStmt.get()?.cnt) || 0);
      }
      if (maxPersistentCacheSize > 0 && persistentWrites % 100 === 0 && persistentCount > maxPersistentCacheSize) {
        const excess = persistentCount - maxPersistentCacheSize;
        if (excess > 0) {
          persistentDb.pruneStmt.run(excess);
          persistentCount = Number(persistentDb.countStmt.get()?.cnt) || 0;
        }
      }
    } catch {
      // keep working cleanly with in-memory LRU if disk write fails
    }
  }

  async function ensurePipeline() {
    if (!pipelinePromise) {
      status = 'loading';
      lastError = null;
      lastErrorCode = null;
      fallbackReason = null;
      const onProgress = ({ receivedBytes, totalBytes, percent, file }) => {
        status = 'downloading';
        downloadState.active = true;
        downloadState.file = file || DEFAULT_GGUF_FILENAME;
        downloadState.receivedBytes = receivedBytes;
        downloadState.totalBytes = totalBytes;
        downloadState.percent = percent;
      };
      pipelinePromise = Promise.resolve()
        .then(() =>
          loadPipeline(cacheDir, {
            engine,
            device,
            baseUrl,
            apiKey,
            apiModel,
            llamaServerBin,
            ggufModelPath,
            onProgress,
          })
        )
        .then((fn) => {
          resetDownloadState();
          loadedRunner = fn;
          activeBackend = fn?.backend || 'node-llama-cpp';
          activeDevice = fn?.device || activeDevice;
          activeModelLabel = fn?.modelLabel || modelId;
          activeGpuDevices = Array.isArray(fn?.gpuDevices) ? fn.gpuDevices : [];
          fallbackReason = fn?.fallbackReason || null;
          status = 'ready';
          touchIdleTimer();
          return fn;
        })
        .catch((err) => {
          if (!installPromise) resetDownloadState();
          status = installPromise
            ? 'downloading'
            : err?.code === 'MODEL_NOT_INSTALLED'
              ? 'not_installed'
              : 'error';
          lastError = err?.message || String(err);
          lastErrorCode = err?.code || null;
          pipelinePromise = null;
          loadedRunner = null;
          throw err;
        });
    }
    return pipelinePromise;
  }

  async function shutdown() {
    clearIdleTimer();
    resetDownloadState();
    const runner = loadedRunner;
    loadedRunner = null;
    pipelinePromise = null;
    status = 'idle';
    if (typeof runner?.dispose === 'function') {
      await runner.dispose();
    }
    if (persistentInitPromise) {
      await persistentInitPromise.catch(() => null);
    }
    if (persistentDb?.db) {
      try {
        persistentDb.db.close();
      } catch {
        // ignore close errors
      }
      persistentDb = null;
      persistentInitPromise = null;
    }
  }

  function runExclusive(taskFn) {
    const next = queueTail.then(taskFn, taskFn);
    queueTail = next.catch(() => {});
    return next;
  }

  async function translateTexts(
    texts,
    { mode = 'danmaku', targetLang = DEFAULT_TARGET_LANG, sourceLang = '', signal } = {}
  ) {
    const startMs = performance.now();
    await ensurePersistentCache();
    const lang = resolveTargetLanguage(targetLang);
    const inputs = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : [];
    const results = new Array(inputs.length);
    const pendingByNormalized = new Map(); // normalized key -> array of callback writers

    let cachedCount = 0;

    for (let idx = 0; idx < inputs.length; idx++) {
      const raw = inputs[idx];
      if (!needsTranslation(raw, lang.code, { sourceLang })) {
        results[idx] = raw;
        continue;
      }
      const normKey = normalizeTranslationKey(raw);
      const cacheKey = `${lang.code}:${mode}:${normKey}`;
      const cached = getCached(cacheKey);
      if (cached !== null) {
        results[idx] = cached;
        cachedCount++;
        continue;
      }

      if (!pendingByNormalized.has(normKey)) {
        pendingByNormalized.set(normKey, []);
      }
      pendingByNormalized.get(normKey).push((translated) => {
        results[idx] = translated;
      });
    }

    if (pendingByNormalized.size === 0) {
      touchIdleTimer();
      return {
        translations: results,
        cachedCount,
        translatedCount: 0,
        targetLang: lang.code,
        durationMs: Math.round(performance.now() - startMs),
      };
    }

    if (signal?.aborted) {
      throw new DOMException('Translation aborted', 'AbortError');
    }

    const uniqueEntries = [...pendingByNormalized.entries()];
    const flatChunks = [];
    const entrySpecs = uniqueEntries.map(([normKey]) => {
      const segments = splitPreservedSegments(normKey, { targetLang: lang.code, sourceLang });
      const specParts = segments.map((seg) => {
        if (seg.preserve) {
          return { preserve: true, text: seg.text };
        }
        const subChunks = chunkLongText(seg.text, 240);
        const indices = subChunks.map((chunk) => {
          const chunkIdx = flatChunks.length;
          flatChunks.push(chunk);
          return chunkIdx;
        });
        return { preserve: false, indices, original: seg.text };
      });
      return { normKey, cacheKey: `${lang.code}:${mode}:${normKey}`, specParts };
    });

    const maxNewTokensCap =
      mode === 'comment' ? 220 : mode === 'subtitle' ? 180 : mode === 'cover' ? 48 : 64;

    const translatedFlat = await runExclusive(async () => {
      if (signal?.aborted) {
        throw new DOMException('Translation aborted', 'AbortError');
      }
      const translator = await ensurePipeline();
      if (signal?.aborted) {
        throw new DOMException('Translation aborted', 'AbortError');
      }

      const indexedChunks = flatChunks.map((text, idx) => ({ text, idx }));
      indexedChunks.sort((a, b) => a.text.length - b.text.length);

      const out = new Array(flatChunks.length);
      const batchSize =
        typeof translator.preferredBatchSize === 'number' && translator.preferredBatchSize > 0
          ? translator.preferredBatchSize
          : 4;
      for (let i = 0; i < indexedChunks.length; i += batchSize) {
        if (signal?.aborted) {
          throw new DOMException('Translation aborted', 'AbortError');
        }
        const sliceObjs = indexedChunks.slice(i, i + batchSize);
        const slice = sliceObjs.map((o) => o.text);
        const maxLenInSlice = slice.reduce((m, s) => Math.max(m, s.length), 0);
        const sliceMaxNewTokens = Math.min(
          maxNewTokensCap,
          Math.max(24, Math.ceil(maxLenInSlice * 3) + 12)
        );

        const batchOut = await translator(slice, {
          num_beams: 1,
          max_new_tokens: sliceMaxNewTokens,
          mode,
          targetLang: lang.code,
          signal,
        });
        for (let j = 0; j < sliceObjs.length; j++) {
          const itemOut = Array.isArray(batchOut) ? batchOut[j] : batchOut;
          const orig = sliceObjs[j].text;
          let cleaned = cleanTranslation(itemOut?.translation_text || orig, orig, { mode });
          if (isRunawayTranslation(orig, cleaned)) {
            cleaned = await retryRunaway({ orig, translator, mode, targetLang: lang.code, signal });
          }
          if (translator.supportsLeakRepair && !lang.allowCjkOutput && hasChinese(cleaned)) {
            cleaned = await repairChineseLeak({
              cleaned,
              orig,
              translator,
              mode,
              targetLang: lang.code,
              maxNewTokens: sliceMaxNewTokens,
              signal,
            });
          }
          out[sliceObjs[j].idx] = cleaned || orig;
        }
        // Yield to event loop so video /api/stream proxy requests never stall
        await new Promise((r) => setImmediate(r));
      }
      touchIdleTimer();
      return out;
    });

    for (let i = 0; i < entrySpecs.length; i++) {
      const { normKey, cacheKey, specParts } = entrySpecs[i];
      const rebuilt = specParts
        .map((part) => {
          if (part.preserve) return part.text;
          return part.indices.map((idx) => translatedFlat[idx]).join(' ').trim();
        })
        .reduce((acc, cur) => {
          if (!acc) return cur;
          if (!cur) return acc;
          const needsSpace = !/\s$/.test(acc) && !/^\s/.test(cur);
          return needsSpace ? `${acc} ${cur}` : `${acc}${cur}`;
        }, '');

      const finalValue = rebuilt || normKey;
      setCached(cacheKey, finalValue);
      for (const assign of uniqueEntries[i][1]) {
        assign(finalValue);
      }
    }

    return {
      translations: results,
      cachedCount,
      translatedCount: entrySpecs.length,
      targetLang: lang.code,
      durationMs: Math.round(performance.now() - startMs),
    };
  }

  function warmup() {
    return runExclusive(() => ensurePipeline()).catch(() => null);
  }

  function getExplicitModelPath() {
    return ggufModelPath || process.env.LLAMA_MODEL_PATH || '';
  }

  function usesExternalService() {
    const effectiveEngine = engine || process.env.TRANSLATOR_ENGINE || 'auto';
    const effectiveBaseUrl = baseUrl ?? process.env.TRANSLATOR_BASE_URL ?? '';
    return effectiveEngine === 'openai' || (effectiveEngine === 'auto' && Boolean(effectiveBaseUrl));
  }

  function managedModelPath() {
    return path.join(cacheDir, DEFAULT_GGUF_FILENAME);
  }

  function getModelInfo() {
    const explicitPath = getExplicitModelPath();
    const external = usesExternalService();
    const managed = !external && !explicitPath;
    const filePath = explicitPath || managedModelPath();
    let sizeBytes = 0;
    try {
      const st = fsSync.statSync(filePath);
      if (st.isFile()) sizeBytes = st.size;
    } catch {
      // not on disk
    }
    const installed = external || sizeBytes > 0;
    let state = installed ? 'installed' : 'not_installed';
    if (installPromise) state = 'downloading';
    else if (installed && loadedRunner) state = 'in_use';
    return {
      id: TRANSLATE_MODEL_ID,
      category: 'translate',
      name: 'Index-Translate-2B (Q4_K_M)',
      repo: DEFAULT_GGUF_REPO,
      managed,
      external,
      installed,
      state,
      sizeBytes: sizeBytes || TRANSLATE_MODEL_APPROX_BYTES,
      download: installPromise ? { ...downloadState } : null,
      error: installError,
    };
  }

  function installModel() {
    const info = getModelInfo();
    if (!info.managed) {
      return Promise.reject(new Error('当前翻译模型由外部配置提供，无法在这里安装'));
    }
    if (info.installed) return Promise.resolve(info);
    if (installPromise) return installPromise;

    installAbort = new AbortController();
    installError = null;
    status = 'downloading';
    lastError = null;
    lastErrorCode = null;
    downloadState.active = true;
    downloadState.file = DEFAULT_GGUF_FILENAME;
    installPromise = installGgufFn(cacheDir, '', {
      signal: installAbort.signal,
      onProgress: ({ receivedBytes, totalBytes, percent, file }) => {
        downloadState.active = true;
        downloadState.file = file || DEFAULT_GGUF_FILENAME;
        downloadState.receivedBytes = receivedBytes;
        downloadState.totalBytes = totalBytes;
        downloadState.percent = percent;
      },
    })
      .then(() => {
        status = loadedRunner ? 'ready' : 'idle';
        return getModelInfo();
      })
      .catch((err) => {
        const aborted = installAbort?.signal.aborted || err?.name === 'AbortError';
        installError = aborted ? null : err?.message || String(err);
        status = 'idle';
        throw err;
      })
      .finally(() => {
        resetDownloadState();
        installPromise = null;
        installAbort = null;
      });
    return installPromise;
  }

  function cancelInstall() {
    installAbort?.abort();
  }

  async function uninstallModel() {
    const info = getModelInfo();
    if (!info.managed) {
      throw new Error('当前翻译模型由外部配置提供，无法在这里卸载');
    }
    if (installPromise) {
      cancelInstall();
      await installPromise.catch(() => {});
    }
    await runExclusive(async () => {
      clearIdleTimer();
      const runner = loadedRunner;
      loadedRunner = null;
      pipelinePromise = null;
      if (typeof runner?.dispose === 'function') {
        await runner.dispose();
      }
      const target = managedModelPath();
      await fs.rm(target, { force: true });
      await fs.rm(`${target}.part`, { force: true });
      status = 'idle';
      lastError = null;
      lastErrorCode = null;
      installError = null;
    });
  }

  /** Drops the loaded model so the next request reloads it, e.g. after a GPU component is installed or removed. */
  async function reloadModel() {
    await runExclusive(async () => {
      clearIdleTimer();
      const runner = loadedRunner;
      loadedRunner = null;
      pipelinePromise = null;
      if (!installPromise) status = 'idle';
      if (typeof runner?.dispose === 'function') {
        await runner.dispose();
      }
    });
  }

  function getStatus() {
    return {
      model: activeModelLabel,
      repo: DEFAULT_GGUF_REPO,
      downloaded: isGgufModelDownloaded(cacheDir, ggufModelPath),
      backend: activeBackend,
      device: activeDevice,
      gpuDevices: activeGpuDevices,
      state: status,
      cacheSize: persistentDb ? Math.max(cache.size, persistentCount) : cache.size,
      persistentCache: Boolean(cachePersistPath && !persistentDisabled),
      fallbackReason,
      error: lastError,
      errorCode: lastErrorCode,
      download: { ...downloadState },
      defaultTargetLang: DEFAULT_TARGET_LANG,
      languages: TARGET_LANGUAGES,
    };
  }

  return {
    translateTexts,
    warmup,
    getStatus,
    getModelInfo,
    installModel,
    cancelInstall,
    uninstallModel,
    reloadModel,
    shutdown,
  };
}

export const defaultTranslator = createTranslator();

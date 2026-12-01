import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { DATA_DIR } from '../paths.js';
import { getUserAgentHeaders, WWW_REFERER } from './cookies.js';
import { downloadFileWithProgress } from './translator.js';
import { ModelNotInstalledError } from './models.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const DEFAULT_ASR_CACHE_DIR = path.join(DATA_DIR, 'models', 'asr');
export const DEFAULT_ASR_TRANSCRIPT_CACHE_DIR = path.join(DATA_DIR, 'asr-transcripts');

export const ASR_SAMPLE_RATE = 16000;
export const SENSEVOICE_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
export const SILERO_VAD_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx';

const SENSEVOICE_DIR_NAME = 'sense-voice-zh-en-ja-ko-yue-int8';
const VAD_FILE_NAME = 'silero_vad.onnx';
const MODEL_FILE_NAME = 'model.int8.onnx';
export const ASR_MODEL_ID = 'sensevoice-small-int8';
const ASR_MODEL_APPROX_BYTES = 240193589;
const TOKENS_FILE_NAME = 'tokens.txt';
const VAD_WINDOW_SAMPLES = 512;

const ASR_SOFT_SENTENCE_WEIGHT = 7;
const ASR_CLAUSE_FALLBACK_WEIGHT = 18;
const ASR_MAX_CUE_WEIGHT = 44;
const ASR_HARD_MAX_WEIGHT = 56;
const STRONG_BREAK_RE = /[。！？!?\n]$/;
const CLAUSE_BREAK_RE = /[，、；：,;]$/;
const PUNCT_ONLY_RE = /^[.,!?;:。，！？；：、…\s]+$/;

export function cleanAsrText(raw) {
  let out = String(raw || '')
    .replace(/\u2581/g, ' ')
    .replace(/<\|[^|>\n]+\|>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!out || PUNCT_ONLY_RE.test(out)) {
    return '';
  }
  return out;
}

function finalizeSplitCueText(raw, { keepTerminalStrongPunct = true } = {}) {
  let cleaned = cleanAsrText(raw)
    .replace(/^[，、；：,;\s]+|[，、；：,;\s]+$/g, '')
    .trim();
  if (!keepTerminalStrongPunct) {
    cleaned = cleaned.replace(/[。！？!?]+$/g, '').trim();
  }
  if (!cleaned || PUNCT_ONLY_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

/**
 * Estimates display width of a subtitle fragment (CJK=1.0, ASCII=0.55, spaces=0.25).
 */
export function measureVisualWeight(text) {
  const str = String(text || '').replace(/<\|[^|>\n]+\|>/g, '');
  let weight = 0;
  for (const ch of str) {
    if (/\s/.test(ch)) {
      weight += 0.25;
    } else if (/[\u0021-\u007e]/.test(ch)) {
      weight += 0.55;
    } else {
      weight += 1;
    }
  }
  return weight;
}

/**
 * Fallback splitter when only plain text is available without per-token timestamps.
 * Prioritizes complete sentences so downstream translation receives intact context.
 */
export function splitTextByWeight(text, maxWeight = ASR_MAX_CUE_WEIGHT) {
  const cleaned = cleanAsrText(text);
  if (!cleaned) return [];
  if (measureVisualWeight(cleaned) <= maxWeight + 4) {
    return [cleaned];
  }

  const out = [];
  let bufChars = [];
  let weight = 0;
  let lastBreakPos = -1;

  const flush = (endPos) => {
    const piece = finalizeSplitCueText(bufChars.slice(0, endPos).join(''));
    if (piece) out.push(piece);
    bufChars = bufChars.slice(endPos);
    weight = measureVisualWeight(bufChars.join(''));
    lastBreakPos = -1;
  };

  const chars = [...cleaned];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    bufChars.push(ch);
    weight += measureVisualWeight(ch);

    const isStrong = STRONG_BREAK_RE.test(ch);
    const isClause = CLAUSE_BREAK_RE.test(ch);
    if ((isStrong && weight >= ASR_SOFT_SENTENCE_WEIGHT) || (isClause && weight >= ASR_CLAUSE_FALLBACK_WEIGHT)) {
      lastBreakPos = bufChars.length;
    }

    if (i === chars.length - 1) {
      flush(bufChars.length);
      break;
    }

    const nextCh = chars[i + 1];
    const remainingWeight = measureVisualWeight(chars.slice(i + 1).join(''));

    if (isStrong && weight >= ASR_SOFT_SENTENCE_WEIGHT && (remainingWeight >= 5 || weight >= 28)) {
      flush(bufChars.length);
    } else if (weight >= maxWeight) {
      if (lastBreakPos > 0) {
        flush(lastBreakPos);
        continue;
      }
      if (PUNCT_ONLY_RE.test(nextCh)) continue;
      if (/[A-Za-z0-9]/.test(ch) && /[A-Za-z0-9]/.test(nextCh) && weight < ASR_HARD_MAX_WEIGHT) continue;
      if (remainingWeight <= 4 && weight < ASR_HARD_MAX_WEIGHT) continue;
      flush(bufChars.length);
    }
  }
  return out;
}

/**
 * Splits a VAD segment ASR result into short, screen-friendly subtitle cues using
 * real token timestamps when provided, or proportional timing fallback otherwise.
 */
export function splitAsrResultIntoCues(res, segStartSec = 0, segDurationSec = 1) {
  const safeStart = Math.max(0, Number(segStartSec) || 0);
  const safeDur = Math.max(0.3, Number(segDurationSec) || 0.3);
  const tokens = Array.isArray(res?.tokens) ? res.tokens : null;
  const timestamps = Array.isArray(res?.timestamps) ? res.timestamps : null;

  if (!tokens || !timestamps || tokens.length === 0 || tokens.length !== timestamps.length) {
    const chunks = splitTextByWeight(res?.text || '', ASR_MAX_CUE_WEIGHT);
    if (chunks.length === 0) return [];
    const totalWeight = chunks.reduce((acc, s) => acc + Math.max(1, measureVisualWeight(s)), 0);
    let cursor = safeStart;
    return chunks.map((content, idx) => {
      const share = Math.max(1, measureVisualWeight(content)) / totalWeight;
      const from = Number(cursor.toFixed(3));
      const nextEnd = idx === chunks.length - 1 ? safeStart + safeDur : cursor + safeDur * share;
      const to = Math.max(Number((from + 0.25).toFixed(3)), Number(nextEnd.toFixed(3)));
      cursor = to + 0.01;
      return { from, to, content };
    });
  }

  const normalized = [];
  let lastTs = 0;
  for (let i = 0; i < tokens.length; i++) {
    const rawTok = String(tokens[i] || '').replace(/\u2581/g, ' ');
    if (!rawTok || /^<\|[^|>\n]+\|>$/.test(rawTok.trim())) continue;
    const rawTs = Number(timestamps[i]);
    const ts = Number.isFinite(rawTs) ? Math.max(lastTs, rawTs) : lastTs;
    lastTs = ts;
    normalized.push({
      text: rawTok,
      ts,
      weight: measureVisualWeight(rawTok),
    });
  }
  if (normalized.length === 0) return [];

  const n = normalized.length;
  const suffixWeight = new Array(n).fill(0);
  for (let i = n - 2; i >= 0; i--) {
    suffixWeight[i] = suffixWeight[i + 1] + normalized[i + 1].weight;
  }

  const cues = [];
  let chunkStart = 0;
  let chunkWeight = 0;
  let lastBreakIdx = -1;

  for (let i = 0; i < n; i++) {
    const item = normalized[i];
    chunkWeight += item.weight;

    const trimmedTok = item.text.trim();
    const isStrong = STRONG_BREAK_RE.test(trimmedTok);
    const isClause = CLAUSE_BREAK_RE.test(trimmedTok);
    if ((isStrong && chunkWeight >= ASR_SOFT_SENTENCE_WEIGHT) || (isClause && chunkWeight >= ASR_CLAUSE_FALLBACK_WEIGHT)) {
      lastBreakIdx = i;
    }

    const isLast = i === n - 1;
    let flushEndIdx = -1;
    if (isLast) {
      flushEndIdx = i;
    } else {
      const nextTok = normalized[i + 1].text;
      const remaining = suffixWeight[i];
      if (isStrong && chunkWeight >= ASR_SOFT_SENTENCE_WEIGHT && (remaining >= 5 || chunkWeight >= 28)) {
        flushEndIdx = i;
      } else if (chunkWeight >= ASR_MAX_CUE_WEIGHT) {
        if (lastBreakIdx >= chunkStart) {
          flushEndIdx = lastBreakIdx;
          i = lastBreakIdx;
        } else {
          const nextTrimmed = nextTok.trim();
          const isMidLatinWord = /[A-Za-z0-9]$/.test(item.text) && /^[A-Za-z0-9]/.test(nextTok);
          if (!PUNCT_ONLY_RE.test(nextTrimmed) && (!isMidLatinWord || chunkWeight >= ASR_HARD_MAX_WEIGHT) && (remaining > 4 || chunkWeight >= ASR_HARD_MAX_WEIGHT)) {
            flushEndIdx = i;
          }
        }
      }
    }

    if (flushEndIdx < 0) continue;

    const slice = normalized.slice(chunkStart, flushEndIdx + 1);
    const content = finalizeSplitCueText(slice.map((s) => s.text).join(''));
    chunkStart = flushEndIdx + 1;
    chunkWeight = 0;
    lastBreakIdx = -1;
    if (!content) continue;

    const startRel = slice[0].ts;
    const endTokenRel = slice[slice.length - 1].ts;
    const nextTokenRel = chunkStart < n ? normalized[chunkStart].ts : null;

    let from = Number((safeStart + startRel).toFixed(3));
    const prevCue = cues[cues.length - 1];
    if (prevCue && from <= prevCue.to) {
      const minNext = Number((prevCue.to + 0.01).toFixed(3));
      if (from - 0.01 >= prevCue.from + 0.25) {
        prevCue.to = Number((from - 0.01).toFixed(3));
      } else {
        from = minNext;
      }
    }

    let rawTo;
    if (nextTokenRel !== null) {
      const candidateEnd = safeStart + Math.min(nextTokenRel - 0.01, Math.max(endTokenRel + 0.15, endTokenRel + 0.45));
      rawTo = Math.max(from + 0.25, candidateEnd);
    } else {
      const segmentEnd = safeStart + Math.max(endTokenRel + 0.35, Math.min(safeDur, endTokenRel + 0.9));
      rawTo = Math.max(from + 0.3, segmentEnd);
    }

    cues.push({
      from,
      to: Number(rawTo.toFixed(3)),
      content,
    });
  }

  return cues;
}

/**
 * Picks the lightest audio-only stream (lower bandwidth downloads faster for 16kHz speech ASR),
 * or falls back to progressive durl stream if audioStreams are unavailable.
 */
export function pickAudioStreamForAsr(session) {
  if (!session || typeof session !== 'object') return null;
  if (Array.isArray(session.audioStreams) && session.audioStreams.length > 0) {
    const sorted = [...session.audioStreams]
      .filter((s) => Array.isArray(s.candidateUrls) && s.candidateUrls.length > 0)
      .sort((a, b) => {
        const bwA = Number(a.bandwidth) || Number.MAX_SAFE_INTEGER;
        const bwB = Number(b.bandwidth) || Number.MAX_SAFE_INTEGER;
        return bwA - bwB;
      });
    if (sorted[0]) return sorted[0];
  }
  if (Array.isArray(session.durlStreams) && session.durlStreams.length > 0) {
    return session.durlStreams.find(
      (d) => Array.isArray(d.candidateUrls) && d.candidateUrls.length > 0
    ) || null;
  }
  return null;
}

export function getAsrModelPaths(cacheDir = DEFAULT_ASR_CACHE_DIR) {
  return {
    cacheDir,
    vadModelPath: path.join(cacheDir, VAD_FILE_NAME),
    senseVoiceDir: path.join(cacheDir, SENSEVOICE_DIR_NAME),
    senseVoiceModelPath: path.join(cacheDir, SENSEVOICE_DIR_NAME, MODEL_FILE_NAME),
    tokensPath: path.join(cacheDir, SENSEVOICE_DIR_NAME, TOKENS_FILE_NAME),
  };
}

export function isAsrModelsDownloaded(cacheDir = DEFAULT_ASR_CACHE_DIR) {
  const paths = getAsrModelPaths(cacheDir);
  return (
    fsSync.existsSync(paths.vadModelPath) &&
    fsSync.existsSync(paths.senseVoiceModelPath) &&
    fsSync.existsSync(paths.tokensPath)
  );
}

/**
 * Downloads Silero VAD + SenseVoiceSmall (int8) ONNX files on first use if missing.
 */
export async function ensureAsrModels(
  cacheDir = DEFAULT_ASR_CACHE_DIR,
  {
    hfEndpoint = process.env.HF_ENDPOINT || 'https://huggingface.co',
    vadUrl = process.env.SHERPA_VAD_URL || SILERO_VAD_URL,
    fetchFn = fetch,
    onProgress,
    signal,
  } = {}
) {
  const paths = getAsrModelPaths(cacheDir);
  await fs.mkdir(paths.senseVoiceDir, { recursive: true });
  const hfBase = String(hfEndpoint || 'https://huggingface.co').replace(/\/+$/, '');

  const required = [
    {
      url: vadUrl,
      destPath: paths.vadModelPath,
    },
    {
      url: `${hfBase}/${SENSEVOICE_REPO}/resolve/main/${TOKENS_FILE_NAME}`,
      destPath: paths.tokensPath,
    },
    {
      url: `${hfBase}/${SENSEVOICE_REPO}/resolve/main/${MODEL_FILE_NAME}`,
      destPath: paths.senseVoiceModelPath,
    },
  ];

  for (const spec of required) {
    if (fsSync.existsSync(spec.destPath)) {
      const st = await fs.stat(spec.destPath).catch(() => null);
      if (st && st.size > 0) continue;
    }
    await downloadFileWithProgress({
      url: spec.url,
      destPath: spec.destPath,
      fetchFn,
      onProgress,
      signal,
    });
  }

  return paths;
}

/** Returns the model paths without downloading; throws ModelNotInstalledError when files are missing. */
export async function requireAsrModels(cacheDir = DEFAULT_ASR_CACHE_DIR) {
  if (!isAsrModelsDownloaded(cacheDir)) {
    throw new ModelNotInstalledError('asr', '未安装语音识别模型，请先在模型管理中安装');
  }
  return getAsrModelPaths(cacheDir);
}

function dirSizeSync(target) {
  let total = 0;
  try {
    const st = fsSync.statSync(target);
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    for (const entry of fsSync.readdirSync(target)) {
      total += dirSizeSync(path.join(target, entry));
    }
  } catch {
    // missing entries count as 0
  }
  return total;
}

async function defaultLoadSherpaModule() {
  const mod = await import('sherpa-onnx-node');
  return mod.default || mod;
}

async function openUpstreamAudioResponse(streamObj, { bvid = '', signal, fetchFn = fetch }) {
  const referer = bvid ? `https://www.bilibili.com/video/${bvid}` : WWW_REFERER;
  const headers = getUserAgentHeaders(referer);
  let lastError = null;
  let lastStatus = 502;

  for (const url of streamObj.candidateUrls) {
    try {
      const res = await fetchFn(url, { headers, signal });
      if (res.ok && res.body) {
        return res;
      }
      lastStatus = res.status;
      await res.body?.cancel?.().catch(() => {});
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      lastError = err;
    }
  }
  throw new Error(
    `拉取音轨失败 (${lastError ? lastError.message : `HTTP ${lastStatus}`})`
  );
}

/**
 * Splits raw unaligned PCM s32/f32 byte buffers safely into aligned Float32Array slices.
 */
export function appendAlignedPcmBytes(prevRemainder, chunk) {
  const buf = prevRemainder?.length > 0 ? Buffer.concat([prevRemainder, chunk]) : chunk;
  const alignedBytes = buf.length - (buf.length % 4);
  const nextRemainder = alignedBytes < buf.length ? Buffer.from(buf.subarray(alignedBytes)) : Buffer.alloc(0);
  if (alignedBytes === 0) {
    return { samples: new Float32Array(0), remainder: nextRemainder };
  }
  const alignedSlice = buf.subarray(0, alignedBytes);
  const copy = new Uint8Array(alignedBytes);
  copy.set(alignedSlice);
  return {
    samples: new Float32Array(copy.buffer),
    remainder: nextRemainder,
  };
}

/**
 * Manages SenseVoiceSmall + Silero VAD lifecycle and background per-session transcription jobs.
 */
export function createAsrService({
  cacheDir = DEFAULT_ASR_CACHE_DIR,
  transcriptCacheDir = null,
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
  idleTimeoutMs = 10 * 60 * 1000,
  loadSherpaModule = defaultLoadSherpaModule,
  ensureModelsFn = requireAsrModels,
  installModelsFn = ensureAsrModels,
  fetchFn = fetch,
  spawnFn = spawn,
} = {}) {
  let recognizerPromise = null;
  let loadedRecognizer = null;
  let idleTimer = null;
  let modelLoadState = isAsrModelsDownloaded(cacheDir) ? 'cached' : 'idle';
  let sharedDownload = { active: false, file: '', receivedBytes: 0, totalBytes: 0, percent: 0 };
  const activeJobs = new Set();
  let installPromise = null;
  let installAbort = null;
  let installError = null;

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function touchIdleTimer() {
    clearIdleTimer();
    if (!(idleTimeoutMs > 0) || activeJobs.size > 0) return;
    idleTimer = setTimeout(() => {
      loadedRecognizer = null;
      recognizerPromise = null;
      modelLoadState = isAsrModelsDownloaded(cacheDir) ? 'cached' : 'idle';
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  async function ensureRecognizer() {
    if (loadedRecognizer) return loadedRecognizer;
    if (recognizerPromise) return recognizerPromise;

    recognizerPromise = (async () => {
      modelLoadState = 'loading';
      const paths = await ensureModelsFn(cacheDir, { fetchFn });

      const sherpa = await loadSherpaModule();
      const threads = Math.max(2, Math.min(8, os.cpus().length || 4));
      const recognizer = await sherpa.OfflineRecognizer.createAsync({
        featConfig: { sampleRate: ASR_SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
          senseVoice: {
            model: paths.senseVoiceModelPath,
            language: 'auto',
            useInverseTextNormalization: 1,
          },
          tokens: paths.tokensPath,
          numThreads: threads,
          provider: 'cpu',
          debug: 0,
        },
      });
      loadedRecognizer = { sherpa, recognizer, paths };
      modelLoadState = 'ready';
      return loadedRecognizer;
    })();

    try {
      return await recognizerPromise;
    } catch (err) {
      recognizerPromise = null;
      modelLoadState = err?.code === 'MODEL_NOT_INSTALLED' ? 'idle' : 'error';
      if (installPromise) modelLoadState = 'downloading';
      throw err;
    }
  }

  async function runJob(job, session) {
    activeJobs.add(job);
    clearIdleTimer();
    let ff = null;
    let vad = null;
    let totalSamplesFed = 0;
    let onAbort = null;

    try {
      job.state = modelLoadState === 'ready' ? 'loading' : modelLoadState === 'downloading' ? 'downloading' : 'loading';
      const { sherpa, recognizer, paths } = await ensureRecognizer();
      if (job.abortController.signal.aborted) {
        job.state = 'cancelled';
        return;
      }

      const streamObj = pickAudioStreamForAsr(session);
      if (!streamObj) {
        throw new Error('当前视频没有可用的音频流供识别');
      }

      vad = new sherpa.Vad(
        {
          sileroVad: {
            model: paths.vadModelPath,
            threshold: 0.45,
            minSilenceDuration: 0.30,
            minSpeechDuration: 0.25,
            maxSpeechDuration: 12,
            windowSize: VAD_WINDOW_SAMPLES,
          },
          sampleRate: ASR_SAMPLE_RATE,
          numThreads: 2,
          provider: 'cpu',
          debug: 0,
        },
        120
      );

      job.state = 'running';
      const audioRes = await openUpstreamAudioResponse(streamObj, {
        bvid: session.bvid,
        signal: job.abortController.signal,
        fetchFn,
      });

      ff = spawnFn(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          String(ASR_SAMPLE_RATE),
          '-f',
          'f32le',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );

      let ffStderr = '';
      ff.stderr?.on?.('data', (d) => {
        if (ffStderr.length < 1024) ffStderr += d.toString();
      });

      onAbort = () => {
        try {
          if (!ff.killed) ff.kill('SIGTERM');
        } catch {
          // ignore
        }
      };
      job.abortController.signal.addEventListener('abort', onAbort, { once: true });

      const readableBody = Readable.fromWeb(audioRes.body);
      let bodyStreamError = null;
      readableBody.on('error', (err) => {
        bodyStreamError = err;
        try {
          ff.stdin.destroy();
        } catch {
          // ignore
        }
      });
      ff.stdin.on('error', () => {});
      readableBody.pipe(ff.stdin);

      let pcmRemainder = Buffer.alloc(0);
      let vadQueue = new Float32Array(0);
      let chain = Promise.resolve();

      const drainVad = async (flush = false) => {
        if (flush && vad) {
          vad.flush();
        }
        while (vad && !vad.isEmpty()) {
          if (job.abortController.signal.aborted) break;
          const seg = vad.front(false);
          vad.pop();
          if (!seg?.samples || seg.samples.length === 0) continue;

          const startSample = Number(seg.start) || 0;
          const startSec = Math.max(0, startSample / ASR_SAMPLE_RATE);
          const segDurSec = seg.samples.length / ASR_SAMPLE_RATE;

          const stream = recognizer.createStream();
          stream.acceptWaveform({ sampleRate: ASR_SAMPLE_RATE, samples: seg.samples });
          const res = await recognizer.decodeAsync(stream);
          const cues = splitAsrResultIntoCues(res, startSec, segDurSec);
          for (const cue of cues) {
            const prevItem = job.items[job.items.length - 1];
            let from = cue.from;
            if (prevItem && from <= prevItem.to) {
              from = Number((prevItem.to + 0.01).toFixed(3));
            }
            const to = Math.max(Number((from + 0.25).toFixed(3)), cue.to);
            job.items.push({
              index: job.items.length,
              from,
              to,
              content: cue.content,
            });
          }
          await new Promise((r) => setImmediate(r));
        }
      };

      const feedSamples = (samples) => {
        if (samples.length === 0) return;
        const combined = new Float32Array(vadQueue.length + samples.length);
        combined.set(vadQueue, 0);
        combined.set(samples, vadQueue.length);

        let offset = 0;
        while (offset + VAD_WINDOW_SAMPLES <= combined.length) {
          const win = combined.subarray(offset, offset + VAD_WINDOW_SAMPLES);
          vad.acceptWaveform(win);
          totalSamplesFed += VAD_WINDOW_SAMPLES;
          offset += VAD_WINDOW_SAMPLES;
        }
        vadQueue = combined.slice(offset);
        job.processedSec = Math.round((totalSamplesFed / ASR_SAMPLE_RATE) * 10) / 10;
      };

      const ffDone = new Promise((resolve, reject) => {
        ff.stdout.on('data', (chunk) => {
          if (job.abortController.signal.aborted) return;
          ff.stdout.pause();
          chain = chain
            .then(async () => {
              const { samples, remainder } = appendAlignedPcmBytes(pcmRemainder, chunk);
              pcmRemainder = remainder;
              feedSamples(samples);
              await drainVad(false);
            })
            .finally(() => {
              if (!job.abortController.signal.aborted) {
                ff.stdout.resume();
              }
            });
        });

        ff.once('error', (err) => reject(err));
        ff.once('close', (code) => {
          chain
            .then(async () => {
              if (job.abortController.signal.aborted) {
                resolve();
                return;
              }
              if (bodyStreamError && totalSamplesFed === 0) {
                reject(bodyStreamError);
                return;
              }
              if (code !== 0 && totalSamplesFed === 0) {
                reject(new Error(`ffmpeg 音频解码失败 (code ${code}): ${ffStderr.trim()}`));
                return;
              }
              if (vadQueue.length > 0 && vad) {
                const padded = new Float32Array(VAD_WINDOW_SAMPLES);
                padded.set(vadQueue);
                vad.acceptWaveform(padded);
                totalSamplesFed += vadQueue.length;
                job.processedSec = Math.round((totalSamplesFed / ASR_SAMPLE_RATE) * 10) / 10;
              }
              await drainVad(true);
              resolve();
            })
            .catch(reject);
        });
      });

      await ffDone;
      if (job.abortController.signal.aborted) {
        job.state = 'cancelled';
        return;
      }
      if (job.items.length > 0) {
        await writeTranscriptCache(session, job);
      }
      job.state = 'ready';
    } catch (err) {
      if (job.abortController.signal.aborted) {
        job.state = 'cancelled';
      } else {
        job.state = 'error';
        job.error = err?.message || '语音识别失败';
        job.errorCode = err?.code || null;
      }
    } finally {
      if (onAbort) {
        job.abortController.signal.removeEventListener('abort', onAbort);
      }
      if (ff && !ff.killed && ff.exitCode === null) {
        try {
          ff.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      activeJobs.delete(job);
      touchIdleTimer();
    }
  }

  function getTranscriptCachePath(session) {
    if (!transcriptCacheDir) return '';
    const cid = Number(session?.cid) || 0;
    const id = String(session?.bvid || session?.aid || '').replace(/[^0-9A-Za-z_-]/g, '');
    if (!id || !(cid > 0)) return '';
    return path.join(transcriptCacheDir, `${id}_${cid}.json`);
  }

  function readTranscriptCacheSync(session) {
    const filePath = getTranscriptCachePath(session);
    if (!filePath) return null;
    try {
      const parsed = JSON.parse(fsSync.readFileSync(filePath, 'utf8'));
      if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) return null;
      return {
        items: parsed.items,
        durationSec: Number(parsed.durationSec) || Number(session?.duration) || 0,
      };
    } catch {
      return null;
    }
  }

  async function writeTranscriptCache(session, job) {
    const filePath = getTranscriptCachePath(session);
    if (!filePath || !job || !Array.isArray(job.items) || job.items.length === 0) return;
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        bvid: session.bvid || '',
        aid: Number(session.aid) || 0,
        cid: Number(session.cid) || 0,
        durationSec: Number(job.durationSec) || Number(session.duration) || 0,
        createdAt: Date.now(),
        items: job.items,
      });
      await fs.writeFile(tmpPath, payload, 'utf8');
      await fs.rename(tmpPath, filePath);
    } catch {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  function startJob(session, { force = false } = {}) {
    if (!force && session.asrJob && ['downloading', 'loading', 'running', 'ready'].includes(session.asrJob.state)) {
      return session.asrJob;
    }
    if (force && session.asrJob && ['downloading', 'loading', 'running'].includes(session.asrJob.state)) {
      session.asrJob.abortController?.abort();
    }
    if (!force) {
      const cached = readTranscriptCacheSync(session);
      if (cached) {
        const cachedJob = {
          state: 'ready',
          processedSec: cached.durationSec || Number(session.duration) || 0,
          durationSec: cached.durationSec || Number(session.duration) || 0,
          items: cached.items,
          error: null,
          fromCache: true,
          abortController: new AbortController(),
        };
        session.asrJob = cachedJob;
        return cachedJob;
      }
    }
    const job = {
      state: modelLoadState === 'downloading' ? 'downloading' : 'loading',
      processedSec: 0,
      durationSec: Number(session.duration) || 0,
      items: [],
      error: null,
      abortController: new AbortController(),
    };
    session.asrJob = job;
    runJob(job, session);
    return job;
  }

  function cancelJob(session) {
    const job = session?.asrJob;
    if (!job) return null;
    if (['downloading', 'loading', 'running'].includes(job.state)) {
      job.abortController.abort();
      job.state = 'cancelled';
    }
    return job;
  }

  function formatJobStatus(job, afterIndex = 0) {
    if (!job) {
      return {
        state: 'idle',
        downloaded: isAsrModelsDownloaded(cacheDir),
        download: { ...sharedDownload },
        processedSec: 0,
        durationSec: 0,
        totalItems: 0,
        newItems: [],
        error: null,
      };
    }
    const startIdx = Math.max(0, Number.parseInt(String(afterIndex || 0), 10) || 0);
    const liveState =
      (job.state === 'downloading' || job.state === 'loading') &&
      (modelLoadState === 'downloading' || modelLoadState === 'loading')
        ? modelLoadState
        : job.state;
    return {
      state: liveState,
      downloaded: isAsrModelsDownloaded(cacheDir),
      download: { ...sharedDownload },
      processedSec: job.processedSec,
      durationSec: job.durationSec,
      totalItems: job.items.length,
      newItems: job.items.slice(startIdx),
      error: job.error,
      errorCode: job.errorCode || null,
    };
  }

  function getModelInfo() {
    const paths = getAsrModelPaths(cacheDir);
    const installed = isAsrModelsDownloaded(cacheDir);
    let state = installed ? 'installed' : 'not_installed';
    if (installPromise) state = 'downloading';
    else if (installed && loadedRecognizer) state = 'in_use';
    const sizeBytes = installed ? dirSizeSync(paths.vadModelPath) + dirSizeSync(paths.senseVoiceDir) : 0;
    return {
      id: ASR_MODEL_ID,
      category: 'asr',
      name: 'SenseVoice Small (int8) + Silero VAD',
      repo: SENSEVOICE_REPO,
      managed: true,
      external: false,
      installed,
      state,
      sizeBytes: sizeBytes || ASR_MODEL_APPROX_BYTES,
      download: installPromise ? { ...sharedDownload } : null,
      error: installError,
    };
  }

  function installModel() {
    if (isAsrModelsDownloaded(cacheDir)) return Promise.resolve(getModelInfo());
    if (installPromise) return installPromise;
    installAbort = new AbortController();
    installError = null;
    modelLoadState = 'downloading';
    sharedDownload = { active: true, file: '', receivedBytes: 0, totalBytes: 0, percent: 0 };
    installPromise = installModelsFn(cacheDir, {
      fetchFn,
      signal: installAbort.signal,
      onProgress: (info) => {
        sharedDownload = { active: true, ...info };
      },
    })
      .then(() => {
        modelLoadState = 'cached';
        return getModelInfo();
      })
      .catch((err) => {
        const aborted = installAbort?.signal.aborted || err?.name === 'AbortError';
        installError = aborted ? null : err?.message || String(err);
        modelLoadState = 'idle';
        throw err;
      })
      .finally(() => {
        sharedDownload = { active: false, file: '', receivedBytes: 0, totalBytes: 0, percent: 0 };
        installPromise = null;
        installAbort = null;
      });
    return installPromise;
  }

  function cancelInstall() {
    installAbort?.abort();
  }

  async function uninstallModel() {
    if (activeJobs.size > 0) {
      throw new Error('正在识别语音，请先停止识音再卸载');
    }
    if (installPromise) {
      cancelInstall();
      await installPromise.catch(() => {});
    }
    clearIdleTimer();
    loadedRecognizer = null;
    recognizerPromise = null;
    const paths = getAsrModelPaths(cacheDir);
    await fs.rm(paths.vadModelPath, { force: true });
    await fs.rm(`${paths.vadModelPath}.part`, { force: true });
    await fs.rm(paths.senseVoiceDir, { recursive: true, force: true });
    modelLoadState = 'idle';
    installError = null;
  }

  function getModelStatus() {
    return {
      model: 'SenseVoiceSmall (int8) + Silero VAD',
      repo: SENSEVOICE_REPO,
      backend: 'sherpa-onnx-node',
      downloaded: isAsrModelsDownloaded(cacheDir),
      state: modelLoadState,
      download: { ...sharedDownload },
      activeJobs: activeJobs.size,
    };
  }

  async function shutdown() {
    clearIdleTimer();
    for (const job of activeJobs) {
      job.abortController.abort();
    }
    activeJobs.clear();
    loadedRecognizer = null;
    recognizerPromise = null;
  }

  return {
    startJob,
    cancelJob,
    formatJobStatus,
    getModelStatus,
    getModelInfo,
    installModel,
    cancelInstall,
    uninstallModel,
    shutdown,
  };
}

export const defaultAsrService = createAsrService();

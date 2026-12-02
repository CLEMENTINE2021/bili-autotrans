import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  appendAlignedPcmBytes,
  cleanAsrText,
  createAsrService,
  getAsrModelPaths,
  isAsrModelsDownloaded,
  requireAsrModels,
  pickAudioStreamForAsr,
  splitAsrResultIntoCues,
  splitTextByWeight,
} from '../src/bilibili/asr.js';
import {
  buildWebVttContent,
  measureSubtitleWeight,
  pickTimedSegmentAtTime,
  splitCueForTimedDisplay,
  splitTextForDisplaySegments,
} from '../public/subtitleRenderer.js';
import { createTranslator } from '../src/bilibili/translator.js';

test('ASR helpers clean tags, pick lowest-bandwidth audio, align PCM bytes, and track model cache', async () => {
  assert.equal(cleanAsrText('<|zh|><|NEUTRAL|><|Speech|><|woitn|>你好 ， 世界 ！'), '你好 ， 世界 ！');
  assert.equal(cleanAsrText('<|nospeech|><|zh|> 。 ！ '), '');

  const picked = pickAudioStreamForAsr({
    audioStreams: [
      { id: '30280', bandwidth: 192000, candidateUrls: ['https://cdn.example/hi.m4s'] },
      { id: '30216', bandwidth: 64000, candidateUrls: ['https://cdn.example/lo.m4s'] },
      { id: '30232', bandwidth: 32000, candidateUrls: [] },
    ],
    durlStreams: [{ candidateUrls: ['https://cdn.example/durl.mp4'] }],
  });
  assert.equal(picked.id, '30216');

  const durlFallback = pickAudioStreamForAsr({
    audioStreams: [],
    durlStreams: [{ id: 'durl-1', candidateUrls: ['https://cdn.example/durl.mp4'] }],
  });
  assert.equal(durlFallback.id, 'durl-1');
  assert.equal(pickAudioStreamForAsr(null), null);

  const floatBuf = Buffer.alloc(8);
  floatBuf.writeFloatLE(0.25, 0);
  floatBuf.writeFloatLE(-0.5, 4);
  const firstSplit = appendAlignedPcmBytes(Buffer.alloc(0), floatBuf.subarray(0, 6));
  assert.equal(firstSplit.samples.length, 1);
  assert.ok(Math.abs(firstSplit.samples[0] - 0.25) < 1e-6);
  assert.equal(firstSplit.remainder.length, 2);

  const secondSplit = appendAlignedPcmBytes(firstSplit.remainder, floatBuf.subarray(6));
  assert.equal(secondSplit.samples.length, 1);
  assert.ok(Math.abs(secondSplit.samples[0] + 0.5) < 1e-6);
  assert.equal(secondSplit.remainder.length, 0);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-asr-cache-'));
  try {
    assert.equal(isAsrModelsDownloaded(tmpDir), false);
    const paths = getAsrModelPaths(tmpDir);
    await fs.mkdir(paths.senseVoiceDir, { recursive: true });
    await fs.writeFile(paths.vadModelPath, 'vad');
    await fs.writeFile(paths.senseVoiceModelPath, 'model');
    await fs.writeFile(paths.tokensPath, 'tokens');
    assert.equal(isAsrModelsDownloaded(tmpDir), true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ASR preserves complete sentences across commas and post-translation display splitter cuts cleanly into timed chunks', () => {
  const twoSentences = '钟馗开局勾了三钩，一钩都没有中啊。而且连个小兵都没有勾到，二技能没打中就算了，一技能也全空了！';
  const chars = [...twoSentences];
  const cues = splitAsrResultIntoCues(
    {
      text: twoSentences,
      tokens: chars,
      timestamps: chars.map((_, idx) => Number((0.2 + idx * 0.2).toFixed(2))),
    },
    1.0,
    12.0
  );
  assert.equal(cues.length, 2, `Should preserve 2 complete sentences, got ${cues.length}`);
  assert.equal(cues[0].content, '钟馗开局勾了三钩，一钩都没有中啊。');
  assert.equal(cues[1].content, '而且连个小兵都没有勾到，二技能没打中就算了，一技能也全空了！');
  assert.ok(cues[1].from > cues[0].to);

  const marathon =
    '由于对面射手玩的这英雄蒙亚实在是太拉了啊，我带着钟馗四分钟就拆掉了一塔，反觉对面打野都已经八级了而且队友还不来帮忙守一下野区。';
  const marathonChars = [...marathon];
  const marathonCues = splitAsrResultIntoCues(
    {
      text: marathon,
      tokens: marathonChars,
      timestamps: marathonChars.map((_, idx) => Number((0.1 + idx * 0.15).toFixed(2))),
    },
    0,
    12
  );
  assert.ok(marathonCues.length >= 2, 'Overlong unpunctuated marathon should fallback split cleanly at comma');
  assert.ok(!marathonCues[0].content.endsWith('，'));

  const longEnTranslation =
    'His second skill missed cleanly, and all of his first skills went completely blank, so he might as well pick a skill with auto-lock-on.';
  const slices = splitCueForTimedDisplay(longEnTranslation, 10, 22);
  assert.ok(slices.length >= 3, `Expected >= 3 timed English display segments, got ${slices.length}`);
  for (let i = 0; i < slices.length; i++) {
    assert.ok(measureSubtitleWeight(slices[i].text) <= 29, `Display slice too wide: ${slices[i].text}`);
    assert.ok(slices[i].to > slices[i].from);
    if (i > 0) {
      assert.equal(slices[i].from, slices[i - 1].to);
    }
  }
  assert.match(slices.map((s) => s.text).join(' '), /\bauto-lock-on\.$/);
  assert.equal(pickTimedSegmentAtTime(slices, 10.1).idx, 0);
  assert.equal(pickTimedSegmentAtTime(slices, 21.8).idx, slices.length - 1);

  assert.equal(splitTextForDisplaySegments('Not a single one hit.').length, 1);
  assert.equal(splitTextByWeight('短句测试').length, 1);

  const longVtt = buildWebVttContent(
    [{ from: 0, to: 10, content: '二技能没打中就算了，一技能也全空了，还不如玩一个带自动锁敌的。' }],
    {
      getTranslation: () =>
        'If the second skill misses, fine, but his first skill missed completely too, so might as well pick auto-lock.',
      bilingual: true,
    }
  );
  const vttBlocks = longVtt.trim().split('\n\n');
  assert.ok(vttBlocks.length >= 3, 'Exported VTT splits long translated sentence into timed short blocks');
});

test('createAsrService runs Silero VAD + SenseVoice pipeline with incremental items and cancel/shutdown', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-asr-svc-'));
  try {
    const paths = getAsrModelPaths(tmpDir);
    await fs.mkdir(paths.senseVoiceDir, { recursive: true });
    await fs.writeFile(paths.vadModelPath, 'vad');
    await fs.writeFile(paths.senseVoiceModelPath, 'model');
    await fs.writeFile(paths.tokensPath, 'tokens');

    const recognizerCalls = [];
    const vadConfigs = [];
    let decodedCount = 0;

    const fakeSherpa = {
      OfflineRecognizer: {
        async createAsync(cfg) {
          recognizerCalls.push(cfg);
          return {
            createStream() {
              return {
                acceptWaveform() {},
              };
            },
            async decodeAsync() {
              decodedCount += 1;
              return {
                text: decodedCount === 1 ? '<|zh|><|Speech|><|woitn|>欢迎来到实验室。' : '<|en|>Second line.',
              };
            },
          };
        },
      },
      Vad: class FakeVad {
        constructor(cfg) {
          vadConfigs.push(cfg);
          this.segments = [];
          this.windowsFed = 0;
        }
        acceptWaveform(samples) {
          assert.equal(samples.length, 512);
          this.windowsFed += 1;
        }
        flush() {
          if (this.windowsFed > 0) {
            this.segments.push({ start: 16000, samples: new Float32Array(1600) });
            this.segments.push({ start: 40000, samples: new Float32Array(8000) });
          }
        }
        isEmpty() {
          return this.segments.length === 0;
        }
        front() {
          return this.segments[0];
        }
        pop() {
          this.segments.shift();
        }
      },
    };

    let fetchCount = 0;
    const service = createAsrService({
      cacheDir: tmpDir,
      idleTimeoutMs: 0,
      ensureModelsFn: async () => paths,
      loadSherpaModule: async () => fakeSherpa,
      fetchFn: async (_url, { signal } = {}) => {
        fetchCount += 1;
        if (fetchCount === 2) {
          await new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4' },
        });
      },
      spawnFn: () => {
        const proc = new EventEmitter();
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.killed = false;
        proc.exitCode = null;
        proc.kill = () => {
          proc.killed = true;
          proc.exitCode = 0;
        };
        proc.stdin.on('finish', () => {
          proc.stdout.push(Buffer.alloc(3072));
          proc.stdout.push(null);
          setTimeout(() => {
            proc.exitCode = 0;
            proc.emit('close', 0);
          }, 15);
        });
        return proc;
      },
    });

    const session = {
      bvid: 'BV17x411w7KC',
      duration: 120,
      audioStreams: [{ id: '30216', bandwidth: 64000, candidateUrls: ['https://cdn.example/audio.m4s'] }],
    };

    const job = service.startJob(session);
    assert.equal(service.startJob(session), job);

    for (let i = 0; i < 60 && ['downloading', 'loading', 'running'].includes(job.state); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(job.state, 'ready');
    assert.equal(vadConfigs[0].sileroVad.maxSpeechDuration, 12);
    assert.equal(recognizerCalls[0].modelConfig.senseVoice.language, 'auto');
    assert.equal(job.items.length, 2);
    assert.deepEqual(job.items[0], { index: 0, from: 1, to: 1.3, content: '欢迎来到实验室。' });
    assert.deepEqual(job.items[1], { index: 1, from: 2.5, to: 3, content: 'Second line.' });
    assert.equal(service.formatJobStatus(job, 1).newItems.length, 1);
    assert.equal(service.formatJobStatus(job, 2).newItems.length, 0);
    assert.equal(service.getModelStatus().state, 'ready');

    const sessionCancel = {
      bvid: 'BV17x411w7KC',
      duration: 120,
      audioStreams: [{ id: '30216', bandwidth: 64000, candidateUrls: ['https://cdn.example/audio2.m4s'] }],
    };
    const job2 = service.startJob(sessionCancel);
    await new Promise((r) => setTimeout(r, 15));
    service.cancelJob(sessionCancel);
    assert.equal(job2.state, 'cancelled');

    await service.shutdown();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('persistent SQLite translation cache and ASR transcript cache survive restarts and allow force re-run', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-persist-'));
  try {
    const cacheDb = path.join(tmpDir, 'translation-cache.sqlite');
    let trCalls1 = 0;
    const t1 = createTranslator({
      cachePersistPath: cacheDb,
      maxCacheSize: 50,
      maxPersistentCacheSize: 5,
      loadPipeline: async () => async (batch) => {
        trCalls1 += 1;
        return batch.map((s) => ({ translation_text: `EN(${s.trim()})` }));
      },
    });

    const first = await t1.translateTexts(['测试缓存一', '测试缓存二'], { mode: 'subtitle', targetLang: 'en' });
    assert.deepEqual(first.translations, ['EN(测试缓存一)', 'EN(测试缓存二)']);
    assert.equal(first.translatedCount, 2);
    assert.equal(trCalls1, 1);
    await t1.shutdown();

    // Fresh translator instance after restart serves persisted rows without invoking the model
    let trCalls2 = 0;
    const t2 = createTranslator({
      cachePersistPath: cacheDb,
      loadPipeline: async () => async (batch) => {
        trCalls2 += 1;
        return batch.map((s) => ({ translation_text: `NEW(${s.trim()})` }));
      },
    });
    const second = await t2.translateTexts(['测试缓存一'], { mode: 'subtitle', targetLang: 'en' });
    assert.deepEqual(second.translations, ['EN(测试缓存一)']);
    assert.equal(second.cachedCount, 1);
    assert.equal(second.translatedCount, 0);
    assert.equal(trCalls2, 0);
    assert.equal(t2.getStatus().persistentCache, true);
    assert.equal(t2.getStatus().cacheSize, 2);
    await t2.shutdown();

    // ASR disk transcript cache persistence + force bypass test
    const transcriptDir = path.join(tmpDir, 'asr-transcripts');
    const asrModelDir = path.join(tmpDir, 'asr-models');
    const modelPaths = getAsrModelPaths(asrModelDir);
    await fs.mkdir(modelPaths.senseVoiceDir, { recursive: true });
    await fs.writeFile(modelPaths.vadModelPath, 'vad');
    await fs.writeFile(modelPaths.senseVoiceModelPath, 'model');
    await fs.writeFile(modelPaths.tokensPath, 'tokens');

    let decodeRuns = 0;
    const makeAsrDeps = () => ({
      cacheDir: asrModelDir,
      transcriptCacheDir: transcriptDir,
      fetchFn: async () => new Response(Buffer.from('audio'), { status: 200 }),
      loadSherpaModule: async () => ({
        OfflineRecognizer: {
          async createAsync() {
            return {
              createStream: () => ({ acceptWaveform() {} }),
              async decodeAsync() {
                decodeRuns += 1;
                return { text: decodeRuns === 1 ? '第一遍识音。' : '强制重新识音。' };
              },
            };
          },
        },
        Vad: class {
          constructor() { this.items = []; }
          acceptWaveform() {}
          flush() { this.items.push({ start: 0, samples: new Float32Array(16000) }); }
          isEmpty() { return this.items.length === 0; }
          front() { return this.items[0]; }
          pop() { this.items.shift(); }
        },
      }),
      spawnFn: () => {
        const cp = new EventEmitter();
        cp.stdin = new PassThrough();
        cp.stdin.on('error', () => {});
        cp.stdout = new PassThrough();
        cp.stderr = new PassThrough();
        cp.killed = false;
        cp.exitCode = null;
        cp.kill = () => { cp.killed = true; cp.exitCode = 0; };
        cp.stdin.on('finish', () => {
          cp.stdout.push(Buffer.alloc(3072));
          cp.stdout.push(null);
          setTimeout(() => {
            cp.exitCode = 0;
            cp.emit('close', 0);
          }, 10);
        });
        return cp;
      },
    });

    const asr1 = createAsrService(makeAsrDeps());
    const sessionA = {
      bvid: 'BV1persist01',
      aid: 12345,
      cid: 67890,
      duration: 10,
      audioStreams: [{ id: 30216, bandwidth: 64000, candidateUrls: ['https://cdn.example/a.m4s'] }],
    };
    const job1 = asr1.startJob(sessionA);
    for (let i = 0; i < 40 && job1.state !== 'ready'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(job1.state, 'ready');
    assert.equal(job1.items[0].content, '第一遍识音。');
    assert.equal(decodeRuns, 1);
    await asr1.shutdown();

    // New ASR instance after restart serves cached transcript instantly even if network/models fail
    const asr2 = createAsrService({
      cacheDir: asrModelDir,
      transcriptCacheDir: transcriptDir,
      fetchFn: async () => { throw new Error('Should not fetch audio when transcript is cached'); },
      loadSherpaModule: async () => { throw new Error('Should not load sherpa when transcript is cached'); },
    });
    const sessionB = {
      bvid: 'BV1persist01',
      aid: 12345,
      cid: 67890,
      duration: 10,
      audioStreams: [{ id: 30216, bandwidth: 64000, candidateUrls: ['https://cdn.example/a.m4s'] }],
    };
    const job2 = asr2.startJob(sessionB);
    assert.equal(job2.state, 'ready');
    assert.equal(job2.items[0].content, '第一遍识音。');
    await asr2.shutdown();

    // Force restart bypasses cached file and overwrites it with fresh ASR output
    const asr3 = createAsrService(makeAsrDeps());
    const sessionC = { ...sessionB };
    const job3 = asr3.startJob(sessionC, { force: true });
    for (let i = 0; i < 40 && job3.state !== 'ready'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(job3.state, 'ready');
    assert.equal(job3.items[0].content, '强制重新识音。');
    assert.equal(decodeRuns, 2);
    await asr3.shutdown();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ASR service reports a missing model on jobs and installs / uninstalls model files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-asr-model-'));
  try {
    await assert.rejects(requireAsrModels(tmpDir), (err) => err.code === 'MODEL_NOT_INSTALLED' && err.category === 'asr');

    const service = createAsrService({
      cacheDir: tmpDir,
      idleTimeoutMs: 0,
      installModelsFn: async (cacheDir, { onProgress }) => {
        const paths = getAsrModelPaths(cacheDir);
        await fs.mkdir(paths.senseVoiceDir, { recursive: true });
        onProgress({ receivedBytes: 1, totalBytes: 2, percent: 50, file: 'model.int8.onnx' });
        await fs.writeFile(paths.vadModelPath, 'vad');
        await fs.writeFile(paths.senseVoiceModelPath, 'model');
        await fs.writeFile(paths.tokensPath, 'tokens');
        return paths;
      },
    });

    const job = service.startJob({ duration: 10, bvid: 'BV1xx411c7mD', cid: 1 });
    for (let i = 0; i < 50 && job.state !== 'error'; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const status = service.formatJobStatus(job, 0);
    assert.equal(status.state, 'error');
    assert.equal(status.errorCode, 'MODEL_NOT_INSTALLED');
    assert.equal(service.getModelInfo().state, 'not_installed');

    await service.installModel();
    assert.equal(isAsrModelsDownloaded(tmpDir), true);
    assert.equal(service.getModelInfo().state, 'installed');
    assert.ok(service.getModelInfo().sizeBytes > 0);

    await service.uninstallModel();
    assert.equal(isAsrModelsDownloaded(tmpDir), false);
    assert.equal(service.getModelInfo().state, 'not_installed');
    assert.deepEqual(await fs.readdir(tmpDir), []);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

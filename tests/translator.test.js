import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createAppServer } from '../src/server.js';
import {
  DENSITY_PROFILES,
  findNonOverlappingScrollLane,
  hasHorizontalOverlap,
  needsTranslationForTarget,
} from '../public/danmakuRenderer.js';
import { createAuthManager } from '../src/bilibili/auth.js';
import {
  buildIndexTranslateMessages,
  cleanTranslation,
  isRunawayTranslation,
  createManagedLlamaRunner,
  createNodeLlamaRunner,
  createOpenAiRunner,
  createTranslator,
  downloadFileWithProgress,
  ensureGgufModel,
  isGgufModelDownloaded,
  needsTranslation,
  requireGgufModel,
  normalizeTranslationKey,
  resolveTargetLanguage,
  splitPreservedSegments,
  TARGET_LANGUAGES,
} from '../src/bilibili/translator.js';

test('cover mode asks for short headline-style text', () => {
  const [msg] = buildIndexTranslateMessages('一口气看懂复联5', { mode: 'cover', targetLang: 'en' });
  assert.match(msg.content, /封面/);
  assert.match(msg.content, /简短/);
  assert.match(msg.content, /英语/);
});

test('isRunawayTranslation flags an answer written instead of a translation', () => {
  const question = '为什么美国好像不反腐';
  assert.equal(isRunawayTranslation(question, "Why does it seem like the US doesn't have anti-corruption efforts?"), false);
  assert.equal(
    isRunawayTranslation(
      question,
      "The question of why the United States doesn't seem to have anti-corruption measures is complex and multifaceted. Here are some key points to consider:"
    ),
    true,
    'far longer than ten characters can need'
  );
  assert.equal(isRunawayTranslation('怎么做', 'How to:\n1. Mix\n2. Bake'), true, 'list formatting the source lacked');
  assert.equal(isRunawayTranslation('第1名', '1. place'), false);
  assert.equal(isRunawayTranslation('Hello', '你好'), false);
  assert.equal(isRunawayTranslation('', ''), false);
});

test('translator deduplicates, protects emojis/URLs, caches, and serves /api/translate', async () => {
  assert.equal(cleanTranslation('♪ Hello world!!!! ♪', '你好世界'), 'Hello world!');
  assert.equal(cleanTranslation('"Quoted translation"', '无引号原句'), 'Quoted translation');
  const promptMsgs = buildIndexTranslateMessages('一代神U骁龙870前来应战', {
    mode: 'danmaku',
    targetLang: 'ja',
  });
  assert.equal(promptMsgs.length, 1);
  assert.match(promptMsgs[0].content, /翻译成日语/);
  assert.match(promptMsgs[0].content, /简短精炼的日语弹幕口语风格/);

  const segs = splitPreservedSegments('好耶[doge]看 https://example.com');
  assert.deepEqual(segs, [
    { text: '好耶', preserve: false },
    { text: '[doge]', preserve: true },
    { text: '看 ', preserve: false },
    { text: 'https://example.com', preserve: true },
  ]);

  let inferenceCalls = 0;
  const mockTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch) => {
        inferenceCalls++;
        return batch.map((txt) => ({ translation_text: `EN(${txt.trim()})` }));
      };
      fn.backend = 'node-llama-cpp';
      fn.modelLabel = 'Index-Translate-2B.Q4_K_M.gguf';
      return fn;
    },
  });

  const res1 = await mockTranslator.translateTexts(['你好', '2333', '你好', '好[微笑]'], {
    mode: 'danmaku',
  });
  assert.deepEqual(res1.translations, ['EN(你好)', '2333', 'EN(你好)', 'EN(好) [微笑]']);
  assert.equal(inferenceCalls, 1);

  const res2 = await mockTranslator.translateTexts(['你好'], { mode: 'danmaku' });
  assert.deepEqual(res2.translations, ['EN(你好)']);
  assert.equal(res2.cachedCount, 1);
  assert.equal(inferenceCalls, 1);

  let singleCalls = 0;
  const sequentialTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch) => {
        singleCalls++;
        assert.equal(batch.length, 1);
        return [{ translation_text: `SEQ(${batch[0]})` }];
      };
      fn.preferredBatchSize = 1;
      return fn;
    },
  });
  const seqRes = await sequentialTranslator.translateTexts(['甲', '乙', '甲'], {
    mode: 'danmaku',
  });
  assert.deepEqual(seqRes.translations, ['SEQ(甲)', 'SEQ(乙)', 'SEQ(甲)']);
  assert.equal(singleCalls, 2);

  assert.equal(normalizeTranslationKey('哈哈哈哈哈'), '哈哈哈');
  const laughRes = await sequentialTranslator.translateTexts(['哈哈哈哈', '哈哈哈哈哈哈哈'], {
    mode: 'danmaku',
  });
  assert.deepEqual(laughRes.translations, ['SEQ(哈哈哈)', 'SEQ(哈哈哈)']);
  assert.equal(laughRes.translatedCount, 1);
  assert.equal(singleCalls, 3);
  const laughCached = await sequentialTranslator.translateTexts(['哈哈哈哈哈哈'], {
    mode: 'danmaku',
  });
  assert.deepEqual(laughCached.translations, ['SEQ(哈哈哈)']);
  assert.equal(laughCached.cachedCount, 1);
  assert.equal(singleCalls, 3);

  const server = createAppServer({ host: '127.0.0.1', port: 0, translator: mockTranslator });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const apiRes = await fetch(`http://127.0.0.1:${port}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: ['测试评论', 'OK'], mode: 'comment' }),
    });
    assert.equal(apiRes.status, 200);
    const json = await apiRes.json();
    assert.equal(json.ok, true);
    assert.deepEqual(json.translations, ['EN(测试评论)', 'OK']);
    assert.equal(json.translator.backend, 'node-llama-cpp');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('OpenAI-compat and managed llama-server runners auto-fallback from GPU failure to CPU', async () => {
  const seenRequests = [];
  const openAiRunner = createOpenAiRunner({
    baseUrl: 'http://127.0.0.1:18080/v1',
    apiModel: 'Index-Translate-2B',
    fetchFn: async (url, init) => {
      seenRequests.push({ url, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Epic moment ahead' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });
  const aiOut = await openAiRunner(['前方高能'], { max_new_tokens: 48, targetLang: 'ja' });
  assert.equal(aiOut[0].translation_text, 'Epic moment ahead');
  assert.equal(seenRequests[0].url, 'http://127.0.0.1:18080/v1/chat/completions');
  assert.match(seenRequests[0].body.messages[0].content, /翻译为日语/);

  const spawnCalls = [];
  const killed = [];
  const managed = await createManagedLlamaRunner({
    binPath: '/tmp/fake-llama-server',
    ggufModelPath: '/tmp/index-translate.gguf',
    allocatePortFn: async () => 19191 + spawnCalls.length,
    spawnFn: (bin, args) => {
      spawnCalls.push({ bin, args });
      return {
        killed: false,
        once() {},
        kill(sig) {
          this.killed = true;
          killed.push({ idx: spawnCalls.length - 1, sig });
        },
      };
    },
    waitForHealthFn: async () => {},
    fetchFn: async (url) => {
      // Simulate GPU launch (port 19191) failing smoke test with invalid empty text,
      // forcing clean fallback to CPU launch (port 19192, -ngl 0).
      if (url.includes(':19191/')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '   ' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Hello!' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  assert.equal(spawnCalls.length, 2);
  assert.ok(spawnCalls[0].args.includes('99'));
  assert.ok(spawnCalls[1].args.includes('0'));
  assert.equal(managed.backend, 'llama-server');
  assert.equal(managed.device, 'cpu');
  assert.match(managed.fallbackReason, /fell back to CPU/);
  assert.equal(killed.length, 1);

  const wrappedTranslator = createTranslator({ loadPipeline: async () => managed });
  const trOut = await wrappedTranslator.translateTexts(['你好']);
  assert.deepEqual(trOut.translations, ['Hello!']);
  assert.equal(wrappedTranslator.getStatus().backend, 'llama-server');
  assert.equal(wrappedTranslator.getStatus().device, 'cpu');
  await wrappedTranslator.shutdown();
  assert.equal(killed.length, 2);
  assert.equal(wrappedTranslator.getStatus().state, 'idle');
});

test('createNodeLlamaRunner prefers GPU and auto-falls back to CPU when GPU fails', async () => {
  const attempts = [];
  let disposedCount = 0;

  const mockModule = async () => ({
    async getLlama({ gpu }) {
      const attemptIdx = attempts.length;
      attempts.push(gpu);
      return {
        gpu: gpu === false ? false : 'vulkan',
        async getGpuDeviceNames() {
          return gpu === false ? [] : ['Mock GPU 9000'];
        },
        async loadModel() {
          return {
            async createContext() {
              return {
                getSequence() {
                  return {};
                },
                async dispose() {
                  disposedCount++;
                },
              };
            },
            async dispose() {},
          };
        },
        async dispose() {},
      };
    },
    LlamaChatSession: class {
      async setChatHistory() {}
      async prompt(text) {
        if (attempts.length === 1) {
          throw new Error('Mock Vulkan OOM');
        }
        return text.includes('你好') ? 'Hello' : 'Translated by CPU fallback';
      }
    },
  });

  const runner = await createNodeLlamaRunner({
    modelPath: '/tmp/Index-Translate-2B.Q4_K_M.gguf',
    requestedGpu: 'auto',
    loadLlamaModule: mockModule,
  });

  assert.deepEqual(attempts, ['auto', false]);
  assert.equal(runner.backend, 'node-llama-cpp');
  assert.equal(runner.device, 'cpu');
  assert.equal(runner.modelLabel, 'Index-Translate-2B.Q4_K_M.gguf');
  assert.match(runner.fallbackReason, /fell back to CPU/);
  assert.equal(disposedCount, 1);

  const gpuOnlyMock = async () => ({
    async getLlama() {
      return {
        gpu: 'vulkan',
        async getGpuDeviceNames() {
          return ['RTX Demo GPU'];
        },
        async loadModel() {
          return {
            async createContext() {
              return { getSequence: () => ({}), async dispose() {} };
            },
            async dispose() {},
          };
        },
        async dispose() {},
      };
    },
    LlamaChatSession: class {
      async setChatHistory() {}
      async prompt() {
        return 'Epic moment ahead';
      }
    },
  });

  const gpuRunner = await createNodeLlamaRunner({
    modelPath: '/tmp/Index-Translate-2B.Q4_K_M.gguf',
    requestedGpu: 'auto',
    loadLlamaModule: gpuOnlyMock,
  });
  assert.equal(gpuRunner.device, 'vulkan');
  assert.deepEqual(gpuRunner.gpuDevices, ['RTX Demo GPU']);
  assert.equal(gpuRunner.fallbackReason, null);
});

test('danmaku mode uses concise translation rules, separate mode cache, and non-overlapping lane selection', async () => {
  const danmakuMsgs = buildIndexTranslateMessages('必须三连支持，前方高能', {
    mode: 'danmaku',
    targetLang: 'en',
  });
  assert.match(danmakuMsgs[0].content, /翻译成英语/);
  assert.match(danmakuMsgs[0].content, /简短精炼的英语弹幕口语风格/);

  assert.equal(
    cleanTranslation('It seems that this video lags.', '这视频有点卡', { mode: 'danmaku' }),
    'this video lags'
  );
  assert.equal(
    cleanTranslation('It seems that this video lags.', '这视频有点卡', { mode: 'comment' }),
    'It seems that this video lags.'
  );

  // Separate cache per mode so concise danmaku never overwrites full comment translations
  let calls = 0;
  const modeAware = createTranslator({
    loadPipeline: async () => async (batch, opts) => {
      calls++;
      return batch.map((t) => ({ translation_text: `${opts.mode}:${t}` }));
    },
  });
  const d1 = await modeAware.translateTexts(['测试句子'], { mode: 'danmaku' });
  const c1 = await modeAware.translateTexts(['测试句子'], { mode: 'comment' });
  const d2 = await modeAware.translateTexts(['测试句子'], { mode: 'danmaku' });
  assert.deepEqual(d1.translations, ['danmaku:测试句子']);
  assert.deepEqual(c1.translations, ['comment:测试句子']);
  assert.deepEqual(d2.translations, ['danmaku:测试句子']);
  assert.equal(d2.cachedCount, 1);
  assert.equal(calls, 2);

  // Geometric lane selection uses reservedWidth and refuses to overlap when all lanes are occupied
  assert.ok(DENSITY_PROFILES.sparse.minGapPx > DENSITY_PROFILES.balanced.minGapPx);
  const lanes = [
    { x: 640, width: 80, reservedWidth: 220, removed: false }, // 640 + 220 + 26 = 886 > 800 -> blocked!
    { x: 500, width: 120, reservedWidth: 210, removed: false }, // 500 + 210 + 26 = 736 <= 800 -> free!
  ];
  assert.equal(findNonOverlappingScrollLane(lanes, 2, 800, 26), 1);

  lanes[1] = { x: 600, width: 120, reservedWidth: 210, removed: false };
  assert.equal(findNonOverlappingScrollLane(lanes, 2, 800, 26), -1);

  assert.equal(hasHorizontalOverlap(100, 120, 235, 80, 12), false);
  assert.equal(hasHorizontalOverlap(100, 120, 225, 80, 12), true);

  // Partial Chinese leak repair removes stray CJK characters via retry / isolated span translation
  const leakRepairTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch) => {
        const text = batch[0];
        if (text === '理性的疯子（') return [{ translation_text: 'rational-minded疯子.' }];
        if (text === '理性的疯子') return [{ translation_text: 'rational-minded疯子.' }];
        if (text === '疯子') return [{ translation_text: 'madman' }];
        return [{ translation_text: 'clean output' }];
      };
      fn.preferredBatchSize = 1;
      fn.supportsLeakRepair = true;
      return fn;
    },
  });
  const repaired = await leakRepairTranslator.translateTexts(['理性的疯子（'], { mode: 'danmaku' });
  assert.deepEqual(repaired.translations, ['rational-minded madman']);

  assert.equal(
    cleanTranslation('<think>\n</think>\n\nEpic ahead.', '前方高能', { mode: 'danmaku' }),
    'Epic ahead'
  );
  const idxDanmaku = buildIndexTranslateMessages('感谢UP主', { mode: 'danmaku' });
  assert.match(idxDanmaku[0].content, /感谢up主/);
  assert.match(idxDanmaku[0].content, /简短精炼的英语弹幕口语风格/);
  assert.equal(idxDanmaku[0].content.includes('禁止保留'), false);
  const idxComment = buildIndexTranslateMessages('测试评论', { mode: 'comment', targetLang: 'ko' });
  assert.match(idxComment[0].content, /请将以下文本翻译为韩语/);

  // Auto-download defaults exclusively to Bilibili IndexTeam/Index-Translate-2B-GGUF
  const tmpModelsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-gguf-test-'));
  try {
    const requestedUrls = [];
    const mockStreamFetch = async (url) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([0x47, 0x47, 0x55, 0x46]));
            controller.close();
          },
        }),
      };
    };
    const downloadedPath = await ensureGgufModel(tmpModelsDir, '', { fetchFn: mockStreamFetch });
    assert.equal(path.basename(downloadedPath), 'Index-Translate-2B.Q4_K_M.gguf');
    assert.deepEqual(requestedUrls, [
      'https://huggingface.co/IndexTeam/Index-Translate-2B-GGUF/resolve/main/Index-Translate-2B.Q4_K_M.gguf',
    ]);
    // Second call uses local cache without fetching
    await ensureGgufModel(tmpModelsDir, '', { fetchFn: mockStreamFetch });
    assert.equal(requestedUrls.length, 1);
  } finally {
    await fs.rm(tmpModelsDir, { recursive: true, force: true });
  }
});

test('Index-Translate-2B multilingual routing supports independent danmaku/comment languages and CJK targets', async () => {
  assert.ok(TARGET_LANGUAGES.length >= 20);
  assert.equal(resolveTargetLanguage('ja').allowCjkOutput, true);
  assert.equal(resolveTargetLanguage('zh').promptName, '中文');
  assert.equal(resolveTargetLanguage('unknown').code, 'en');

  // Input filter adapts per target language (translating English/Japanese -> Simplified Chinese cleanly)
  assert.equal(needsTranslation('2333', 'en'), false);
  assert.equal(needsTranslation('前方高能', 'en'), true);
  assert.equal(needsTranslation('pure chinese', 'zh'), true);
  assert.equal(needsTranslation('纯中文不需要再译成中文', 'zh'), false);
  assert.equal(needsTranslation('すごい動画ですね', 'zh'), true);
  assert.equal(needsTranslationForTarget('Great video!', 'zh'), true);
  assert.equal(needsTranslationForTarget('测试视频', 'ja'), true);

  let repairCalls = 0;
  const multiLangTranslator = createTranslator({
    loadPipeline: async () => {
      const fn = async (batch, opts) => {
        if (opts.temperature === 0.35) repairCalls++;
        return batch.map((t) => {
          if (opts.targetLang === 'ja') return { translation_text: `JA(日本語:${t})` };
          if (opts.targetLang === 'ko') return { translation_text: 'KO:앞부분 주의' };
          if (opts.targetLang === 'zh') return { translation_text: 'ZH:很棒的视频' };
          return { translation_text: `${opts.targetLang}:ok` };
        });
      };
      fn.preferredBatchSize = 1;
      fn.supportsLeakRepair = true;
      fn.backend = 'node-llama-cpp';
      fn.device = 'vulkan';
      fn.modelLabel = 'Index-Translate-2B.Q4_K_M.gguf';
      return fn;
    },
  });

  const jaDm = await multiLangTranslator.translateTexts(['前方高能'], { mode: 'danmaku', targetLang: 'ja' });
  const koCm = await multiLangTranslator.translateTexts(['前方高能'], { mode: 'comment', targetLang: 'ko' });
  const zhCm = await multiLangTranslator.translateTexts(['Great video!'], {
    mode: 'comment',
    targetLang: 'zh',
  });
  const jaCached = await multiLangTranslator.translateTexts(['前方高能'], {
    mode: 'danmaku',
    targetLang: 'ja',
  });
  assert.deepEqual(jaDm.translations, ['JA(日本語:前方高能)']);
  assert.deepEqual(koCm.translations, ['KO:앞부분 주의']);
  assert.deepEqual(zhCm.translations, ['ZH:很棒的视频']);
  assert.equal(jaCached.cachedCount, 1);
  // Japanese Kanji and Chinese outputs must NOT trigger Chinese leak repair
  assert.equal(repairCalls, 0);

  const server = createAppServer({ host: '127.0.0.1', port: 0, translator: multiLangTranslator });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const langsRes = await fetch(`http://127.0.0.1:${port}/api/translate/languages`);
    assert.equal(langsRes.status, 200);
    const langsJson = await langsRes.json();
    assert.equal(langsJson.ok, true);
    assert.equal(langsJson.defaultTargetLang, 'en');
    assert.ok(langsJson.languages.some((l) => l.code === 'ja'));

    const trRes = await fetch(`http://127.0.0.1:${port}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: ['感谢UP主'], mode: 'comment', targetLang: 'fr' }),
    });
    const trJson = await trRes.json();
    assert.equal(trJson.targetLang, 'fr');
    assert.deepEqual(trJson.translations, ['fr:ok']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await multiLangTranslator.shutdown();
  }
});

test('downloadFileWithProgress rejects truncated downloads and ensureGgufModel replaces 0-byte placeholders', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'biliweb-dl-hardening-'));
  try {
    const dest = path.join(tmpDir, 'partial.bin');
    await assert.rejects(
      () =>
        downloadFileWithProgress({
          url: 'https://example.com/model.gguf',
          destPath: dest,
          fetchFn: async () =>
            new Response('short', {
              status: 200,
              headers: { 'Content-Length': '1000' },
            }),
        }),
      /Incomplete download/
    );
    await assert.rejects(() => fs.stat(dest), { code: 'ENOENT' });
    await assert.rejects(() => fs.stat(`${dest}.part`), { code: 'ENOENT' });

    // A 0-byte GGUF file must NOT count as downloaded and must trigger a clean fetch
    const ggufPath = path.join(tmpDir, 'Index-Translate-2B.Q4_K_M.gguf');
    await fs.writeFile(ggufPath, '');
    assert.equal(isGgufModelDownloaded(tmpDir), false);

    let fetches = 0;
    const resolved = await ensureGgufModel(tmpDir, '', {
      fetchFn: async () => {
        fetches += 1;
        return new Response('valid-gguf-bytes', {
          status: 200,
          headers: { 'Content-Length': String('valid-gguf-bytes'.length) },
        });
      },
    });
    assert.equal(fetches, 1);
    assert.equal(resolved, ggufPath);
    assert.equal(isGgufModelDownloaded(tmpDir), true);
    assert.equal(await fs.readFile(ggufPath, 'utf8'), 'valid-gguf-bytes');

    // Auth manager atomic persist saves valid JSON cleanly across reloads
    const authPath = path.join(tmpDir, 'nested/bilibili-auth.json');
    const auth1 = createAuthManager({ persistPath: authPath });
    await auth1.setManualCookie('SESSDATA=atomic_sess; DedeUserID=9', { verify: false });
    const auth2 = createAuthManager({ persistPath: authPath });
    await auth2.load();
    assert.equal(auth2.getActiveCookie(), 'SESSDATA=atomic_sess; DedeUserID=9');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('translator never downloads implicitly and installs / uninstalls its model on request', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-translate-model-'));
  const savedBaseUrl = process.env.TRANSLATOR_BASE_URL;
  const savedModelPath = process.env.LLAMA_MODEL_PATH;
  delete process.env.TRANSLATOR_BASE_URL;
  delete process.env.LLAMA_MODEL_PATH;
  try {
    await assert.rejects(requireGgufModel(tmpDir), (err) => err.code === 'MODEL_NOT_INSTALLED' && err.category === 'translate');

    let releaseDownload;
    const disposed = [];
    const translator = createTranslator({
      cacheDir: tmpDir,
      loadPipeline: async (cacheDir) => {
        await requireGgufModel(cacheDir);
        const runner = async (batch) => batch.map(() => ({ translation_text: 'hello world' }));
        runner.dispose = async () => { disposed.push(true); };
        return runner;
      },
      installGgufFn: async (cacheDir, _explicit, { onProgress, signal }) => {
        onProgress({ receivedBytes: 50, totalBytes: 100, percent: 50, file: 'model.gguf' });
        await new Promise((resolve, reject) => {
          releaseDownload = resolve;
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
        const target = path.join(cacheDir, 'Index-Translate-2B.Q4_K_M.gguf');
        await fs.writeFile(target, 'gguf-bytes');
        return target;
      },
    });

    assert.equal(translator.getModelInfo().state, 'not_installed');
    await assert.rejects(
      translator.translateTexts(['你好世界'], { targetLang: 'en' }),
      (err) => err.code === 'MODEL_NOT_INSTALLED'
    );
    assert.equal(translator.getStatus().state, 'not_installed');
    assert.equal(translator.getStatus().errorCode, 'MODEL_NOT_INSTALLED');

    // cancel an install in progress
    const cancelled = translator.installModel();
    assert.equal(translator.getModelInfo().state, 'downloading');
    assert.equal(translator.getModelInfo().download.percent, 50);
    translator.cancelInstall();
    await assert.rejects(cancelled);
    assert.equal(translator.getModelInfo().state, 'not_installed');
    assert.equal(translator.getModelInfo().error, null);

    // full install, then use, then uninstall
    const installing = translator.installModel();
    assert.equal(translator.installModel(), installing, 'concurrent installs share one download');
    await new Promise((r) => setImmediate(r));
    releaseDownload();
    await installing;
    assert.equal(translator.getModelInfo().installed, true);
    const result = await translator.translateTexts(['你好世界'], { targetLang: 'en' });
    assert.equal(result.translations[0], 'hello world');
    assert.equal(translator.getModelInfo().state, 'in_use');

    await translator.uninstallModel();
    assert.equal(disposed.length, 1);
    assert.equal(translator.getModelInfo().state, 'not_installed');
    assert.equal(isGgufModelDownloaded(tmpDir), false);

    const external = createTranslator({ cacheDir: tmpDir, engine: 'openai', baseUrl: 'http://127.0.0.1:1' });
    assert.equal(external.getModelInfo().managed, false);
    assert.equal(external.getModelInfo().installed, true);
    await assert.rejects(external.uninstallModel());
  } finally {
    if (savedBaseUrl !== undefined) process.env.TRANSLATOR_BASE_URL = savedBaseUrl;
    if (savedModelPath !== undefined) process.env.LLAMA_MODEL_PATH = savedModelPath;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

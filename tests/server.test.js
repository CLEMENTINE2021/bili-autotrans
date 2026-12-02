import assert from 'node:assert/strict';
import test from 'node:test';

import { RiskControlError } from '../src/bilibili/cookies.js';
import { ModelNotInstalledError } from '../src/bilibili/models.js';
import { createAppServer } from '../src/server.js';
import { createConcurrencyLimiter, createRateLimiter, describeClient } from '../src/web/clientGuard.js';
import { describeError, HttpError } from '../src/web/http.js';

const REMOTE = { 'X-Forwarded-For': '192.168.1.50' };

function fakeTranslator(overrides = {}) {
  return {
    getStatus: () => ({ ready: true }),
    getModelInfo: () => null,
    warmup() {},
    translateTexts: async (texts) => ({ translations: texts.map((x) => `T:${x}`) }),
    ...overrides,
  };
}

async function withServer(opts, fn) {
  const server = createAppServer({ host: '127.0.0.1', port: 0, ...opts });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const postJson = (base, path, body, headers = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('describeError separates request errors, upstream failures and internal faults', () => {
  assert.equal(describeError(new HttpError(413, 'too big')).status, 413);
  assert.equal(describeError(new RiskControlError('412', 'u')).status, 429);
  const missing = describeError(new ModelNotInstalledError('ocr', 'no model'));
  assert.equal(missing.status, 409);
  assert.equal(missing.body.category, 'ocr');
  assert.equal(describeError(Object.assign(new Error('nope'), { statusCode: 404 })).status, 404);
  // An unexplained upstream failure (unknown video, rejected search) keeps the old 400.
  assert.equal(describeError(new Error('视频不存在')).status, 400);
  // Bugs and OS failures are 500, and their details are not sent to the browser.
  const bug = describeError(new TypeError("Cannot read properties of undefined (reading 'x')"));
  assert.equal(bug.status, 500);
  assert.equal(bug.body.code, 'INTERNAL_ERROR');
  assert.doesNotMatch(bug.body.error, /undefined/);
  assert.equal(describeError(Object.assign(new Error('disk'), { code: 'ENOSPC' })).status, 500);
});

test('describeClient treats proxied requests as remote and reads the address the proxy recorded', () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  assert.deepEqual(describeClient(req('127.0.0.1')), { ip: '127.0.0.1', isLocal: true });
  assert.deepEqual(describeClient(req('::ffff:127.0.0.1')), { ip: '127.0.0.1', isLocal: true });
  assert.equal(describeClient(req('192.168.1.9')).isLocal, false);
  // A remote caller cannot pretend to be local through the header: the proxy appends the real address.
  assert.deepEqual(describeClient(req('127.0.0.1', { 'x-forwarded-for': '127.0.0.1, 203.0.113.7' })), {
    ip: '203.0.113.7',
    isLocal: false,
  });
  // Without a proxy the header is ignored.
  assert.equal(describeClient(req('192.168.1.9', { 'x-forwarded-for': '127.0.0.1' })).isLocal, false);
});

test('rate limiter caps remote callers per window and never limits the local machine', () => {
  let now = 1_000_000;
  const limiter = createRateLimiter({ now: () => now });
  const remote = { ip: '10.0.0.2', isLocal: false };
  const rule = { max: 3, windowMs: 10_000 };
  assert.deepEqual([1, 2, 3].map(() => limiter.hit(remote, 'x', rule)), [0, 0, 0]);
  assert.equal(limiter.hit(remote, 'x', rule), 10);
  assert.equal(limiter.hit({ ip: '10.0.0.3', isLocal: false }, 'x', rule), 0, 'other clients are counted apart');
  assert.equal(limiter.hit(remote, 'y', rule), 0, 'other buckets are counted apart');
  for (let i = 0; i < 50; i += 1) assert.equal(limiter.hit({ ip: '127.0.0.1', isLocal: true }, 'x', rule), 0);
  now += 10_001;
  assert.equal(limiter.hit(remote, 'x', rule), 0, 'the window resets');
});

test('server returns 500 for internal faults, 400 for bad JSON and 413 for oversized bodies', async () => {
  const translator = fakeTranslator({
    translateTexts: async () => {
      throw new TypeError('boom');
    },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await withServer({ translator }, async (base) => {
      const fault = await postJson(base, '/api/translate', { texts: ['a'] });
      assert.equal(fault.status, 500);
      assert.equal((await fault.json()).code, 'INTERNAL_ERROR');

      const badJson = await postJson(base, '/api/translate', '{not json');
      assert.equal(badJson.status, 400);

      const huge = await postJson(base, '/api/asr/cancel', { session: 'x'.repeat(70 * 1024) });
      assert.equal(huge.status, 413);
    });
  } finally {
    console.error = originalError;
  }
});

test('server answers unknown API paths with 404 and wrong methods with 405', async () => {
  await withServer({ translator: fakeTranslator() }, async (base) => {
    const unknown = await fetch(`${base}/api/does-not-exist`);
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).ok, false);
    const wrongMethod = await fetch(`${base}/api/translate`);
    assert.equal(wrongMethod.status, 405);
    const missingSession = await fetch(`${base}/api/asr/status?session=nope`);
    assert.equal(missingSession.status, 404);
  });
});

test('static files carry an ETag and an unchanged file is answered with 304', async () => {
  await withServer({ translator: fakeTranslator() }, async (base) => {
    const first = await fetch(`${base}/app.js`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'no-cache');
    assert.equal(first.headers.get('x-content-type-options'), 'nosniff');
    const etag = first.headers.get('etag');
    assert.match(etag, /^W\/"/);
    await first.arrayBuffer();

    const again = await fetch(`${base}/app.js`, { headers: { 'If-None-Match': etag } });
    assert.equal(again.status, 304);
    assert.equal((await again.arrayBuffer()).byteLength, 0);

    const head = await fetch(`${base}/styles/base.css`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.ok(Number(head.headers.get('content-length')) > 0);
  });
});

test('server mode: remote visitors can view but not manage models or reset the shared visitor session', async () => {
  await withServer({ translator: fakeTranslator() }, async (base) => {
    const local = await (await fetch(`${base}/api/models`)).json();
    assert.equal(local.readOnly, false);
    const remote = await (await fetch(`${base}/api/models`, { headers: REMOTE })).json();
    assert.equal(remote.readOnly, true);

    const install = await postJson(base, '/api/models/install', { id: 'any' }, REMOTE);
    assert.equal(install.status, 403);
    assert.equal((await install.json()).code, 'LOCAL_ONLY');

    const refresh = await fetch(`${base}/api/refresh-session`, { method: 'POST', headers: REMOTE });
    assert.equal(refresh.status, 403);

    const browserImport = await postJson(base, '/api/auth/browser-import', { id: 'x' }, REMOTE);
    assert.equal(browserImport.status, 403);
  });
});

test('server mode: remote translation requests are rate limited, local ones are not', async () => {
  await withServer({ translator: fakeTranslator() }, async (base) => {
    let last;
    for (let i = 0; i < 21; i += 1) {
      last = await postJson(base, '/api/translate/warmup', {}, REMOTE);
      await last.arrayBuffer();
    }
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get('retry-after')) > 0);
    for (let i = 0; i < 25; i += 1) {
      const local = await postJson(base, '/api/translate/warmup', {});
      assert.equal(local.status, 200);
      await local.arrayBuffer();
    }
  });
});

test('concurrency limiter queues extra remote requests, refuses past the queue and frees waiters on abort', async () => {
  const limiter = createConcurrencyLimiter();
  const remote = { ip: '10.0.0.2', isLocal: false };
  const rule = { max: 2, queue: 1 };
  const a = await limiter.acquire(remote, 'tr', rule);
  const b = await limiter.acquire(remote, 'tr', rule);
  let cStarted = false;
  const cPromise = limiter.acquire(remote, 'tr', rule).then((release) => {
    cStarted = true;
    return release;
  });
  assert.equal(await limiter.acquire(remote, 'tr', rule), null, 'queue full');
  assert.equal(typeof (await limiter.acquire({ ip: '10.0.0.9', isLocal: false }, 'tr', rule)), 'function');
  await Promise.resolve();
  assert.equal(cStarted, false);
  a();
  const c = await cPromise;
  assert.equal(cStarted, true);

  const aborter = new AbortController();
  const waiting = limiter.acquire(remote, 'tr', rule, aborter.signal);
  aborter.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  b();
  c();
  c();
  assert.equal(typeof (await limiter.acquire(remote, 'tr', rule)), 'function', 'slots are free again');
  const local = { ip: '127.0.0.1', isLocal: true };
  for (let i = 0; i < 10; i += 1) assert.equal(typeof (await limiter.acquire(local, 'tr', rule)), 'function');
});

test('server mode: a remote visitor may run only a few translations at once; the rest wait their turn', async () => {
  let running = 0;
  let peak = 0;
  const translator = fakeTranslator({
    translateTexts: async (texts) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 15));
      running -= 1;
      return { translations: texts };
    },
  });
  await withServer({ translator }, async (base) => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => postJson(base, '/api/translate', { texts: ['x'] }, REMOTE))
    );
    assert.deepEqual(responses.map((r) => r.status), Array(10).fill(200));
    assert.ok(peak <= 4, `peak ${peak}`);
  });
});

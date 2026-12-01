/**
 * Main-thread side of the cover OCR worker: starts it on first use, runs one cover at a time (hovered
 * covers jump the queue), and remembers results per cover URL.
 *
 * recognize(url) resolves to { width, height, lines: [{ text, score, box: {x0,y0,x1,y1} }] } in cover pixels.
 * It rejects with err.code === 'MODEL_NOT_INSTALLED' while the OCR model has not been downloaded.
 */
const MAX_CACHED = 300;

export function createCoverOcr({
  workerUrl = '/ocrWorker.js?v=2',
  ortUrl = '/vendor/ort/ort.wasm.bundle.min.mjs',
  wasmPath = '/vendor/ort/',
  files = { det: '/api/ocr/files/det.onnx', rec: '/api/ocr/files/rec.onnx', dict: '/api/ocr/files/dict.txt' },
  coverProxy = (url) => `/api/cover?url=${encodeURIComponent(url)}`,
  createWorker = () => new Worker(workerUrl, { type: 'module' }),
} = {}) {
  let worker = null;
  let ready = null;
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject }
  const queue = []; // { url, resolve, reject }
  const cache = new Map(); // cover url -> Promise
  let running = false;

  function failAll(err) {
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  }

  function startWorker() {
    worker = createWorker();
    worker.onmessage = (event) => {
      const { id, type } = event.data || {};
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (type === 'error') {
        const err = new Error(event.data.error || 'OCR failed');
        err.code = event.data.code || '';
        err.status = event.data.status || 0;
        entry.reject(err);
      } else {
        entry.resolve(event.data);
      }
    };
    worker.onerror = (event) => {
      failAll(new Error(event?.message || 'OCR worker crashed'));
      stopWorker();
    };
  }

  function stopWorker() {
    worker?.terminate();
    worker = null;
    ready = null;
  }

  function call(message) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ ...message, id });
    });
  }

  async function ensureReady() {
    if (!worker) startWorker();
    if (!ready) {
      ready = call({ type: 'init', ortUrl, wasmPath, files }).catch((err) => {
        // A missing model or a failed load must not stick: the next attempt starts a fresh worker.
        stopWorker();
        throw err;
      });
    }
    return ready;
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) {
        const job = queue.shift();
        try {
          await ensureReady();
          const result = await call({ type: 'recognize', url: coverProxy(job.url) });
          job.resolve({ width: result.width, height: result.height, lines: result.lines || [] });
        } catch (err) {
          job.reject(err);
        }
      }
    } finally {
      running = false;
    }
  }

  function recognize(url, { priority = false } = {}) {
    const cached = cache.get(url);
    if (cached) {
      if (priority) {
        // Already queued by a background pass: move it to the front.
        const index = queue.findIndex((job) => job.url === url);
        if (index > 0) queue.unshift(queue.splice(index, 1)[0]);
      }
      return cached;
    }
    const promise = new Promise((resolve, reject) => {
      const job = { url, resolve, reject };
      if (priority) queue.unshift(job);
      else queue.push(job);
      drain();
    });
    cache.set(url, promise);
    // Failures are not remembered, so a later attempt (e.g. after installing the model) can succeed.
    promise.catch(() => {
      if (cache.get(url) === promise) cache.delete(url);
    });
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
    return promise;
  }

  function reset() {
    cache.clear();
    queue.length = 0;
    stopWorker();
  }

  return { recognize, reset };
}

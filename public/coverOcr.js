/**
 * Backend RPC client for cover-text OCR (`POST /api/ocr/recognize`).
 * Keeps a per-page promise cache so repeated cards or hovers reuse results cleanly,
 * while all ONNX inference and model files remain strictly on the server.
 */
const MAX_CACHED = 300;

export async function readOcrResponse(res) {
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    const err = new Error(json.error || `HTTP ${res.status}`);
    err.code = json.code || '';
    err.category = json.category || 'ocr';
    err.status = res.status;
    throw err;
  }
  return {
    width: json.width,
    height: json.height,
    lines: json.lines || [],
  };
}

export function createCoverOcr({ endpoint = '/api/ocr/recognize', fetchFn = fetch } = {}) {
  const cache = new Map(); // cover url -> Promise<{ width, height, lines }>

  function recognize(url, { priority = false } = {}) {
    const cached = cache.get(url);
    if (cached) return cached;

    const promise = (async () => {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, priority: Boolean(priority) }),
      });
      return readOcrResponse(res);
    })();

    cache.set(url, promise);
    // Failures (such as MODEL_NOT_INSTALLED) are not remembered so installing the model later retries.
    promise.catch(() => {
      if (cache.get(url) === promise) cache.delete(url);
    });
    if (cache.size > MAX_CACHED) {
      cache.delete(cache.keys().next().value);
    }
    return promise;
  }

  function reset() {
    cache.clear();
  }

  return { recognize, reset };
}

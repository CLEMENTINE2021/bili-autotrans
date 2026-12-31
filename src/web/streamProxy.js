import { pipeline } from 'node:stream/promises';

import { getUserAgentHeaders, WWW_REFERER } from '../bilibili/cookies.js';
import { HttpError, sendText } from './http.js';

const MAX_RESUMES = 3;

function byteRange(response) {
  if (response.status !== 206) return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range'));
  if (!match) return null;
  const [start, end, size] = match.slice(1).map(Number);
  const length = response.headers.get('content-length');
  if (start > end || end >= size || !Number.isSafeInteger(size)) return null;
  if (length !== null && Number(length) !== end - start + 1) return null;
  return { start, end, size };
}

async function openStream(urls, options, expected = null) {
  let status = 502;
  let detail = '';
  for (const url of urls) {
    options.signal.throwIfAborted();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error('Upstream CDN timeout')), 15_000);
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.any([options.signal, timeout.signal]),
      });
      if (response.status === 200 || response.status === 206) {
        if (!expected) return response;
        // Bilibili can serve the prefix and the rest of one signed URL from
        // different cache objects. Their ETags differ even for the same track.
        // Keep the validator check for mirror changes and explicit If-Range.
        const range = byteRange(response);
        const sameSource = response.url === expected.url && !options.headers['If-Range'];
        if (
          range && range.start === expected.start && range.end === expected.end &&
          range.size === expected.size &&
          (sameSource || !expected.etag || response.headers.get('etag') === expected.etag)
        ) {
          return response;
        }
        status = 502;
        detail = 'Invalid continuation range';
      } else {
        status = response.status >= 400 ? response.status : 502;
        detail = `HTTP ${response.status}`;
      }
      await response.body?.cancel().catch(() => {});
    } catch (err) {
      options.signal.throwIfAborted();
      status = 502;
      detail = err.message;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new HttpError(status, `Upstream CDN failed (${detail})`, { format: 'text' });
}

// A CDN may close a 206 response mid-segment. Keep the browser's response open
// and request only the missing tail, even when replaying the same range always fails.
async function* relayStream(response, urls, options) {
  const range = byteRange(response);
  if (!range) {
    yield* response.body;
    return;
  }

  const url = response.url;
  const tag = response.headers.get('etag');
  const etag = tag?.startsWith('"') ? tag : null;
  let next = range.start;
  for (let resumes = 0; ; resumes++) {
    const before = next;
    try {
      for await (const chunk of response.body) {
        if (chunk.byteLength > range.end - next + 1) throw new Error('Oversized CDN response');
        next += chunk.byteLength;
        yield chunk;
      }
    } catch (err) {
      if (options.signal.aborted || resumes === MAX_RESUMES) throw err;
    }
    if (next > range.end) return;
    if (resumes === MAX_RESUMES) throw new Error('Incomplete CDN response');
    if (before === next && urls.length > 1) urls = [...urls.slice(1), urls[0]];
    const headers = { ...options.headers, Range: `bytes=${next}-${range.end}` };
    response = await openStream(urls, { ...options, headers }, { ...range, start: next, url, etag });
  }
}

/** Relays one video/audio stream from the Bilibili CDN, honoring Range requests and client aborts. */
export async function handleStreamProxy(req, res, session, kind, idx) {
  let streamObj;
  if (kind === 'v') {
    streamObj = session.videoStreams[idx];
  } else if (kind === 'a') {
    streamObj = session.audioStreams[idx];
  } else if (kind === 'd') {
    streamObj = session.durlStreams[idx];
  }
  const urls = streamObj?.candidateUrls;
  if (!Array.isArray(urls) || urls.length === 0) {
    sendText(res, 404, 'Stream not found');
    return;
  }

  const clientAbort = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) clientAbort.abort();
  });

  const headers = getUserAgentHeaders(WWW_REFERER);
  if (req.headers.range) headers.Range = req.headers.range;
  if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];
  const options = { method: req.method, headers, signal: clientAbort.signal };
  const upstreamRes = await openStream(urls, options);

  const outHeaders = {
    'Accept-Ranges': upstreamRes.headers.get('accept-ranges') || 'bytes',
    'Content-Type':
      upstreamRes.headers.get('content-type') ||
      (kind === 'a' ? 'audio/mp4' : 'video/mp4'),
    'Cache-Control': 'private, max-age=300',
  };
  const contentLength = upstreamRes.headers.get('content-length');
  if (contentLength) outHeaders['Content-Length'] = contentLength;
  const contentRange = upstreamRes.headers.get('content-range');
  if (contentRange) outHeaders['Content-Range'] = contentRange;

  res.writeHead(upstreamRes.status, outHeaders);

  if (req.method === 'HEAD' || !upstreamRes.body) {
    await upstreamRes.body?.cancel().catch(() => {});
    res.end();
    return;
  }

  await pipeline(relayStream(upstreamRes, urls, options), res, { signal: clientAbort.signal });
}

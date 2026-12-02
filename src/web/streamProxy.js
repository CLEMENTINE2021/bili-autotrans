import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { getUserAgentHeaders, WWW_REFERER } from '../bilibili/cookies.js';
import { sendText } from './http.js';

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
  if (!streamObj || !Array.isArray(streamObj.candidateUrls) || streamObj.candidateUrls.length === 0) {
    sendText(res, 404, 'Stream not found');
    return;
  }

  const clientAbort = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) {
      clientAbort.abort();
    }
  });

  const baseHeaders = getUserAgentHeaders(WWW_REFERER);
  if (req.headers.range) {
    baseHeaders.Range = req.headers.range;
  }
  if (req.headers['if-range']) {
    baseHeaders['If-Range'] = req.headers['if-range'];
  }

  let upstreamRes = null;
  let lastStatus = 502;
  let lastError = null;

  for (const targetUrl of streamObj.candidateUrls) {
    const headerTimeoutAbort = new AbortController();
    let headersReceived = false;
    const timer = setTimeout(() => {
      if (!headersReceived) {
        headerTimeoutAbort.abort(new Error('Upstream CDN timeout'));
      }
    }, 15_000);
    const signal = AbortSignal.any([clientAbort.signal, headerTimeoutAbort.signal]);
    try {
      const candidateRes = await fetch(targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: baseHeaders,
        signal,
      });
      headersReceived = true;
      clearTimeout(timer);
      if (candidateRes.status === 200 || candidateRes.status === 206) {
        upstreamRes = candidateRes;
        break;
      }
      lastStatus = candidateRes.status;
      await candidateRes.body?.cancel().catch(() => {});
    } catch (err) {
      clearTimeout(timer);
      if (clientAbort.signal.aborted) {
        return;
      }
      lastError = err;
    }
  }

  if (!upstreamRes) {
    sendText(
      res,
      lastStatus >= 400 ? lastStatus : 502,
      `Upstream CDN failed (${lastError ? lastError.message : `HTTP ${lastStatus}`})`
    );
    return;
  }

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

  try {
    await pipeline(Readable.fromWeb(upstreamRes.body), res, { signal: clientAbort.signal });
  } catch (err) {
    if (
      err?.name === 'AbortError' ||
      err?.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
      clientAbort.signal.aborted
    ) {
      return;
    }
    if (!res.headersSent) {
      sendText(res, 502, `Stream proxy error: ${err.message}`);
    } else {
      res.destroy();
    }
  }
}

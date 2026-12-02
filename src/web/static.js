import fs from 'node:fs/promises';
import path from 'node:path';

import { SECURITY_HEADERS, sendText } from './http.js';

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

/** Weak validator from size and modification time: cheap, and changes whenever the file is rewritten. */
function etagFor(stat) {
  return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

function matchesEtag(header, etag) {
  if (!header) return false;
  return String(header)
    .split(',')
    .map((part) => part.trim())
    .some((part) => part === '*' || part === etag || part.replace(/^W\//, '') === etag.replace(/^W\//, ''));
}

/**
 * Serves one file. Files are revalidated on every load (Cache-Control: no-cache) but answered with a
 * 304 when unchanged, so an updated app is picked up immediately without re-downloading anything else.
 */
export async function serveStaticFile(req, res, filePath, { maxAgeSeconds = 0 } = {}) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }
    const etag = etagFor(stat);
    const headers = {
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': maxAgeSeconds > 0 ? `public, max-age=${maxAgeSeconds}` : 'no-cache',
      ETag: etag,
      'Last-Modified': stat.mtime.toUTCString(),
      ...SECURITY_HEADERS,
    };
    if (matchesEtag(req.headers['if-none-match'], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...headers, 'Content-Length': stat.size });
      res.end();
      return;
    }
    const data = await fs.readFile(filePath);
    res.writeHead(200, headers);
    res.end(data);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      sendText(res, 404, 'Not found');
    } else {
      sendText(res, 500, 'Failed to read static file');
    }
  }
}

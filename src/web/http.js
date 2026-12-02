import { RiskControlError } from '../bilibili/cookies.js';
import { isModelNotInstalledError } from '../bilibili/models.js';

/** An error that maps directly to an HTTP status. Thrown by route handlers for expected failures. */
export class HttpError extends Error {
  constructor(statusCode, message, { code = '', extra = null, format = 'json' } = {}) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
    this.format = format;
  }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(payload));
}

export function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(text);
}

export { SECURITY_HEADERS };

export async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'Request body too large');
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON');
  }
}

/**
 * Errors that mean "our code or machine is broken" rather than "this request cannot be served":
 * language-level mistakes and operating-system failures (missing file, full disk, ...).
 */
function isInternalError(err) {
  if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) return true;
  return typeof err?.code === 'string' && /^E[A-Z0-9]+$/.test(err.code);
}

/**
 * Turns anything thrown by a route into `{ status, body }`.
 * Expected failures keep their own status; unclassified upstream failures (an unknown video, a rejected
 * search) stay 400 for compatibility; internal faults become 500 with a generic message.
 */
export function describeError(err) {
  if (err instanceof HttpError) {
    return {
      status: err.statusCode,
      format: err.format,
      body: { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.extra || {}) },
    };
  }
  if (isModelNotInstalledError(err)) {
    return {
      status: 409,
      body: { ok: false, error: err.message, code: 'MODEL_NOT_INSTALLED', category: err.category },
    };
  }
  if (err instanceof RiskControlError) {
    return { status: 429, body: { ok: false, error: err.message, code: 'RISK_CONTROL' } };
  }
  if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
    return { status: err.statusCode, body: { ok: false, error: err.message || 'Request failed' } };
  }
  if (isInternalError(err)) {
    return { status: 500, internal: true, body: { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' } };
  }
  return {
    status: 400,
    body: { ok: false, error: err?.message || 'Unknown error', code: 'EXTRACTION_ERROR' },
  };
}

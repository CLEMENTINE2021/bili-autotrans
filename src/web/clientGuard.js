import { HttpError } from './http.js';

export const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Guards endpoints that read local secrets: the request must carry a JSON body (forcing a CORS preflight
 * for cross-site callers) and, when the browser sends an Origin, it must match the Host we are served on.
 */
export function isSameOriginJsonRequest(req) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === String(req.headers.host || '');
  } catch {
    return false;
  }
}

/**
 * Blocks DNS-rebinding: when the server listens on loopback only, a request must also be addressed to a
 * loopback name. Otherwise a web page whose domain was re-pointed at 127.0.0.1 would count as "same origin"
 * and could import browser logins or act with the saved Bilibili account.
 */
export function isAllowedHostHeader(req, bindHost) {
  if (!LOOPBACK_NAMES.has(String(bindHost || '').toLowerCase())) return true;
  const raw = String(req.headers.host || '').toLowerCase();
  if (!raw) return true;
  const name = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.replace(/:\d+$/, '');
  return LOOPBACK_NAMES.has(name);
}

export function isSecureRequest(req) {
  return Boolean(req.socket?.encrypted) || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

export function resolveRequestOrigin(req, fallbackHost, fallbackPort) {
  const rawHost = req.headers.host;
  if (rawHost && /^[a-zA-Z0-9._:-]+$/.test(rawHost)) {
    return `http://${rawHost}`;
  }
  return `http://${fallbackHost}:${fallbackPort}`;
}

function normalizeAddress(raw) {
  const addr = String(raw || '').toLowerCase();
  return addr.startsWith('::ffff:') ? addr.slice('::ffff:'.length) : addr;
}

/**
 * Who is calling. A connection from the machine itself counts as local unless a reverse proxy forwarded
 * it (X-Forwarded-For present): then the real caller is the last address the proxy recorded, and that
 * caller is remote even though the socket is loopback.
 */
export function describeClient(req) {
  const socketAddr = normalizeAddress(req.socket?.remoteAddress);
  const socketIsLoopback = socketAddr === '127.0.0.1' || socketAddr === '::1';
  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((part) => normalizeAddress(part.trim()))
    .filter(Boolean);
  if (socketIsLoopback && forwarded.length === 0) {
    return { ip: socketAddr || 'local', isLocal: true };
  }
  if (socketIsLoopback) {
    const ip = forwarded[forwarded.length - 1];
    return { ip, isLocal: ip === '127.0.0.1' || ip === '::1' };
  }
  return { ip: socketAddr || 'unknown', isLocal: false };
}

export function isLoopbackRemote(req) {
  return describeClient(req).isLocal;
}

/** Throws 403 unless the request comes from the machine that runs the app. */
export function requireLocalClient(req, message) {
  if (!isLoopbackRemote(req)) {
    throw new HttpError(403, message || 'This action is only available on the machine running the app', {
      code: 'LOCAL_ONLY',
    });
  }
}

/**
 * Fixed-window request counter per client and bucket. Requests from the local machine are never limited:
 * the personal single-user mode fires bursts (cover translation, danmaku) that must not be throttled.
 */
export function createRateLimiter({ now = () => Date.now() } = {}) {
  const windows = new Map();
  let lastSweep = now();

  function sweep(t) {
    if (t - lastSweep < 60_000) return;
    lastSweep = t;
    for (const [key, entry] of windows) {
      if (entry.resetAt <= t) windows.delete(key);
    }
  }

  /** @returns {number} 0 when allowed, otherwise seconds until the window resets. */
  function hit(client, bucket, { max, windowMs }) {
    if (client.isLocal) return 0;
    const t = now();
    sweep(t);
    const key = `${bucket}\u0000${client.ip}`;
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + windowMs };
      windows.set(key, entry);
    }
    entry.count += 1;
    return entry.count > max ? Math.max(1, Math.ceil((entry.resetAt - t) / 1000)) : 0;
  }

  return { hit, size: () => windows.size };
}

/**
 * Caps how many requests of one kind a remote client may have running at once. Extra requests wait their
 * turn (so bursty callers such as danmaku translation still succeed) until the wait list is full, then
 * they are refused. With one shared translation model this keeps a single remote visitor from filling the
 * model's queue ahead of everyone else. The local machine is never limited.
 */
export function createConcurrencyLimiter() {
  const slots = new Map();

  function slotFor(key) {
    let slot = slots.get(key);
    if (!slot) {
      slot = { running: 0, waiting: [] };
      slots.set(key, slot);
    }
    return slot;
  }

  /**
   * @returns {Promise<(() => void) | null>} a release function, or null when the wait list is full.
   *   Rejects with an AbortError when `signal` fires while waiting.
   */
  async function acquire(client, bucket, { max, queue = 0 }, signal = null) {
    if (client.isLocal) return () => {};
    const key = `${bucket}\u0000${client.ip}`;
    const slot = slotFor(key);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = slot.waiting.shift();
      if (next) {
        next.resolve();
        return;
      }
      slot.running -= 1;
      if (slot.running === 0) slots.delete(key);
    };
    if (slot.running < max) {
      slot.running += 1;
      return release;
    }
    if (slot.waiting.length >= queue) return null;
    await new Promise((resolve, reject) => {
      const waiter = { resolve };
      slot.waiting.push(waiter);
      signal?.addEventListener(
        'abort',
        () => {
          const i = slot.waiting.indexOf(waiter);
          if (i >= 0) slot.waiting.splice(i, 1);
          reject(Object.assign(new Error('Request aborted while waiting'), { name: 'AbortError' }));
        },
        { once: true }
      );
    });
    return release;
  }

  return { acquire, size: () => slots.size };
}

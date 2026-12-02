import { HttpError, readJsonBody } from './http.js';
import { isSameOriginJsonRequest, requireLocalClient } from './clientGuard.js';

/**
 * A tiny route table. Each route is `{ method, path, handler, ...options }` where options are:
 *   auth        resolve the caller's Bilibili login (and session cookie) before the handler runs
 *   localOnly   only the machine running the app may call it (server mode: remote callers get 403)
 *   sameOrigin  require a same-origin JSON request (blocks cross-site forms and fetches)
 *   limit       { bucket, max, windowMs } per-client request cap for remote callers
 *   concurrency { bucket, max, queue } per-client cap on requests running at once for remote callers
 */
export function createRouter() {
  const table = new Map();

  function add(route) {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      table.set(`${method} ${route.path}`, { ...route, method });
    }
  }

  function addAll(routes) {
    for (const route of routes) add(route);
  }

  function find(method, pathname) {
    // HEAD is answered by the GET handler unless a route registers HEAD itself.
    return table.get(`${method} ${pathname}`) || (method === 'HEAD' ? table.get(`GET ${pathname}`) : null) || null;
  }

  /** @returns {Promise<boolean>} false when no route matches, so the caller can fall back to static files. */
  async function dispatch(ctx) {
    const route = find(ctx.method, ctx.pathname);
    if (!route) return false;
    if (route.localOnly) requireLocalClient(ctx.req, route.localOnlyMessage);
    if (route.sameOrigin && !isSameOriginJsonRequest(ctx.req)) {
      throw new HttpError(403, '拒绝跨站请求');
    }
    if (route.limit) {
      const retryAfter = ctx.limiter.hit(ctx.client, route.limit.bucket, route.limit);
      if (retryAfter) {
        ctx.res.setHeader('Retry-After', String(retryAfter));
        throw new HttpError(429, 'Too many requests, please slow down', { code: 'RATE_LIMITED' });
      }
    }
    if (route.auth) await ctx.resolveAuth();
    if (!route.concurrency) {
      await route.handler(ctx);
      return true;
    }
    const gone = new AbortController();
    ctx.res.on('close', () => gone.abort());
    const release = await ctx.concurrency.acquire(ctx.client, route.concurrency.bucket, route.concurrency, gone.signal);
    if (!release) {
      ctx.res.setHeader('Retry-After', '2');
      throw new HttpError(429, 'Too many requests at once, please slow down', { code: 'RATE_LIMITED' });
    }
    try {
      await route.handler(ctx);
    } finally {
      release();
    }
    return true;
  }

  return { add, addAll, find, dispatch, readJsonBody };
}

import { fetchCoverBytes } from '../../bilibili/ocr.js';
import { fetchFeed } from '../../bilibili/feed.js';
import { sendText } from '../http.js';

const BROWSE_LIMIT = { bucket: 'browse', max: 90, windowMs: 60_000 };

export function browseRoutes({ searchVideosFn }) {
  return [
    {
      method: 'GET',
      path: '/api/feed',
      limit: BROWSE_LIMIT,
      async handler(ctx) {
        const kind = ctx.query.get('kind') || 'recommended';
        const lang = ctx.query.get('lang') || '';
        const feed = await fetchFeed(kind, { lang, rid: ctx.query.get('rid') || 0 });
        ctx.json(200, { ok: true, ...feed });
      },
    },
    {
      method: 'GET',
      path: '/api/search',
      limit: BROWSE_LIMIT,
      async handler(ctx) {
        const result = await searchVideosFn(ctx.query.get('q') || '', {
          page: ctx.query.get('page') || '1',
          order: ctx.query.get('order') || 'totalrank',
          duration: ctx.query.get('duration') || '0',
          lang: ctx.query.get('lang') || '',
        });
        ctx.json(200, { ok: true, ...result });
      },
    },
    {
      method: 'GET',
      path: '/api/cover',
      limit: { bucket: 'cover', max: 900, windowMs: 60_000 },
      async handler(ctx) {
        try {
          const { type, body } = await fetchCoverBytes(ctx.query.get('url') || '');
          ctx.res.writeHead(200, {
            'Content-Type': type,
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
          });
          ctx.res.end(body);
        } catch (err) {
          sendText(ctx.res, err?.statusCode || 502, err?.message || 'Cover not available');
        }
      },
    },
  ];
}

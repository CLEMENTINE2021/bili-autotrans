export function asrRoutes({ asrService }) {
  const limit = { bucket: 'asr', max: 12, windowMs: 60_000 };
  return [
    {
      method: 'POST',
      path: '/api/asr/start',
      limit,
      async handler(ctx) {
        const body = await ctx.body();
        const session = ctx.session(String(body.session || '').trim());
        const job = asrService.startJob(session, { force: Boolean(body.force) });
        ctx.json(200, { ok: true, asr: asrService.formatJobStatus(job, 0) });
      },
    },
    {
      method: 'GET',
      path: '/api/asr/status',
      async handler(ctx) {
        const session = ctx.session(ctx.query.get('session'));
        ctx.json(200, {
          ok: true,
          asr: asrService.formatJobStatus(session.asrJob, ctx.query.get('after') || '0'),
        });
      },
    },
    {
      method: 'POST',
      path: '/api/asr/cancel',
      async handler(ctx) {
        const body = await ctx.body();
        const session = ctx.session(String(body.session || '').trim());
        const job = asrService.cancelJob(session);
        ctx.json(200, { ok: true, asr: asrService.formatJobStatus(job, 0) });
      },
    },
  ];
}

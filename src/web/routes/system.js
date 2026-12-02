import { getDefaultCookies, getVisitorSessionSummary, normalizeCookieInput, resetVisitorSession } from '../../bilibili/cookies.js';
import { resetWbiKeyCache } from '../../bilibili/wbi.js';
import { HttpError } from '../http.js';

const LOCAL_ONLY_MODELS = '模型的安装、卸载和取消只能在运行本软件的电脑上操作';

export function systemRoutes({ translator, asrService, models }) {
  function modelsPayload(ctx, extra = {}) {
    return { ok: true, categories: models.listCategories(), readOnly: !ctx.client.isLocal, ...extra };
  }

  function modelAction(action) {
    return async (ctx) => {
      const body = await ctx.body();
      const modelId = String(body.id || '');
      try {
        await action(modelId);
      } catch (err) {
        throw new HttpError(err?.statusCode || 409, err?.message || '操作失败', {
          extra: { categories: models.listCategories() },
        });
      }
      ctx.json(200, modelsPayload(ctx));
    };
  }

  const modelRoute = (path, action) => ({
    method: 'POST',
    path,
    localOnly: true,
    localOnlyMessage: LOCAL_ONLY_MODELS,
    sameOrigin: true,
    handler: modelAction(action),
  });

  return [
    {
      method: 'GET',
      path: '/api/status',
      auth: true,
      async handler(ctx) {
        const { auth } = ctx;
        if (auth.getActiveCookie() && !auth.getPublicStatus().user) {
          await auth.verifySession({ force: false }).catch(() => {});
        }
        ctx.json(200, {
          ok: true,
          visitorSession: getVisitorSessionSummary(),
          envCookieConfigured: Boolean(normalizeCookieInput(process.env.BILIBILI_COOKIE || '')),
          auth: auth.getPublicStatus(),
          translator: translator.getStatus(),
          asr: asrService.getModelStatus(),
        });
      },
    },
    {
      method: 'GET',
      path: '/api/models',
      handler: (ctx) => ctx.json(200, modelsPayload(ctx)),
    },
    modelRoute('/api/models/install', (id) => models.install(id)),
    modelRoute('/api/models/uninstall', (id) => models.uninstall(id)),
    modelRoute('/api/models/cancel', (id) => models.cancel(id)),
    {
      method: 'POST',
      path: '/api/refresh-session',
      localOnly: true,
      async handler(ctx) {
        resetVisitorSession({ regenerateDevice: true });
        resetWbiKeyCache();
        await getDefaultCookies();
        ctx.json(200, { ok: true, visitorSession: getVisitorSessionSummary() });
      },
    },
  ];
}

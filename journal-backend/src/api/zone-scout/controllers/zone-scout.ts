/**
 * AI ZONE SCOUT controller
 *
 * Svi endpointi su vezani za ulogovanog korisnika. Nacrti su predlozi — u shadow
 * režimu se NIKAD ne upisuju u trading plan.
 */

/** Uzima numerički user id (Strapi ga ume vratiti kao string). */
function userIdOf(ctx: any): number | null {
  const user = ctx.state.user;
  if (!user) return null;
  const id = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
  return Number.isFinite(id) ? id : null;
}

/** Environment iz query/body — 'demo' ako nije poslato. */
function environmentOf(ctx: any): 'demo' | 'real' {
  const raw = String(ctx.request.body?.environment || ctx.request.query?.environment || 'demo').toLowerCase();
  return raw === 'real' ? 'real' : 'demo';
}

export default {
  /**
   * POST /api/zone-scout/generate
   * Generiše nacrte za sve nadgledane parove (idempotentno po trading danu).
   */
  async generate(ctx) {
    const userId = userIdOf(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in.');

    try {
      const force = ctx.request.body?.force === true;
      const result = await strapi
        .service('api::zone-scout.zone-scout')
        .generate(userId, environmentOf(ctx), { force });

      return { data: result };
    } catch (error: any) {
      strapi.log.error('[ZoneScout] generate failed:', error.message);
      return ctx.badRequest(error.message || 'Failed to generate drafts');
    }
  },

  /**
   * GET /api/zone-scout/drafts
   * Nacrti za tekući trading dan (ili istorija uz ?history=true).
   */
  async list(ctx) {
    const userId = userIdOf(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in.');

    try {
      const includeHistory = String(ctx.request.query?.history || '') === 'true';
      const limit = parseInt(String(ctx.request.query?.limit || '50'), 10);
      const result = await strapi
        .service('api::zone-scout.zone-scout')
        .list(userId, { includeHistory, limit });

      return { data: result };
    } catch (error: any) {
      strapi.log.error('[ZoneScout] list failed:', error.message);
      return ctx.internalServerError('Failed to load drafts');
    }
  },

  /**
   * POST /api/zone-scout/drafts/:id/decide
   * Accept / Discard. U shadow režimu samo beleži odluku — ne piše u plan.
   */
  async decide(ctx) {
    const userId = userIdOf(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in.');

    const draftId = parseInt(String(ctx.params?.id || ''), 10);
    if (!Number.isFinite(draftId)) {
      return ctx.badRequest('Invalid draft id');
    }

    const decision = String(ctx.request.body?.decision || '').toLowerCase();
    if (decision !== 'accept' && decision !== 'discard') {
      return ctx.badRequest('decision must be "accept" or "discard"');
    }

    try {
      const result = await strapi
        .service('api::zone-scout.zone-scout')
        .decide(userId, draftId, decision);

      return { data: result };
    } catch (error: any) {
      strapi.log.warn(`[ZoneScout] decide failed: ${error.message}`);
      return ctx.badRequest(error.message || 'Failed to record decision');
    }
  },

  /**
   * GET /api/zone-scout/status
   * Stanje dugmeta: otključano, koliko nacrta čeka, koliko parova se prati.
   */
  async status(ctx) {
    const userId = userIdOf(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in.');

    try {
      const result = await strapi.service('api::zone-scout.zone-scout').status(userId);
      return { data: result };
    } catch (error: any) {
      strapi.log.error('[ZoneScout] status failed:', error?.message || String(error));
      return ctx.internalServerError('Failed to load scout status');
    }
  },

  /**
   * GET /api/zone-scout/stats
   * Merenje shadow faze: accept rate + ishod retesta.
   */
  async stats(ctx) {
    const userId = userIdOf(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in.');

    try {
      const days = parseInt(String(ctx.request.query?.days || '7'), 10) || 7;
      const result = await strapi.service('api::zone-scout.zone-scout').stats(userId, days);
      return { data: result };
    } catch (error: any) {
      strapi.log.error('[ZoneScout] stats failed:', error.message);
      return ctx.internalServerError('Failed to load scout stats');
    }
  },

  /**
   * POST /api/zone-scout/check-retests
   * Proverava da li je cena vratila u zone starijih nacrta (24h prozor).
   */
  async checkRetests(ctx) {
    const userId = userIdOf(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in.');

    try {
      const result = await strapi
        .service('api::zone-scout.zone-scout')
        .checkRetests(userId, environmentOf(ctx));

      return { data: result };
    } catch (error: any) {
      strapi.log.error('[ZoneScout] checkRetests failed:', error.message);
      return ctx.internalServerError('Failed to check retests');
    }
  },

  /**
   * GET /api/zone-scout/diagnose
   * PRIVREMENA dijagnostika: prikazuje tačan korak na kom upit puca, sa punom greškom.
   * Ukloniti čim se 500 reši.
   */
  async diagnose(ctx) {
    const userId = userIdOf(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in.');

    const steps: any[] = [];

    const run = async (name: string, fn: () => Promise<any>) => {
      try {
        const result = await fn();
        steps.push({ step: name, ok: true, result });
      } catch (error: any) {
        steps.push({
          step: name,
          ok: false,
          errorName: error?.name,
          errorMessage: error?.message,
          errorKeys: Object.keys(error || {}),
          stack: String(error?.stack || '').split('\n').slice(0, 6),
        });
      }
    };

    // Korak po korak — da vidimo TACNO gde puca.
    await run('strapi.db postoji', async () => !!strapi.db);
    await run('query content type', async () => {
      const q = strapi.db.query('api::zone-scout.zone-scout-draft');
      return { imaFindMany: typeof q?.findMany === 'function' };
    });
    await run('findMany BEZ filtera', async () => {
      const rows = await strapi.db.query('api::zone-scout.zone-scout-draft').findMany({ limit: 1 });
      return { count: rows.length };
    });
    await run('findMany where user', async () => {
      const rows = await strapi.db.query('api::zone-scout.zone-scout-draft').findMany({
        where: { user: userId }, limit: 1,
      });
      return { count: rows.length };
    });
    await run('findMany where tradingDay', async () => {
      const rows = await strapi.db.query('api::zone-scout.zone-scout-draft').findMany({
        where: { tradingDay: '1900-01-01' }, limit: 1,
      });
      return { count: rows.length };
    });
    await run('findMany sa orderBy', async () => {
      const rows = await strapi.db.query('api::zone-scout.zone-scout-draft').findMany({
        limit: 1, orderBy: { generatedAt: 'desc' },
      });
      return { count: rows.length };
    });
    await run('users findOne (getMonitoredPairs)', async () => {
      const u = await strapi.db.query('plugin::users-permissions.user').findOne({ where: { id: userId } });
      return { found: !!u, hasPlan: !!u?.trading_plan };
    });
    await run('servis .status()', async () => {
      const r = await strapi.service('api::zone-scout.zone-scout').status(userId);
      return { pairsMonitored: r.pairsMonitored, pendingCount: r.pendingCount };
    });

    return { data: steps };
  },
};

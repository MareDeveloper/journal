/**
 * learned-pattern controller
 *
 * REST endpoints for the Playbook / Anti-Pattern frontend views.
 */

function resolveNumericId(strapi: any, user: any): Promise<number> {
  return (async () => {
    if (typeof user.id === 'number') return user.id;
    if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
      return parseInt(user.id, 10);
    }
    const u = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { documentId: user.id },
    });
    return u?.id ?? 0;
  })();
}

export default ({ strapi }: { strapi: any }) => ({
  /** GET /api/learned-pattern/mine?type=winning_setup&enabled=true */
  async getMine(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);

    try {
      const { type, enabled } = ctx.query || {};
      const patterns = await strapi.service('api::learned-pattern.learned-pattern').listPatterns(
        userId,
        {
          patternType: typeof type === 'string' ? type : undefined,
          enabled: enabled !== undefined ? enabled === 'true' : undefined,
        }
      );
      return { data: patterns };
    } catch (err: any) {
      strapi.log.error('[LearnedPattern] getMine failed:', err.message);
      return ctx.badRequest(err.message);
    }
  },

  /**
   * GET /api/learned-pattern/pending
   * Lightweight list of patterns awaiting user approval (status pending/null),
   * for the notification bell. Returns only the fields the bell needs so we
   * don't ship heavy conditions/meta blobs on every poll.
   */
  async getPending(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);

    try {
      const patterns = await strapi.service('api::learned-pattern.learned-pattern').listPatterns(
        userId,
        { enabled: undefined }
      );
      const pending = (patterns || []).filter(
        (p: any) => p.status === 'pending' || p.status == null
      );
      const summary = pending.map((p: any) => ({
        id: p.id,
        documentId: p.documentId,
        pattern_type: p.pattern_type,
        title: p.title,
        category: p.category ?? '',
        source: p.source ?? 'historical',
        severity: p.severity ?? 'warning',
        createdAt: p.createdAt,
      }));
      return { data: summary, count: summary.length };
    } catch (err: any) {
      strapi.log.error('[LearnedPattern] getPending failed:', err.message);
      return ctx.badRequest(err.message);
    }
  },

  /** POST /api/learned-pattern  — create or upsert a pattern */
  async create(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);
    const body = ctx.request.body || {};

    try {
      if (!body.title) {
        return ctx.badRequest('title is required');
      }
      const pattern = await strapi
        .service('api::learned-pattern.learned-pattern')
        .upsertPattern(userId, {
          pattern_type: body.pattern_type,
          title: body.title,
          description: body.description,
          category: body.category,
          conditions: body.conditions,
          meta: body.meta,
          source: body.source,
          severity: body.severity,
          enabled: body.enabled,
          actor: body.actor,
        });
      return { data: pattern };
    } catch (err: any) {
      strapi.log.error('[LearnedPattern] create failed:', err.message);
      return ctx.badRequest(err.message);
    }
  },

  /** PUT /api/learned-pattern/:id — update (enable/disable, severity, meta) */
  async update(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const { id } = ctx.params;
    const body = ctx.request.body || {};

    try {
      const allowed = ['title', 'description', 'category', 'conditions', 'severity', 'enabled', 'meta', 'status', 'pattern_type'];
      const data: any = {};
      for (const key of allowed) {
        if (body[key] !== undefined) data[key] = body[key];
      }
      if (Object.keys(data).length === 0) {
        return ctx.badRequest('No updatable fields provided');
      }
      const pattern = await strapi
        .service('api::learned-pattern.learned-pattern')
        .updatePattern(id, data);
      return { data: pattern };
    } catch (err: any) {
      strapi.log.error('[LearnedPattern] update failed:', err.message);
      return ctx.badRequest(err.message);
    }
  },

  /** DELETE /api/learned-pattern/:id */
  async delete(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const { id } = ctx.params;

    try {
      await strapi.service('api::learned-pattern.learned-pattern').deletePattern(id);
      return { ok: true };
    } catch (err: any) {
      strapi.log.error('[LearnedPattern] delete failed:', err.message);
      return ctx.badRequest(err.message);
    }
  },

  /** DELETE /api/learned-pattern/reset — clear all patterns for the user */
  async reset(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);

    try {
      await strapi.service('api::learned-pattern.learned-pattern').deleteAllPatterns(userId);
      return { ok: true, message: 'Learning memory cleared' };
    } catch (err: any) {
      strapi.log.error('[LearnedPattern] reset failed:', err.message);
      return ctx.badRequest(err.message);
    }
  },

  /** POST /api/learned-pattern/refresh — recompute learning profile + mine patterns from journal */
  async refresh(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);

    try {
      const { refreshPlaybookMemory } = await import('../../../services/learning-engine.js');
      const result = await refreshPlaybookMemory(strapi, userId);
      return { data: result };
    } catch (err: any) {
      strapi.log.error('[LearnedPattern] refresh failed:', err.message);
      return ctx.badRequest(err.message);
    }
  },
});


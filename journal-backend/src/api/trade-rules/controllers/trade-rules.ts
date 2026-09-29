/**
 * Trade Rules controller (user-authored rules on the Discipline page).
 *
 *   GET    /api/trade-rules            → list the user's rules
 *   POST   /api/trade-rules/from-trade → create a rule from a trade ("don't do this again")
 *   PATCH  /api/trade-rules/:id        → enable / disable
 *   DELETE /api/trade-rules/:id        → delete
 *
 * Rules live in the standalone `learned-pattern` collection (pattern_type
 * 'trade_rule'), which the engines already read at entry time. Ownership is enforced
 * in `trade-rules.ts` on every mutation, since the underlying pattern lookup filters
 * by id alone.
 */

import {
  createRuleFromTrade,
  listRules,
  setRuleEnabled,
  deleteRule,
  describeScope,
  RuleScope,
} from '../../../services/trade-rules';

/** Resolve the caller's numeric user id (the JWT may carry a documentId). */
async function resolveCallerId(user: any): Promise<number | undefined> {
  if (typeof user.id === 'number') return user.id;
  if (/^\d+$/.test(String(user.id))) return parseInt(String(user.id), 10);
  const byDocId = await strapi.db
    .query('plugin::users-permissions.user')
    .findOne({ where: { documentId: String(user.id) } });
  return byDocId?.id;
}

/** Shape a stored pattern for the UI (keeps the client free of schema details). */
function toRuleView(rule: any) {
  const scope = (rule?.conditions?.scope || 'setup') as RuleScope;
  return {
    id: rule.id,
    title: rule.title,
    description: rule.description || '',
    scope,
    scopeLabel: describeScope(scope),
    severity: rule.severity === 'block' ? 'block' : 'warning',
    enabled: rule.enabled !== false,
    status: rule.status || 'approved',
    createdAt: rule.createdAt || null,
    lastTriggeredAt: rule.lastTriggeredAt || null,
  };
}

export default {
  /** GET /api/trade-rules */
  async list(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const userId = await resolveCallerId(user);
    if (!userId) return ctx.unauthorized('You must be logged in');

    const rules = await listRules(strapi, userId);
    return { data: rules.map(toRuleView) };
  },

  /**
   * POST /api/trade-rules/from-trade
   * Body: { tradeId: string|number, scope?: 'setup'|'pair'|'pair_direction'|'strategy', severity?: 'block'|'warning' }
   */
  async createFromTrade(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const userId = await resolveCallerId(user);
    if (!userId) return ctx.unauthorized('You must be logged in');

    const { tradeId, scope, severity } = ctx.request.body || {};
    if (tradeId === undefined || tradeId === null || tradeId === '') {
      return ctx.badRequest('Missing required field: tradeId');
    }

    const validScopes: RuleScope[] = ['setup', 'pair', 'pair_direction', 'strategy'];
    if (scope !== undefined && !validScopes.includes(scope)) {
      return ctx.badRequest(`Invalid scope. Expected one of: ${validScopes.join(', ')}`);
    }
    if (severity !== undefined && severity !== 'block' && severity !== 'warning') {
      return ctx.badRequest('Invalid severity. Expected "block" or "warning".');
    }

    // Load the trade and confirm ownership before building a rule from it.
    const where = /^\d+$/.test(String(tradeId))
      ? { id: parseInt(String(tradeId), 10) }
      : { documentId: String(tradeId) };
    const trade = await strapi.db.query('api::trade.trade').findOne({
      where,
      populate: ['owner'],
    });
    if (!trade) return ctx.notFound('Trade not found');

    const ownerId = trade.owner && typeof trade.owner === 'object' ? trade.owner.id : trade.owner;
    if (ownerId !== userId) return ctx.notFound('Trade not found');

    const result = await createRuleFromTrade(strapi, userId, trade, { scope, severity });
    if (!result.ok) {
      // A missing signature is an expected, explainable case — not a server error.
      return ctx.badRequest(result.reason || 'Could not create the rule.');
    }

    return { data: toRuleView(result.pattern) };
  },

  /**
   * PATCH /api/trade-rules/:id
   * Body: { enabled: boolean }
   */
  async update(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const userId = await resolveCallerId(user);
    if (!userId) return ctx.unauthorized('You must be logged in');

    const { enabled } = ctx.request.body || {};
    if (typeof enabled !== 'boolean') {
      return ctx.badRequest('Missing required field: enabled (boolean)');
    }

    const result = await setRuleEnabled(strapi, userId, ctx.params.id, enabled);
    if (!result.ok) return ctx.notFound(result.reason || 'Rule not found');

    return { data: { id: ctx.params.id, enabled } };
  },

  /** DELETE /api/trade-rules/:id */
  async remove(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const userId = await resolveCallerId(user);
    if (!userId) return ctx.unauthorized('You must be logged in');

    const result = await deleteRule(strapi, userId, ctx.params.id);
    if (!result.ok) return ctx.notFound(result.reason || 'Rule not found');

    return { data: { id: ctx.params.id, deleted: true } };
  },
};

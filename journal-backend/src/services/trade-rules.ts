/**
 * User-authored trading rules ("Trade Rules").
 *
 * A rule is a user instruction the engines must respect on FUTURE entries, e.g.
 * "never take this setup again" (created from a closed trade's own signature).
 *
 * Storage reuses the existing `learned-pattern` collection, which was built for
 * exactly this: it already has `pattern_type: 'trade_rule'`, `actor: 'user'`,
 * `source: 'user_feedback'`, `severity`, `enabled` and an approval `status`. The
 * engines already read that store at entry time, so a rule needs no new plumbing to
 * take effect — see `rules-engine.ts` for matching and `learning-engine.ts` for the
 * loss-memory path it sits beside.
 *
 * Rules are PER USER (learned-pattern.user), so each trader's rules only affect
 * their own trades.
 */

import { SetupSignature, signatureKey } from './setup-signature';

/** Which dimension a rule constrains. */
export type RuleScope = 'setup' | 'pair' | 'pair_direction' | 'strategy' | 'session';

/**
 * `block` stops the entry outright; `warn` merely tells the LLM (mirrors the
 * existing anti-pattern severity semantics).
 */
export type RuleSeverity = 'warning' | 'block';

export interface TradeRuleCondition {
  scope: RuleScope;
  /** For scope 'setup': the exact signature key. */
  key?: string;
  /** For scope 'setup': the full signature (so the fuzzy matcher can compare). */
  signature?: SetupSignature;
  /** For pair-scoped rules (normalised, e.g. "XAU/USD" or "GOLD"). */
  pair?: string;
  direction?: 'BUY' | 'SELL';
  strategy?: string;
  /** Session ids from services/trading-sessions.ts (e.g. 'asia'). */
  sessions?: string[];
}

/** Human-readable label for a scope, used in titles and the UI. */
export function describeScope(scope: RuleScope): string {
  switch (scope) {
    case 'setup':
      return 'this exact setup';
    case 'pair':
      return 'this pair';
    case 'pair_direction':
      return 'this pair in this direction';
    case 'strategy':
      return 'this strategy';
    case 'session':
      return 'these sessions';
    default:
      return 'this condition';
  }
}

/**
 * Build the rule condition + a stable title from a trade.
 *
 * The title doubles as the dedup key: `learned-pattern.upsertPattern()` dedupes on
 * (user, title), so re-clicking "don't approve again" on the same trade updates the
 * existing rule instead of piling up duplicates.
 */
export function buildRuleFromTrade(
  trade: any,
  scope: RuleScope = 'setup'
): { title: string; description: string; condition: TradeRuleCondition } | null {
  const snapshot = trade?.setup_snapshot || null;
  const sig: SetupSignature | null =
    snapshot && snapshot.signature && snapshot.signature.paPattern
      ? (snapshot.signature as SetupSignature)
      : null;

  const pair = sig?.pair || snapshot?.pair || trade?.instrument_name || null;
  const direction = (sig?.direction || snapshot?.direction || trade?.direction) as
    | 'BUY'
    | 'SELL'
    | undefined;
  const strategy = sig?.strategy || snapshot?.strategy || trade?.strategy_name || null;

  switch (scope) {
    case 'setup': {
      // Requires a signature: without one there is nothing deterministic to match,
      // and a rule that can never fire is worse than no rule.
      if (!sig) return null;
      const key = signatureKey(sig);
      return {
        title: `Never take this setup again — ${sig.direction} ${sig.paPattern} (${sig.trend}) @ ${sig.pair}`,
        description:
          `Created from trade #${trade?.id ?? '?'} (${sig.pair} ${sig.direction}, ` +
          `${sig.timeframe}). Blocks entries with the identical setup signature.`,
        condition: { scope: 'setup', key, signature: sig },
      };
    }
    case 'pair_direction': {
      if (!pair || !direction) return null;
      return {
        title: `Never trade ${direction} on ${pair}`,
        description: `Created from trade #${trade?.id ?? '?'}. Blocks any future ${direction} entry on ${pair}.`,
        condition: { scope: 'pair_direction', pair: normalisePair(pair), direction },
      };
    }
    case 'pair': {
      if (!pair) return null;
      return {
        title: `Never trade ${pair}`,
        description: `Created from trade #${trade?.id ?? '?'}. Blocks any future entry on ${pair}.`,
        condition: { scope: 'pair', pair: normalisePair(pair) },
      };
    }
    case 'strategy': {
      if (!strategy) return null;
      return {
        title: `Never trade strategy "${strategy}"`,
        description: `Created from trade #${trade?.id ?? '?'}. Blocks entries governed by this strategy.`,
        condition: { scope: 'strategy', strategy },
      };
    }
    default:
      return null;
  }
}

/**
 * Normalise a pair for comparison: "XAU/USD", "xauusd" and "GOLD" should all be
 * comparable to whatever the engines report (they are inconsistent across paths —
 * journal rows use "XAU/USD" while zones use "GOLD").
 */
export function normalisePair(pair: string): string {
  const p = String(pair || '').trim().toUpperCase().replace(/\s+/g, '');
  const aliases: Record<string, string> = {
    GOLD: 'XAU/USD',
    XAUUSD: 'XAU/USD',
    SILVER: 'XAG/USD',
    XAGUSD: 'XAG/USD',
    OIL: 'OIL_CRUDE',
    OIL_CRUDE: 'OIL_CRUDE',
    USOIL: 'OIL_CRUDE',
  };
  return aliases[p] || p;
}

/**
 * Persist a rule for a user.
 *
 * `status: 'approved'` and `source: 'user_feedback'` because the user explicitly
 * authored it (unlike backtest candidates, which start 'pending'). Reuses
 * `upsertPattern`, so clicking the button twice on the same trade updates the
 * existing rule rather than creating a duplicate.
 */
export async function createRuleFromTrade(
  strapi: any,
  userId: number,
  trade: any,
  opts: { scope?: RuleScope; severity?: RuleSeverity } = {}
): Promise<{ ok: boolean; reason?: string; pattern?: any }> {
  const scope = opts.scope || 'setup';
  const severity: RuleSeverity = opts.severity || 'block';

  const built = buildRuleFromTrade(trade, scope);
  if (!built) {
    return {
      ok: false,
      reason:
        scope === 'setup'
          ? 'This trade has no recorded setup signature, so a setup rule cannot be created for it. ' +
            'Rules apply to trades opened after signature capture was deployed.'
          : `Could not build a "${scope}" rule from this trade (missing data).`,
    };
  }

  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const pattern = await svc.upsertPattern(userId, {
      pattern_type: 'trade_rule',
      title: built.title,
      description: built.description,
      category: scope,
      conditions: built.condition,
      meta: {
        tradeId: trade?.id ?? null,
        tradeExternalId: trade?.external_id ?? null,
        createdFrom: 'trade_detail',
        scope,
      },
      source: 'user_feedback',
      severity,
      enabled: true,
      actor: 'user',
      status: 'approved',
    });
    strapi.log.info(`[TradeRules] ✅ Created "${scope}" rule for user ${userId}: ${built.title}`);
    return { ok: true, pattern };
  } catch (err: any) {
    strapi.log.warn(`[TradeRules] Could not create rule for user ${userId}: ${err.message}`);
    return { ok: false, reason: 'Could not save the rule. Please try again.' };
  }
}

/** List a user's rules (newest first). */
export async function listRules(strapi: any, userId: number): Promise<any[]> {
  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const rows = await svc.listPatterns(userId, { patternType: 'trade_rule' });
    return rows || [];
  } catch (err: any) {
    strapi.log.warn(`[TradeRules] Could not list rules for user ${userId}: ${err.message}`);
    return [];
  }
}

/** Enable / disable a rule without deleting it. */
export async function setRuleEnabled(
  strapi: any,
  userId: number,
  ruleId: string | number,
  enabled: boolean
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const rule = await svc.getPattern(strapi, ruleId);
    if (!rule || !(await ruleBelongsTo(strapi, rule, userId))) {
      return { ok: false, reason: 'Rule not found.' };
    }
    await svc.updatePattern(rule.id, { enabled });
    return { ok: true };
  } catch (err: any) {
    strapi.log.warn(`[TradeRules] Could not toggle rule ${ruleId}: ${err.message}`);
    return { ok: false, reason: 'Could not update the rule.' };
  }
}

/** Delete a rule permanently. */
export async function deleteRule(
  strapi: any,
  userId: number,
  ruleId: string | number
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const rule = await svc.getPattern(strapi, ruleId);
    if (!rule || !(await ruleBelongsTo(strapi, rule, userId))) {
      return { ok: false, reason: 'Rule not found.' };
    }
    await svc.deletePattern(rule.id);
    return { ok: true };
  } catch (err: any) {
    strapi.log.warn(`[TradeRules] Could not delete rule ${ruleId}: ${err.message}`);
    return { ok: false, reason: 'Could not delete the rule.' };
  }
}

/**
 * Ownership check for a single pattern row.
 *
 * `getPattern()` filters only by id, so without this a user could toggle or delete
 * another user's rule by guessing an id.
 */
async function ruleBelongsTo(strapi: any, rule: any, userId: number): Promise<boolean> {
  const owner =
    rule.user && typeof rule.user === 'object' ? rule.user.id : rule.user;
  if (owner === userId) return true;

  // `getPattern` may not populate the relation; verify against the DB directly.
  try {
    const row = await strapi.db.query('api::learned-pattern.learned-pattern').findOne({
      where: { id: rule.id },
      populate: ['user'],
    });
    const id = row?.user && typeof row.user === 'object' ? row.user.id : row?.user;
    return id === userId;
  } catch {
    return false;
  }
}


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

import {
  SetupSignature,
  SignatureFeatures,
  detectPattern,
  trendOf,
  signatureKey,
  strategyAgnosticKey,
  compactSignature,
} from './setup-signature';

/** Which dimension a rule constrains. */
export type RuleScope = 'setup' | 'pair' | 'pair_direction' | 'strategy' | 'session';

/**
 * `block` stops the entry outright; `warn` merely tells the LLM (mirrors the
 * existing anti-pattern severity semantics).
 */
export type RuleSeverity = 'warning' | 'block';

export interface TradeRuleCondition {
  scope: RuleScope;
  /** For scope 'setup': the exact signature key (includes the strategy label). */
  key?: string;
  /**
   * For scope 'setup': the strategy-AGNOSTIC key (`pair|direction|paPattern|trend`).
   *
   * A rule created from a manually opened trade has no engine strategy, and a rule
   * created from an engine trade must still bind a setup later opened under a
   * different strategy. Matching on `key` alone silently failed in both cases.
   */
  agnosticKey?: string;
  /** Full (trimmed) signature, so the matcher can compare market features. */
  signature?: SignatureFeatures;
  /** For pair-scoped rules (normalised, e.g. "XAU/USD" or "GOLD"). */
  pair?: string;
  direction?: 'BUY' | 'SELL';
  strategy?: string;
  /** Session ids from services/trading-sessions.ts (e.g. 'asia'). */
  sessions?: string[];
}

/** Human label for a price-action pattern code (used in rule descriptions). */
const PATTERN_LABELS: Record<string, string> = {
  pin_lower: 'a lower-wick rejection (pin) bar',
  pin_upper: 'an upper-wick rejection (pin) bar',
  engulf_bull: 'a bullish engulfing bar',
  engulf_bear: 'a bearish engulfing bar',
  inside_bar: 'an inside bar',
  strong_close_bull: 'a bullish bar closing on its high',
  strong_close_bear: 'a bearish bar closing on its low',
  body_bull: 'a bullish candle',
  body_bear: 'a bearish candle',
  doji: 'a doji',
  none: 'no clear price-action candle',
};

/** Short label for a signature's entry-candle pattern. */
export function describePattern(paPattern?: string): string {
  if (!paPattern) return '';
  return PATTERN_LABELS[paPattern] || paPattern.replace(/_/g, ' ');
}

/**
 * Read the setup signature off a trade, if it has one.
 *
 * Shared by the rule builder and the per-trade chat so both agree on what "this
 * setup" means.
 */
export function signatureOfTrade(trade: any): SetupSignature | null {
  const snapshot = trade?.setup_snapshot || null;
  return snapshot && snapshot.signature && snapshot.signature.paPattern
    ? (snapshot.signature as SetupSignature)
    : null;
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
  const sig: SetupSignature | null = signatureOfTrade(trade);

  const pair = sig?.pair || snapshot?.pair || trade?.instrument_name || null;
  const direction = (sig?.direction || snapshot?.direction || trade?.direction) as
    | 'BUY'
    | 'SELL'
    | undefined;
  const strategy = sig?.strategy || snapshot?.strategy || trade?.strategy_name || null;

  switch (scope) {
    case 'setup': {
      if (sig) {
        const compact = compactSignature(sig)!;
        return {
          title: `Never take this setup again — ${sig.direction} ${sig.paPattern} (${sig.trend}) @ ${sig.pair}`,
          description:
            `Created from trade #${trade?.id ?? '?'} (${sig.pair} ${sig.direction}, ` +
            `${sig.timeframe}). Blocks future entries with the same setup signature.`,
          condition: {
            scope: 'setup',
            key: signatureKey(sig),
            agnosticKey: strategyAgnosticKey(sig),
            signature: compact,
          },
        };
      }

      // No signature: fall back to the market context THIS trade recorded.
      const ctx = contextOfTrade(trade);
      if (!ctx) return null;

      const patternText = describePattern(ctx.paPattern) || 'the same candle context';
      return {
        title: `Never take this setup again — ${ctx.direction} ${ctx.paPattern || 'setup'} @ ${ctx.pair}`,
        description:
          `Created from trade #${trade?.id ?? '?'} (${ctx.pair} ${ctx.direction}). ` +
          `Blocks future ${ctx.direction} entries on ${ctx.pair} whose entry candle is ` +
          `${patternText}${ctx.trend ? ` in a ${ctx.trend} trend` : ''} — the context of that trade.`,
        condition: {
          scope: 'setup',
          agnosticKey: [
            ctx.pair.toUpperCase(),
            ctx.direction,
            ctx.paPattern || '',
            ctx.trend || '',
          ].join('|'),
          signature: {
            ...(strategy ? { strategy } : {}),
            pair: ctx.pair,
            direction: ctx.direction,
            ...(ctx.paPattern ? { paPattern: ctx.paPattern } : {}),
            ...(ctx.trend ? { trend: ctx.trend } : {}),
          },
        } as TradeRuleCondition,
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
 * The trade's own market context, read from the snapshot's recorded entry candles.
 *
 * Used when no signature was recorded (every hand-opened trade): the entry-candle
 * pattern and the coarse trend are derived from the SAME entry window the review AI
 * sees, so a rule can still say "not this context again".
 */
export function contextOfTrade(
  trade: any
): { pair: string; direction: 'BUY' | 'SELL'; paPattern?: string; trend?: string } | null {
  const snapshot = trade?.setup_snapshot || null;
  const pair = snapshot?.pair || trade?.instrument_name || null;
  const rawDirection = String(snapshot?.direction || trade?.direction || '').toUpperCase();
  const direction = rawDirection === 'SELL' ? 'SELL' : rawDirection === 'BUY' ? 'BUY' : null;
  if (!pair || !direction) return null;

  const bars = Array.isArray(snapshot?.entryCandles?.bars) ? snapshot.entryCandles.bars : [];
  const candles = bars
    .map((b: any) => ({
      open: Number(b?.o ?? b?.open),
      high: Number(b?.h ?? b?.high),
      low: Number(b?.l ?? b?.low),
      close: Number(b?.c ?? b?.close),
      volume: Number(b?.v ?? b?.volume) || 0,
    }))
    .filter((c: any) => [c.open, c.high, c.low, c.close].every(Number.isFinite));

  if (candles.length === 0) return { pair, direction };

  return { pair, direction, paPattern: detectPattern(candles), trend: trendOf(candles) };
}

/**
 * Is a rule equivalent to `built` already active for this user?
 *
 * Compared on the rule's own identity (scope + the key/condition it matches), not on
 * the title: the same rule re-generated for another trade of the same setup must read
 * as "already active" instead of being offered again. Falls back to the title for
 * rows whose condition shape is unknown.
 */
export function isRuleActive(
  rules: any[],
  built: { title: string; condition: TradeRuleCondition }
): boolean {
  const target = built.condition;
  return (rules || []).some((r: any) => {
    if (!r || r.enabled === false || r.status === 'rejected') return false;
    const c: any = r.conditions || {};
    if (!c.scope || c.scope !== target.scope) return false;

    if (target.scope === 'setup') {
      const pairs: Array<[string[], string[]]> = [
        [c.key ? [c.key] : [], target.key ? [target.key] : []],
        [c.agnosticKey ? [c.agnosticKey] : [], target.agnosticKey ? [target.agnosticKey] : []],
      ];
      // Same setup when they share their exact key OR their strategy-agnostic key.
      if (pairs.some(([a, b]) => a.length > 0 && b.length > 0 && a[0] === b[0])) return true;
      return r.title === built.title;
    }
    if (target.scope === 'pair') return normalisePair(c.pair) === normalisePair(target.pair || '');
    if (target.scope === 'pair_direction') {
      return (
        normalisePair(c.pair) === normalisePair(target.pair || '') &&
        c.direction === target.direction
      );
    }
    if (target.scope === 'strategy') return c.strategy === target.strategy;
    return r.title === built.title;
  });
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
  opts: {
    scope?: RuleScope;
    severity?: RuleSeverity;
    /** Where the rule came from ('trade_detail' | 'trade_chat'), for provenance. */
    createdFrom?: string;
  } = {}
): Promise<{ ok: boolean; reason?: string; pattern?: any }> {
  const scope = opts.scope || 'setup';
  const severity: RuleSeverity = opts.severity || 'block';

  const built = buildRuleFromTrade(trade, scope);
  if (!built) {
    return {
      ok: false,
      reason:
        scope === 'setup'
          ? 'This trade has no recorded setup context (pair, direction or entry candles), so a setup rule ' +
            'cannot be created for it. A pair rule ("never trade X") is always possible.'
          : `Could not build a "${scope}" rule from this trade (missing data).`,
    };
  }

  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');

    // A WIDER or narrower rule on the same trade changes its title. Without removing
    // the previous one, switching a trade from "this context" to "this whole pair"
    // would leave BOTH rules active and over-restrict the account.
    try {
      const sameTrade = (await svc.listPatterns(userId, { patternType: 'trade_rule' })).filter(
        (r: any) => r?.meta?.tradeId != null && r.meta.tradeId === (trade?.id ?? null)
      );
      for (const stale of sameTrade) {
        if (stale?.title !== built.title) await svc.deletePattern(stale.id);
      }
    } catch {
      /* non-critical — the new rule is still created below */
    }

    const pattern = await svc.upsertPattern(userId, {
      pattern_type: 'trade_rule',
      title: built.title,
      description: built.description,
      category: scope,
      conditions: built.condition,
      meta: {
        tradeId: trade?.id ?? null,
        tradeExternalId: trade?.external_id ?? null,
        createdFrom: opts.createdFrom || 'trade_detail',
        scope,
        setup: (built.condition as TradeRuleCondition).signature || null,
      },
      source: 'user_feedback',
      severity,
      // Re-creating a rule must turn it back ON: `upsertPattern()` reuses an existing
      // row for the same title, and a rule the user had disabled would otherwise stay
      // silently inactive right after they asked for it again.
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


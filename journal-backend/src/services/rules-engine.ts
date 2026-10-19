/**
 * Rules engine — match a live entry candidate against the user's Trade Rules.
 *
 * Sits beside `learning-engine.checkLostTradeMemory()` and is called at the same
 * points (Auto-Trader and Price Engine, before an order is placed). The difference:
 * the loss memory is derived by the AI from losing trades, while these rules are
 * authored BY THE USER and are authoritative.
 *
 * Deterministic and cheap: one DB read of the user's rules plus in-memory matching.
 * No LLM, no HTTP. On any error it degrades to "no match" so live trading is never
 * disrupted by a rules failure.
 */

import { SetupSignature, signatureKey, strategyAgnosticKey, compactSignature, signaturesResemble } from './setup-signature';
import { normalisePair, TradeRuleCondition, RuleScope } from './trade-rules';
import { getTradingSession, isTimeInSession } from './trading-sessions';

export interface RuleMatch {
  /** True when a rule matched the candidate. */
  matched: boolean;
  /** 'block' stops the entry; 'warning' only informs the LLM. */
  severity?: 'warning' | 'block';
  /** The matched rule's title (for logs / the UI). */
  title?: string;
  /** Why it matched, phrased for a human. */
  reason?: string;
  /** The matched rule id, so the caller can record a trigger. */
  ruleId?: string | number;
  /** The rule's scope, for logging. */
  scope?: RuleScope;
}

export interface LiveCandidate {
  pair: string;
  direction: 'BUY' | 'SELL';
  strategy?: string | null;
  /** The live setup signature, when the caller could build one. */
  signature?: SetupSignature | null;
  /** Time to evaluate session-scoped rules against (defaults to now). */
  now?: Date;
}

const NO_MATCH: RuleMatch = { matched: false };

/**
 * Find the strongest matching rule for a live candidate.
 *
 * Precedence: a `block` rule always beats a `warning` one, and a more specific
 * scope beats a broader one. Returns the first block found, otherwise the best
 * warning.
 */
export async function checkTradeRules(
  strapi: any,
  userId: number,
  candidate: LiveCandidate
): Promise<RuleMatch> {
  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const rules = await svc.listPatterns(userId, { patternType: 'trade_rule' });
    const active = (rules || []).filter(
      (r: any) => r?.enabled !== false && r?.status !== 'rejected'
    );
    if (active.length === 0) return NO_MATCH;

    // Most specific first so a narrow rule is reported over a broad one.
    const ordered = [...active].sort(
      (a, b) => scopeWeight(b?.conditions?.scope) - scopeWeight(a?.conditions?.scope)
    );

    let bestWarning: RuleMatch | undefined;

    for (const rule of ordered) {
      const condition: TradeRuleCondition | undefined = rule?.conditions;
      if (!condition || !condition.scope) continue;

      const reason = matchRule(condition, candidate);
      if (!reason) continue;

      const match: RuleMatch = {
        matched: true,
        severity: rule.severity === 'block' ? 'block' : 'warning',
        title: rule.title,
        reason,
        ruleId: rule.id,
        scope: condition.scope,
      };

      // A user-authored block is authoritative: stop at the first one.
      if (match.severity === 'block') return match;

      if (!bestWarning) bestWarning = match;
    }

    return bestWarning || NO_MATCH;
  } catch (err: any) {
    strapi?.log?.warn(`[RulesEngine] ⚠️ checkTradeRules skipped: ${err.message}`);
    return NO_MATCH;
  }
}

/** Higher = more specific. Used only for deterministic ordering of matches. */
function scopeWeight(scope: RuleScope | undefined): number {
  switch (scope) {
    case 'setup':
      return 5;
    case 'pair_direction':
      return 4;
    case 'strategy':
      return 3;
    case 'session':
      return 2;
    case 'pair':
      return 1;
    default:
      return 0;
  }
}

/**
 * Does this rule condition match the candidate? Returns a human-readable reason
 * when it does, or null when it does not.
 */
function matchRule(condition: TradeRuleCondition, candidate: LiveCandidate): string | null {
  switch (condition.scope) {
    case 'setup': {
      // A setup rule can be matched two ways:
      //   1. `key`            — the exact signature key (includes the strategy label);
      //   2. `agnosticKey`    — pair|direction|paPattern|trend, ignoring the strategy.
      // The second form is what makes rules created from MANUALLY opened trades (no
      // engine strategy) actually fire, and what binds a setup opened later under a
      // different strategy label. Both are then confirmed by comparing the recorded
      // feature set against the live signature, so a rule only stops what it describes.
      const hasKeys = !!condition.key || !!condition.agnosticKey;
      if (!hasKeys) return null;

      const sig = candidate.signature;
      if (!sig) {
        // Session/pair rules need no signature; a setup rule cannot be evaluated
        // without one. Never block blind.
        return null;
      }

      const liveKey = signatureKey(sig);
      const liveAgnostic = strategyAgnosticKey(sig);

      const exactHit = !!condition.key && condition.key === liveKey;
      const agnosticHit = !!condition.agnosticKey && condition.agnosticKey === liveAgnostic;
      if (!exactHit && !agnosticHit) return null;

      // The agnostic path alone must also resemble what the rule recorded, so a rule
      // built from "BUY pin_lower in a neutral trend" does not stop an unrelated BUY
      // that merely shares the pair and direction.
      if (!exactHit) {
        const recorded = condition.signature;
        if (recorded && !signaturesResemble(recorded, compactSignature(sig))) return null;
      }

      return `this exact setup is on your "never take again" list`;
    }

    case 'pair': {
      if (!condition.pair) return null;
      if (normalisePair(candidate.pair) !== normalisePair(condition.pair)) return null;
      return `${candidate.direction} on ${condition.pair} is on your "never trade" list`;
    }

    case 'pair_direction': {
      if (!condition.pair || !condition.direction) return null;
      if (normalisePair(candidate.pair) !== normalisePair(condition.pair)) return null;
      if (candidate.direction !== condition.direction) return null;
      return `${condition.direction} on ${condition.pair} is on your "never trade" list`;
    }

    case 'strategy': {
      if (!condition.strategy || !candidate.strategy) return null;
      if (String(candidate.strategy).trim() !== String(condition.strategy).trim()) return null;
      return `strategy "${condition.strategy}" is on your "never trade" list`;
    }

    case 'session': {
      if (!Array.isArray(condition.sessions) || condition.sessions.length === 0) return null;
      const now = candidate.now || new Date();
      const nowMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
      const hit = condition.sessions.find((id) => {
        const session = getTradingSession(id);
        return session ? isTimeInSession(session, nowMinutes) : false;
      });
      if (!hit) return null;
      const session = getTradingSession(hit);
      return `trading is disabled during the ${session?.label || hit} session`;
    }

    default:
      return null;
  }
}

/**
 * Record that a rule actually fired (updates `lastTriggeredAt`). Fire-and-forget:
 * a failure here must never affect the trade decision.
 */
export async function recordRuleTrigger(strapi: any, ruleId: string | number): Promise<void> {
  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    await svc.recordTrigger(ruleId);
  } catch {
    /* non-critical */
  }
}


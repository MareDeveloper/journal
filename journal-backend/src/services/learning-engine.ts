/**
 * Learning Engine (losses-only, silent)
 *
 * A deliberately small slice of the old Learning Engine that learns ONLY from
 * LOST trades so Node and the LLM stop repeating the same mistake:
 *
 *   - ingestLostTrade(): on a losing close, stores the setup's MATH (the
 *     pre-entry `SetupSignature`) and the AI review's `mistakes` text as an
 *     auto-approved, silent `anti_pattern` (severity 'warning' — never blocks).
 *   - checkLostTradeMemory(): at entry time, compares a live candidate signature
 *     against those stored losing setups. An EXACT match (same signature key)
 *     means "skip this entry — the identical setup already lost". A merely
 *     SIMILAR match only warns the LLM (past `mistakes` injected into its prompt)
 *     and never hard-blocks the system.
 *
 * Design: NO new HTTP / LLM calls. Ingest is a single DB upsert (the AI review
 * already ran); matching is one DB read + an in-memory signature comparison.
 * Everything is silent — no UI, no user approval, no Playbook.
 */

import { SetupSignature, signatureKey } from './setup-signature';

/** Max losing setups retained per user (oldest are evicted as new ones land). */
const MAX_LOST_SETUPS_PER_USER = 50;

/** Fuzzy similarity bar for "this resembles a past loss" (0..1). */
const SOFT_SIMILARITY_MIN = 0.9;

export interface LostSetupMatch {
  /** True when the candidate matches a stored losing setup. */
  matched: boolean;
  /**
   * True when the match is IDENTICAL (same coarse signature key). Callers skip
   * the entry on an exact match. A false-but-matched result is a softer "similar"
   * signal that must NOT skip — it only trims confidence / warns the LLM.
   */
  exact?: boolean;
  /** Human-readable title of the matched losing setup. */
  title?: string;
  /** The AI review's `mistakes` text recorded for that losing setup. */
  mistakes?: string;
  /** Similarity score (0..1) of the best match. */
  score?: number;
  /** The full matched pattern record. */
  pattern?: any;
}

/**
 * Learn from a LOST trade. Silent and auto-approved (no user approval, no UI).
 *
 * Reads the trade's `setup_snapshot.signature` (the MATH for Node) and the AI
 * review's `mistakes` text (the TEXT for the LLM) and stores them as an
 * `anti_pattern` (severity 'warning'). Repeated losses on the same signature key
 * bump a counter instead of creating duplicate rows. Winning trades are ignored.
 */
export async function ingestLostTrade(
  strapi: any,
  userId: number,
  trade: any,
  mistakesText?: string
): Promise<void> {
  try {
    const pnl = Number(trade?.profit_loss ?? 0);
    // Only learn from real losses.
    if (!(pnl < 0)) return;

    // The MATH for Node: the pre-entry signature captured at entry.
    const snapshot = trade?.setup_snapshot || null;
    const sig: SetupSignature | null =
      snapshot && snapshot.signature && snapshot.signature.paPattern
        ? (snapshot.signature as SetupSignature)
        : null;
    if (!sig) return;

    // The TEXT for the LLM: the AI review's mistakes (fallback to trade.mistakes).
    const mistakes = String(mistakesText ?? trade?.mistakes ?? '').trim();

    const key = signatureKey(sig);
    const svc = strapi.service('api::learned-pattern.learned-pattern');

    // Deduplicate by signature key: reuse an existing losing-setup record for the
    // same setup (bump its count) instead of creating a new row every loss.
    const existing = await svc.listPatterns(userId, { patternType: 'anti_pattern' });
    const prior = (existing || []).find(
      (p: any) => Array.isArray(p?.conditions?.keys) && p.conditions.keys.includes(key)
    );

    if (prior) {
      await svc.updatePattern(prior.id, {
        meta: {
          ...(prior.meta || {}),
          mistakes: mistakes || prior.meta?.mistakes || '',
          count: (prior.meta?.count || 1) + 1,
          lastOutcomeAt: new Date().toISOString(),
          profitLoss: pnl,
        },
      });
      strapi.log.info(
        `[LearningEngine] 🔁 Repeated loss for setup ${key} (count ${(prior.meta?.count || 1) + 1})`
      );
      return;
    }

    await svc.upsertPattern(userId, {
      pattern_type: 'anti_pattern',
      // Title encodes the SAME fields as signatureKey (strategy|pair|direction|
      // paPattern|trend) so `upsertPattern`'s title-based dedup can never merge
      // two DISTINCT losing setups into one record and lose a key.
      title: `Losing setup: ${sig.strategy} ${sig.direction} ${sig.paPattern} (${sig.trend}) @ ${sig.pair}`,
      description:
        `Lost on ${sig.direction} ${sig.paPattern} (${sig.trend} trend) at ${sig.pair} ${sig.timeframe}. ` +
        (mistakes ? `Mistakes: ${mistakes}` : 'Learn and avoid.'),
      category: 'loss',
      conditions: {
        signatureType: 'anti_entry',
        signatures: [sig],
        keys: [key],
      },
      meta: {
        source: 'ai_review_extract',
        pair: sig.pair,
        timeframe: sig.timeframe,
        direction: sig.direction,
        paPattern: sig.paPattern,
        trend: sig.trend,
        mistakes,
        count: 1,
        profitLoss: pnl,
        key,
      },
      source: 'ai_review_extract',
      severity: 'warning', // never auto-block — a loss memory is a caution, not a gate
      enabled: true,       // silent + active
      actor: 'ai',
      status: 'approved',  // silent: no user approval workflow
    });
    strapi.log.info(
      `[LearningEngine] 🧠 Learned losing setup ${key} (never blocks — warns the LLM).`
    );

    await enforceLostSetupCap(strapi, svc, userId);
  } catch (err: any) {
    strapi.log.warn(`[LearningEngine] ⚠️ ingestLostTrade skipped: ${err.message}`);
  }
}

/**
 * Check a live candidate signature against the user's stored losing setups.
 *
 * Deterministic + in-memory: exact coarse-key match first, then a fuzzy
 * signature-similarity scan. Never calls the LLM and never performs an HTTP
 * request. On any error it degrades to "no match" so live trading is unaffected.
 */
export async function checkLostTradeMemory(
  strapi: any,
  userId: number,
  signature: SetupSignature
): Promise<LostSetupMatch> {
  const none: LostSetupMatch = { matched: false };
  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const patterns = await svc.listPatterns(userId, { patternType: 'anti_pattern' });
    const losses = (patterns || []).filter(
      (p: any) => p?.enabled !== false && p?.status === 'approved' && p?.category === 'loss'
    );
    if (losses.length === 0) return none;

    const key = signatureKey(signature);

    // 1. Exact coarse-key match (cheapest, deterministic) → identical setup.
    const exact = losses.find(
      (p: any) => Array.isArray(p?.conditions?.keys) && p.conditions.keys.includes(key)
    );
    if (exact) {
      return {
        matched: true,
        exact: true,
        title: exact.title,
        mistakes: exact?.meta?.mistakes || '',
        score: 1,
        pattern: exact,
      };
    }

    // 2. Fuzzy signature similarity (same pattern/direction, possibly a different
    //    strategy label). Warn-only, so a moderately high bar is fine.
    let best: any = null;
    let bestScore = 0;
    for (const p of losses) {
      for (const s of (p?.conditions?.signatures || [])) {
        const score = softSignatureSimilarity(s, signature);
        if (score > bestScore) {
          bestScore = score;
          best = p;
        }
      }
    }
    if (best && bestScore >= SOFT_SIMILARITY_MIN) {
      return {
        matched: true,
        exact: false,
        title: best.title,
        mistakes: best?.meta?.mistakes || '',
        score: bestScore,
        pattern: best,
      };
    }
  } catch (err: any) {
    strapi.log.warn(`[LearningEngine] ⚠️ checkLostTradeMemory skipped: ${err.message}`);
  }
  return none;
}

/** Keep the user's losing-setup memory bounded (drop the oldest beyond the cap). */
async function enforceLostSetupCap(strapi: any, svc: any, userId: number): Promise<void> {
  try {
    const all = await svc.listPatterns(userId, { patternType: 'anti_pattern' });
    const losses = (all || []).filter((p: any) => p?.category === 'loss');
    if (losses.length <= MAX_LOST_SETUPS_PER_USER) return;
    // listPatterns sorts newest-first → drop everything past the cap.
    const stale = losses.slice(MAX_LOST_SETUPS_PER_USER);
    for (const p of stale) {
      try {
        await svc.deletePattern(p.id);
      } catch {
        /* soft-degrade */
      }
    }
  } catch {
    /* soft-degrade */
  }
}

/** Coarse similarity between two signatures (0..1) for the deterministic pre-match. */
function softSignatureSimilarity(a: any, b: SetupSignature): number {
  const fields: Array<['direction' | 'paPattern' | 'trend', number]> = [
    ['direction', 0.4],
    ['paPattern', 0.35],
    ['trend', 0.25],
  ];
  let score = 0;
  for (const [f, w] of fields) {
    if (a?.[f] && a[f] === (b as any)[f]) score += w;
  }
  // Volume / ATR closeness bonus.
  if (a?.volumeRatio && b.volumeRatio) {
    const dv = Math.abs(a.volumeRatio - b.volumeRatio);
    if (dv <= 0.3) score += 0.08;
    else if (dv <= 1.0) score += 0.04;
  }
  if (a?.atrPercent && b.atrPercent) {
    const d = Math.abs(a.atrPercent - b.atrPercent);
    if (d <= 0.15) score += 0.07;
    else if (d <= 0.5) score += 0.03;
  }
  return Math.min(1, score);
}

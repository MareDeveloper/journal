/**
 * Learning Engine (orchestrator)
 *
 * The "brain" of the learning system. Coordinates:
 *   - refreshPlaybookMemory(): recompute the user's learning_profile (estimated
 *     win rate, top recurring mistake, per-session P&amp;L, learning_summary) and
 *     mine journal trades into learned-pattern records (winning setups / anti-patterns).
 *   - getPreTradeMemoryCheck(): produce a memory verdict for a proposed setup,
 *     consumed by node-decision / price-engine / auto-trader / agent.
 *
 * All persistence reuses the `learned-pattern` API (and user JSON extensions).
 */

import { minePatternsFromTrades } from './pattern-miner';
import {
  SetupSignature,
  buildSetupSignature,
  signatureKey,
} from './setup-signature';

export type MemoryVerdict =
  | 'unrelated'            // proceed as normal
  | 'matches_winning'      // known winning setup → boost
  | 'matches_block_anti'   // known anti-pattern → hard block
  | 'matches_warning_anti' // anti-pattern → gray-zone LLM with warning
  | 'news_high_impact'     // high-impact news event near entry → defensive
  | 'streak_warning';      // on a losing streak past historical threshold

export interface MemoryCheckResult {
  verdict: MemoryVerdict;
  matchedPattern?: any;
  reasons: string[];
  boost?: number;                    // only for matches_winning
  blocked?: boolean;                 // true for hard blocks
  suggested?: string;                // human-readable guidance text
}

export interface PreTradeInput {
  pair: string;
  timeframe: string;
  direction?: 'BUY' | 'SELL' | null;
  strategyName?: string;
  style?: string;
  atr?: number;
  confidence?: number;
}

/**
 * Refresh the user's learning profile + patterns from real journal trades.
 * Idempotent. Call on demand (UI "Refresh my learning profile") or after trade close.
 */
export async function refreshPlaybookMemory(strapi: any, userId: number): Promise<any> {
  // =====================================================================
  // [LEARNING ENGINE DISABLED]
  // Learning Engine je u potpunosti iskljucen od strane vlasnika. Ovu funkciju
  // su ranije pokretali trade-sync (nakon zatvorenog trejda) i learned-pattern
  // kontroler ("Refresh my learning profile") da ponovo min-zuju pattern-e i
  // obnove learning_profile. Sada odmah izlazimo - NISTA se ne min-zuje niti
  // upisuje. Za ponovno ukljucivanje: ukloni sledeci rani `return`.
  // =====================================================================
  return { skipped: true, reason: 'Learning Engine disabled (refreshPlaybookMemory)' };

  // ORIGINALNA LOGIKA (ne izvrsava se dok je rani return iznad aktivan):
  // 1. Load closed trades for the user (winners/losers only, not open).
  const trades = await loadClosedTrades(strapi, userId);

  // 2. Aggregate stats.
  const closed = trades.filter((t: any) => typeof t.profit_loss === 'number');
  const wins = closed.filter((t: any) => t.profit_loss > 0);
  const losses = closed.filter((t: any) => t.profit_loss < 0);
  const estimatedWinRate = closed.length > 0 ? wins.length / closed.length : 0;

  const avgR = closed.length > 0
    ? closed.reduce((s: number, t: any) => s + (t.r_multiple || 0), 0) / closed.length
    : 0;

  // Per-session P&L (approx: hour of entry_time → session bucket).
  const sessionPnl = sessionBreakdown(closed);

  // 3. Mine patterns.
  const { winningSetups, antiPatterns } = minePatternsFromTrades(closed);

  // 4. Persist patterns using the learned-pattern service.
  const svc = strapi.service('api::learned-pattern.learned-pattern');
  for (const p of winningSetups) {
    await svc.upsertPattern(userId, {
      pattern_type: p.patternType,
      title: p.title,
      description: p.description,
      category: p.category,
      conditions: p.conditions,
      meta: p.meta,
      source: p.source || 'historical',
      // Fine-grained setup-level candidates need user review before they can
      // gate anything; broad, well-supported strategies are auto-approved only
      // when the miner did NOT flag them as requiringApproval.
      status: p.requiresApproval ? 'pending' : undefined,
      actor: 'ai',
    });
  }
  for (const p of antiPatterns) {
    await svc.upsertPattern(userId, {
      pattern_type: 'anti_pattern',
      title: p.title,
      description: p.description,
      category: p.category,
      conditions: p.conditions,
      meta: p.meta,
      source: p.source || 'historical',
      severity: p.severity,
      status: p.requiresApproval ? 'pending' : undefined,
      actor: 'ai',
    });
  }

  // 5. Determine the top recurring mistake (for the profile).
  const topMistake = antiPatterns
    .filter((p: any) => p.category === 'behavioral')
    .sort((a: any, b: any) => (b.meta?.count || 0) - (a.meta?.count || 0))[0];

  // 6. Build the learning profile JSON and persist on the user.
  const learningProfile = {
    estimatedWinRate: round(estimatedWinRate, 3),
    historicalAvgR: round(avgR, 2),
    sampleSize: closed.length,
    sessionPnl,
    topRecurringMistake: topMistake?.title?.replace('Recurring mistake: ', '') || null,
    lastUpdated: Date.now(),
    learningSummary: buildLearningSummary({ estimatedWinRate, avgR, antiPatterns }),
  };

  await strapi.db.query('plugin::users-permissions.user').update({
    where: { id: userId },
    data: { learning_profile: learningProfile },
  });

  return {
    profile: learningProfile,
    winningSetups: winningSetups.length,
    antiPatterns: antiPatterns.length,
  };
}

// In-memory throttle map: userId -> last full refresh timestamp (ms).
const refreshThrottle = new Map<number, number>();
const DEFAULT_REFRESH_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Throttled wrapper around refreshPlaybookMemory for the trade-sync path.
 *
 * `refreshPlaybookMemory` is DB-only (no LLM), but scanning all closed trades
 * and re-mined patterns on every sync could still be heavy. This coalesces
 * refreshes so a user's profile/patterns are updated at most once per interval
 * (default 10 minutes), regardless of how many trades closed in a batch.
 *
 * @returns result if a refresh ran, or `{ skipped: true, reason }` if throttled.
 */
export async function refreshPlaybookMemoryThrottled(
  strapi: any,
  userId: number,
  opts: { minIntervalMs?: number; force?: boolean } = {}
): Promise<any> {
  // =====================================================================
  // [LEARNING ENGINE DISABLED] - refreshPlaybookMemoryThrottled ne radi nista.
  // Za ponovno ukljucivanje: ukloni sledeci rani `return`.
  // =====================================================================
  return { skipped: true, reason: 'Learning Engine disabled (refreshPlaybookMemoryThrottled)' };

  const interval = opts.minIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
  const now = Date.now();
  const last = refreshThrottle.get(userId) || 0;

  if (!opts.force && now - last < interval) {
    return { skipped: true, reason: 'refresh throttled (recent run)' };
  }

  refreshThrottle.set(userId, now);
  try {
    return await refreshPlaybookMemory(strapi, userId);
  } catch (err: any) {
    strapi?.log?.warn?.(`[LearningEngine] Refresh failed for user ${userId}: ${err.message}`);
    return { skipped: true, reason: 'refresh error' };
  }
}

/**
 * Memory check for a proposed setup. Returns a verdict + supporting details.
 * The caller (node-decision / price-engine / auto-trader / agent) decides how
 * strongly to react based on verdict & blocked flags.
 */
export async function getPreTradeMemoryCheck(
  strapi: any,
  userId: number,
  input: PreTradeInput,
  opts?: { currentLossStreak?: number }
): Promise<MemoryCheckResult> {
  // =====================================================================
  // [LEARNING ENGINE DISABLED] - getPreTradeMemoryCheck ne vraca nikakvu
  // memoriju/blokadu. Ranije je price-engine / auto-trader / agent koristio
  // ovu funkciju da blokira/pojaca ulaz na osnovu Playbook-a i anti-pattern-a.
  // Sada uvek vracamo benignu 'unrelated' presudu, pa se ulazak u trejd ne
  // gating-uje iz memory-ja. News Guard je ipak zaseban i ostaje aktivan.
  // Za ponovno ukljucivanje: ukloni sledeci rani `return`.
  // =====================================================================
  return { verdict: 'unrelated', reasons: [], suggested: 'Learning Engine disabled - proceed with normal flow.' };

  const reasons: string[] = [];

  const [patterns, prof] = await Promise.all([
    strapi.service('api::learned-pattern.learned-pattern').listPatterns(userId, { enabled: true }),
    loadLearningProfile(strapi, userId),
  ]);

  const strategyLower = (input.strategyName || '').toLowerCase();

  // 1. Blocking anti-pattern match (strategy-level).
  const blockAnti = patterns.find(
    (p: any) =>
      p.pattern_type === 'anti_pattern' &&
      p.enabled &&
      p.severity === 'block' &&
      matchesCondition(p, input, strategyLower)
  );
  if (blockAnti) {
    reasons.push(`BLOCK: your learning memory says "${blockAnti.title}" — you showed negative expectancy here.`);
    return { verdict: 'matches_block_anti', matchedPattern: blockAnti, reasons, blocked: true, suggested: 'Do not enter. This setup matches a recorded anti-pattern.' };
  }

  // 2. Warning anti-pattern match → gray zone with injected warning.
  const warnAnti = patterns.find(
    (p: any) =>
      p.pattern_type === 'anti_pattern' &&
      p.enabled &&
      p.severity !== 'block' &&
      matchesCondition(p, input, strategyLower)
  );
  if (warnAnti) {
    reasons.push(`WARN: "${warnAnti.title}" — be cautious, you've struggled here historically.`);
    return { verdict: 'matches_warning_anti', matchedPattern: warnAnti, reasons, suggested: 'Send to LLM for extra scrutiny with the anti-pattern warning.' };
  }

  // 3. Winning setup match → boost confidence a little (only if otherwise viable).
  const winner = patterns.find(
    (p: any) =>
      p.pattern_type === 'winning_setup' &&
      p.enabled &&
      matchesCondition(p, input, strategyLower)
  );
  if (winner) {
    reasons.push(`Playbook: "${winner.title}" — you've been consistently profitable here.`);
    return { verdict: 'matches_winning', matchedPattern: winner, reasons, boost: 0.05, suggested: 'Recognized winning setup; continue with normal hard filters.' };
  }

  // 4. Streak warning (losing streak beyond historical threshold).
  if (prof?.historicalAvgR && opts?.currentLossStreak && opts.currentLossStreak >= 3 && prof.historicalAvgR < 0) {
    reasons.push(`STREAK: on a ${opts.currentLossStreak}-loss streak and your historical avg R is negative. Consider pausing.`);
    return { verdict: 'streak_warning', reasons, suggested: 'Force gray-zone review and suggest stopping for today.' };
  }

  // 5. News high-impact (checked by news-filter in caller; placeholder here).
  //    news-filter.populateNewsVerdict() is called separately by callers that
  //    have pair+news access; this engine merges it if provided.
  if (opts && (opts as any).newsVerdict) {
    reasons.push('HIGH-IMPACT NEWS near entry.');
    return { verdict: 'news_high_impact', reasons, blocked: true, suggested: 'Suspend auto-execution around the news event.' };
  }

  return { verdict: 'unrelated', reasons, suggested: 'Proceed with normal flow.' };
}

// ================================================================
// HELPERS
// ================================================================

function matchesCondition(p: any, input: PreTradeInput, strategyLower: string): boolean {
  const cond = p.conditions || {};
  if (cond.strategyName) {
    return (cond.strategyName as string).toLowerCase() === strategyLower;
  }
  if (cond.mistake) return false; // behavioral mistakes don't match by structure
  if (cond.pair) {
    return (cond.pair as string).toLowerCase() === (input.pair || '').toLowerCase();
  }
  return false;
}

async function loadClosedTrades(strapi: any, userId: number): Promise<any[]> {
  try {
    const rows = await strapi.db.query('api::trade.trade').findMany({
      where: {
        owner: userId,
        exit_time: { $notNull: true },
      },
      limit: 2000,
    });
    return rows || [];
  } catch {
    return [];
  }
}

async function loadLearningProfile(strapi: any, userId: number): Promise<any | null> {
  try {
    const u = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
      select: ['learning_profile'],
    });
    return u?.learning_profile || null;
  } catch {
    return null;
  }
}

function sessionBreakdown(trades: any[]): Record<string, number> {
  const buckets: Record<string, number> = { london: 0, new_york: 0, asia: 0, other: 0 };
  for (const t of trades) {
    const h = t.entry_time ? new Date(t.entry_time).getUTCHours() : 0;
    const b = hourToSession(h);
    buckets[b] = (buckets[b] || 0) + (t.profit_loss || 0);
  }
  return buckets;
}

function hourToSession(utcHour: number): string {
  if (utcHour >= 7 && utcHour < 16) return 'london';
  if (utcHour >= 13 && utcHour < 21) return 'new_york';
  if (utcHour >= 0 && utcHour < 7) return 'asia';
  return 'other';
}

function round(n: number, dp: number): number {
  const m = Math.pow(10, dp);
  return Math.round(n * m) / m;
}

function buildLearningSummary(args: { estimatedWinRate: number; avgR: number; antiPatterns: any[] }): string {
  const wr = (args.estimatedWinRate * 100).toFixed(0);
  const parts = [`Your historical win rate is ${wr}% with an average R of ${args.avgR.toFixed(2)}.`];
  const blockCount = args.antiPatterns.filter((p: any) => p.severity === 'block').length;
  if (blockCount > 0) parts.push(`${blockCount} blocking anti-pattern(s) are recorded.`);
  return parts.join(' ');
}

// ================================================================
// C4 — INGEST LIVE OUTCOME INTO MEMORY (pending, requires approval)
// ================================================================

/**
 * Learn from a REAL closed live trade. Reads the trade's setup_snapshot
 * (entry/SL/TP + optional pre-entry signature captured by C5 at entry), decides
 * win/lose from the closed trade's P&L / r_multiple, and writes a PENDING
 * winner/anti pattern for the user to approve. Never auto-approved.
 */
export async function ingestLiveOutcome(
  strapi: any,
  userId: number,
  trade: any
): Promise<void> {
  // =====================================================================
  // [LEARNING ENGINE DISABLED] - ingestLiveOutcome ne upisuje trading pattern-e.
  // Ranije je trade-sync pozivao ovu funkciju nakon zatvorenog realnog trejda
  // da bi sacuvao winning/losing setup kao PENDING pattern za odobravanje.
  // Sada odmah izlazimo, pa se pattern-i nakon trejda NE cuvaju.
  // Za ponovno ukljucivanje: ukloni sledeci rani `return`.
  // =====================================================================
  return;

  try {
    const snapshot = trade?.setup_snapshot;
    if (!snapshot) return;

    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const strategy = snapshot.strategyName || trade.strategy_name || 'Unknown';
    const pair = snapshot.pair || trade.instrument_name || 'Unknown';
    const timeframe = snapshot.timeframe || trade.timeframe || '';

    // Determine win/lose from P&L or R multiple.
    const pnl = trade.profit_loss ?? 0;
    const rm = trade.r_multiple ?? (pnl > 0 ? 1 : pnl < 0 ? -1 : 0);
    const isWin = pnl > 0 || rm > 0;
    const outcome = isWin ? 'win' : pnl === 0 ? 'be' : 'loss';

    // Build a signature. If the pre-entry signature was captured (C5) use it;
    // otherwise reconstruct a minimal one from the snapshot's decided levels.
    let sig: SetupSignature;
    if (snapshot.signature && snapshot.signature.paPattern) {
      sig = snapshot.signature as SetupSignature;
    } else {
      sig = {
        strategy,
        pair,
        timeframe,
        direction: (snapshot.direction as 'BUY' | 'SELL') || 'BUY',
        lookbackBars: snapshot.lookbackBars || 0,
        paPattern: snapshot.patternType || 'live',
        volumeRatio: snapshot.volumeRatio ?? 1,
        atrPercent: snapshot.atrPercent ?? 0,
        trend: snapshot.trend || 'neutral',
        entry: snapshot.entryPrice || 0,
        stopLoss: snapshot.stopLoss || 0,
        takeProfit: snapshot.takeProfit || 0,
        riskReward: snapshot.riskReward || 0,
        note: `live ${outcome} ${new Date(trade.entry_time || Date.now()).toISOString()}`,
      };
    }

    const reason =
      isWin
        ? `Live WIN (${
            rm >= 0 ? '+' : ''
          }${rm.toFixed(2)}R): ${sig.direction} on ${sig.paPattern}, ${sig.trend} trend, vol ${sig.volumeRatio}x, ATR ${sig.atrPercent}%, RR 1:${sig.riskReward}. Pending approval.`
        : `Live ${outcome.toUpperCase()} (${
            rm >= 0 ? '+' : ''
          }${rm.toFixed(2)}R): ${sig.direction} on ${sig.paPattern}. Learn and avoid. Pending approval.`;

    const key = signatureKey(sig);

    await svc.upsertPattern(userId, {
      pattern_type: isWin ? 'winning_setup' : 'anti_pattern',
      title: isWin
        ? `Live winning setup: ${strategy}`
        : `Live losing setup: ${strategy}`,
      description: reason,
      category: 'live',
      conditions: {
        signatureType: isWin ? 'entry' : 'anti_entry',
        signatures: [sig],
        keys: [key],
      },
      meta: {
        source: 'live',
        pair,
        timeframe,
        outcome,
        rMultiple: rm,
        profitLoss: pnl,
        signature: sig,
        key,
        reason,
      },
      source: 'ai_review_extract',
      // ⚡ TUNED (Learning Engine): Auto-ingestovani gubitni trejd kreira anti-pattern
      // kao 'warning' (a NE 'block'). Razlog: LE mora da UČI od realnih trejdova i da ih
      // sugeriše LLM-u, ali ne sme automatski da HARD-BLOKIRA buduće ulaze samo zato
      // što je jedan realan trejd ispao gubitkom. Ako korisnik u Playbook-u baš želi
      // da neki tip setup-a zauvek blokira, on to eksplicitno markira kao 'block'.
      severity: 'warning',      // nikad auto-'block' — samo korisnik može da ga pojača
      enabled: false,          // only matters once approved
      actor: 'ai',
      status: 'pending',       // requires user approval before gating live entry
    });

    strapi.log.info(
      `[LearningEngine] ✅ Ingested live ${outcome} for "${strategy}" → ${key} (pending approval)`
    );
  } catch (err: any) {
    strapi.log.warn(`[LearningEngine] ⚠️ ingestLiveOutcome skipped: ${err.message}`);
  }
}

// ================================================================
// C5 — SIGNATURE MATCHER against APPROVED memory patterns
// ================================================================

export interface SignatureMatchResult {
  /** Approved winning pattern whose signature matched (if any). */
  winner: any | null;
  /** Approved ANTI pattern with severity === 'block' — only these hard-block. */
  anti: any | null;
  /**
   * Approved ANTI pattern with severity === 'warning' (e.g. an auto-ingested
   * losing trade). These do NOT hard-block — they simply flag the candidate for
   * extra LLM scrutiny in the gray zone. Cleanly separates "protect me from a
   * known loser" (warning) from "never let me take this again" (user-declared block).
   */
  warningAnti: any | null;
  /** Coarse signature keys that matched a candidate. */
  matchedKeys: string[];
  /** Human-readable summary for logging / UI. */
  summary: string;
}

/**
 * Compare a live candidate's signature against the user's APPROVED winning and
 * anti-patterns. "Node-first": a fast deterministic pre-match via signatureKey +
 * field similarity; only near-ties go to the LLM for confirmation.
 *
 * Returns winner/anti matches; the caller decides to enter/block.
 */
export async function matchApprovedSignatures(
  strapi: any,
  userId: number,
  signature: SetupSignature
): Promise<SignatureMatchResult> {
  // =====================================================================
  // [LEARNING ENGINE DISABLED] - matchApprovedSignatures uvek vraca "nema
  // poklapanja". Ranije je price-engine / auto-trader koristio ovu funkciju
  // (C5) da HARD-BLOKIRA ulaz protiv odobrenog anti-pattern-a, da pojaca
  // confidence za odobreni winner setup, i da sprovede "validated-entry mode".
  // Sada uvek vracamo prazan rezultat, pa ovaj signature gating vise NE
  // postoji u live trejdovima.
  // Za ponovno ukljucivanje: ukloni sledeci rani `return`.
  // =====================================================================
  return { winner: null, anti: null, warningAnti: null, matchedKeys: [], summary: 'Learning Engine disabled - no signature match' };

  const empty: SignatureMatchResult = { winner: null, anti: null, warningAnti: null, matchedKeys: [], summary: 'no approved patterns' };

  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const patterns = await svc.listPatterns(userId, { enabled: true });

    const approvedWinners = patterns.filter(
      (p: any) => p.pattern_type === 'winning_setup' && p.status === 'approved'
    );
    // Approved anti-patterns split by severity: only `block` hard-blocks. A
    // `warning` anti (e.g. an auto-ingested losing trade the user left as a
    // warning) must not silently turn into a hard gate.
    const approvedBlockAnti = patterns.filter(
      (p: any) => p.pattern_type === 'anti_pattern' && p.status === 'approved' && p.severity === 'block'
    );
    const approvedWarnAnti = patterns.filter(
      (p: any) => p.pattern_type === 'anti_pattern' && p.status === 'approved' && p.severity !== 'block'
    );

    const key = signatureKey(signature);

    // Deterministic pre-filter: does the candidate's coarse key exist in any
    // approved pattern's stored keys? If not, no winner / no block from memory.
    const winnerKeys = approvedWinners.flatMap((p: any) => p?.conditions?.keys || []);
    const blockAntiKeys = approvedBlockAnti.flatMap((p: any) => p?.conditions?.keys || []);
    const warnAntiKeys = approvedWarnAnti.flatMap((p: any) => p?.conditions?.keys || []);

    let winner = null;
    let anti = null;
    let warningAnti = null;

    if (winnerKeys.includes(key)) {
      winner = approvedWinners.find((p: any) => (p?.conditions?.keys || []).includes(key)) || null;
    }
    if (blockAntiKeys.includes(key)) {
      anti = approvedBlockAnti.find((p: any) => (p?.conditions?.keys || []).includes(key)) || null;
    }
    if (warnAntiKeys.includes(key)) {
      warningAnti = approvedWarnAnti.find((p: any) => (p?.conditions?.keys || []).includes(key)) || null;
    }

    // Soft similarity scan so a partially-matching setup (same pattern/direction
    // but different strategy label) can still be caught. Low-confidence ties are
    // left for the caller to decide with LLM.
    //
    // ⚡ TUNED (Learning Engine): Approved-block anti requires a near-exact match
    // (0.95). With a looser 0.8, real entries (only loosely similar to an approved
    // anti-pattern) were being false-blocked, so the LE never got to trade & learn
    // from live trades. Winner boost stays more tolerant (0.8) because it only
    // raises confidence — it never blocks. Warning-anti (0.9) is in between: it
    // flags for extra scrutiny but must not hard-block a real entry.
    if (!winner) {
      for (const p of approvedWinners) {
        for (const s of (p?.conditions?.signatures || [])) {
          if (softSignatureSimilarity(s, signature) >= 0.8) { winner = p; break; }
        }
        if (winner) break;
      }
    }
    if (!anti) {
      for (const p of approvedBlockAnti) {
        for (const s of (p?.conditions?.signatures || [])) {
          if (softSignatureSimilarity(s, signature) >= 0.95) { anti = p; break; }
        }
        if (anti) break;
      }
    }
    if (!warningAnti) {
      for (const p of approvedWarnAnti) {
        for (const s of (p?.conditions?.signatures || [])) {
          if (softSignatureSimilarity(s, signature) >= 0.9) { warningAnti = p; break; }
        }
        if (warningAnti) break;
      }
    }

    const matchedKeys = [key];
    const summaryBits: string[] = [];
    if (winner) summaryBits.push(`winner: ${winner.title}`);
    if (anti) summaryBits.push(`block: ${anti.title}`);
    if (warningAnti) summaryBits.push(`warn: ${warningAnti.title}`);
    if (!winner && !anti && !warningAnti) summaryBits.push('no approved signature match');

    return {
      winner,
      anti,
      warningAnti,
      matchedKeys,
      summary: `${key} → ${summaryBits.join(', ') || 'no match'}`,
    };
  } catch (err: any) {
    strapi.log.warn(`[LearningEngine] ⚠️ matchApprovedSignatures skipped: ${err.message}`);
    return empty;
  }
}

/** Coarse similarity between two signatures (0..1) for deterministic pre-match. */
function softSignatureSimilarity(a: any, b: SetupSignature): number {
  const fields: Array<['direction' | 'paPattern' | 'trend', number]> = [
    ['direction', 0.4],
    ['paPattern', 0.35],
    ['trend', 0.25],
  ];
  let score = 0;
  for (const [f, w] of fields) {
    if (a[f] && a[f] === (b as any)[f]) score += w;
  }
  // Volume / ATR closeness bonus.
  if (a.volumeRatio && b.volumeRatio) {
    const dv = Math.abs(a.volumeRatio - b.volumeRatio);
    if (dv <= 0.3) score += 0.08;
    else if (dv <= 1.0) score += 0.04;
  }
  if (a.atrPercent && b.atrPercent) {
    const d = Math.abs(a.atrPercent - b.atrPercent);
    if (d <= 0.15) score += 0.07;
    else if (d <= 0.5) score += 0.03;
  }
  // Allow max 1.0.
  return Math.min(1, score);
}

/**
 * Fetch the user's validated-entry mode + whether they have any approved winner.
 * Used by live engines (C5) to enforce "enter only on approved-winner matches."
 */
export async function getValidatedEntryMode(
  strapi: any,
  userId: number
): Promise<{ enabled: boolean; hasApprovedWinner: boolean }> {
  // =====================================================================
  // [LEARNING ENGINE DISABLED] - validated-entry mode je uvek OFF.
  // Ranije je price-engine / auto-trader koristio ovu funkciju (C5) da u
  // "validated-entry" nacinu ulazi SAMO na odobrene winning setup-ove. Sada
  // uvek vracamo disabled, pa live ulazi nisu ograniceni na odobreni Playbook.
  // Za ponovno ukljucivanje: ukloni sledeci rani `return`.
  // =====================================================================
  return { enabled: false, hasApprovedWinner: false };

  try {
    const user = await strapi.db
      .query('plugin::users-permissions.user')
      .findOne({ where: { id: userId } });
    const enabled = user?.validated_entry_mode === true;

    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const patterns = await svc.listPatterns(userId, { enabled: true });
    const hasApprovedWinner = patterns.some(
      (p: any) => p.pattern_type === 'winning_setup' && p.status === 'approved'
    );
    return { enabled, hasApprovedWinner };
  } catch {
    return { enabled: false, hasApprovedWinner: false };
  }
}

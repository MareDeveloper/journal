/**
 * Pattern Miner
 *
 * Distills real journal trade history into `learned-pattern` records:
 *   - winning setups (Playbook): named strategies / conditions with positive expectancy
 *   - anti-patterns: recurring losing mistakes or negative-expectancy setups
 *
 * Consumed by learning-engine.ts refreshPlaybookMemory(). The inputs are the
 * user's closed trades (with strategy_name, profit_loss, r_multiple, losses,
 * lessons_learned, mistakes, tags) plus their trading plan.
 */

interface TradeLike {
  id?: number;
  strategy_name?: string | null;
  profit_loss?: number;
  r_multiple?: number;
  tags?: string[] | null;
  mistakes?: string | null;
  lessons_learned?: string | null;
  instrument_name?: string;
  direction?: string;
  close_reason?: string;
  timeframe?: string;
  entry_price?: number;
  exit_price?: number;
  pre_trade_emotion?: string;
  post_trade_emotion?: string;
  entry_time?: string;
  exit_time?: string;
  setup_snapshot?: any;
}

export interface MiningResult {
  winningSetups: any[];
  antiPatterns: any[];
  rules?: any[];
}

const MIN_SAMPLES_FOR_WINNER = 4;
const MIN_WIN_RATE_FOR_WINNER = 0.6;
const MIN_AVG_R_FOR_WINNER = 1.2;
const MIN_SAMPLES_FOR_ANTI = 3;
const MAX_WIN_RATE_FOR_ANTI = 0.35;
// Setup-level mining needs fewer samples because the fingerprint is far more
// specific than a whole strategy — a handful of identical PA signatures is
// enough to surface a real edge or a real recurring leak.
const MIN_SAMPLES_FOR_SETUP_WINNER = 3;
const MIN_SAMPLES_FOR_SETUP_ANTI = 3;

/**
 * Estimate a trade's risk multiple (R) as robustly as we can.
 *
 * Live auto-trader / price-engine stamp every entry with a `setup_snapshot`
 * containing entry/SL/TP. R is not a stored column, so compute it from the
 * realized price move against the planned risk when the snapshot exists, else
 * fall back to a directional P&L sign.
 */
function estimateR(t: TradeLike): number {
  if (typeof t.r_multiple === 'number' && isFinite(t.r_multiple)) return t.r_multiple;
  const snap = t && t.setup_snapshot && typeof t.setup_snapshot === 'object' ? t.setup_snapshot : null;

  // Planned risk: prefer the setup snapshot's entry/SL; fall back to the trade's
  // own entry_price (there is no stop_loss column at top level, so snapshot is
  // the only reliable source of planned risk).
  let entry: number | undefined =
    typeof snap?.entryPrice === 'number' ? snap.entryPrice
    : typeof snap?.entry === 'number' ? snap.entry
    : typeof (t as any).entry_price === 'number' ? (t as any).entry_price
    : undefined;
  let stop: number | undefined =
    typeof snap?.stopLoss === 'number' ? snap.stopLoss
    : typeof snap?.stop === 'number' ? snap.stop
    : undefined;

  // Realized price: use top-level exit_price (or snapshot exitPrice) vs entry.
  let exit: number | undefined =
    typeof (t as any).exit_price === 'number' ? (t as any).exit_price
    : typeof snap?.exitPrice === 'number' ? snap.exitPrice
    : undefined;

  const riskPerUnit = entry !== undefined && stop !== undefined && entry !== stop
    ? Math.abs(entry - stop)
    : 0;

  const dir = String(t.direction ?? '').toUpperCase();
  let realizedPerUnit = 0;
  if (typeof exit === 'number' && typeof entry === 'number') {
    realizedPerUnit = exit - entry;
    if (dir === 'SELL') realizedPerUnit = -realizedPerUnit;
  } else if (typeof t.profit_loss === 'number') {
    const size = snap && typeof snap.lot_size === 'number' ? snap.lot_size : undefined;
    if (typeof size === 'number' && size !== 0) {
      realizedPerUnit = t.profit_loss / size;
      if (dir === 'SELL') realizedPerUnit = -realizedPerUnit;
    } else {
      return t.profit_loss > 0 ? 1 : t.profit_loss < 0 ? -1 : 0;
    }
  }

  if (riskPerUnit > 0) {
    const r = realizedPerUnit / riskPerUnit;
    return isFinite(r) ? r : 0;
  }
  if (typeof t.profit_loss === 'number') return t.profit_loss > 0 ? 1 : t.profit_loss < 0 ? -1 : 0;
  return 0;
}

/**
 * Build a coarse grouping fingerprint from a live/journal trade so we can learn
 * at setup level (PA + direction + trend under a strategy/pair/tf), not only at
 * the much coarser whole-strategy level.
 */
function setupFingerprint(t: TradeLike): { key: string } | null {
  const snap = t && t.setup_snapshot && typeof t.setup_snapshot === 'object' ? t.setup_snapshot : null;
  const sig = snap ? snap.signature : undefined;
  const hasSig = !!(sig && typeof sig === 'object' && sig.paPattern && sig.direction && sig.strategy);

  const strategy = String((sig && sig.strategy) || (snap && snap.strategyName) || t.strategy_name || 'Unknown').trim();
  const pair = String((sig && sig.pair) || (snap && snap.pair) || t.instrument_name || 'unknown').toUpperCase();
  const timeframe = String((sig && sig.timeframe) || (snap && snap.timeframe) || t.timeframe || '').toUpperCase();
  const direction = String((sig && sig.direction) || (snap && snap.direction) || t.direction || '').toUpperCase();
  const paPattern = String((sig && sig.paPattern) || (snap && snap.patternType) || '').toLowerCase();
  const trendRaw = String((sig && sig.trend) || '').toLowerCase();
  const closeReason = String(t.close_reason || '').toUpperCase();

  if (!direction || !hasSig || strategy === 'Unknown') return null;
  const key = `${strategy}|${pair}|${timeframe}|${direction}|${paPattern}|${trendRaw}|${closeReason}`;
  return { key };
}

/**
 * Mine closed trades into structured patterns.
 */
export function minePatternsFromTrades(trades: TradeLike[]): MiningResult {
  // =====================================================================
  // [LEARNING ENGINE / ai_review_extract DISABLED]
  // Pattern miner je iskljucen od strane vlasnika. Ova funkcija je ranije
  // (kroz refreshPlaybookMemory) izdvojala winning setups i ANTIPATTERNE
  // (ukljucujuci behavioral "ai_review_extract" mistakes iz AI trade-review-a)
  // i upisivala ih u learned-pattern tabelu. Sada odmah vracamo prazan rezultat,
  // pa se NISTA novu ne min-zuje niti ne pise u bazu (nema ai_review_extract
  // anti-pattern-a, ni winning/ni recurring-loser zapisa).
  // Za ponovno ukljucivanje: ukloni sledeci rani `return`.
  // =====================================================================
  return { winningSetups: [], antiPatterns: [] };

  const byStrategy = new Map<string, TradeLike[]>();
  const mistakeCounts = new Map<string, number>();
  const mistakePnl = new Map<string, number>();

  for (const t of trades) {
    // Group by strategy name
    const key = (t.strategy_name || 'Unknown').trim();
    if (!byStrategy.has(key)) byStrategy.set(key, []);
    byStrategy.get(key)!.push(t);

    // Recurring mistakes (comma-separated from AI review / journal)
    if (t.mistakes && t.mistakes.trim() && t.mistakes.trim() !== 'No significant mistakes.') {
      const parts = t.mistakes
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);
      for (const part of parts) {
        mistakeCounts.set(part, (mistakeCounts.get(part) || 0) + 1);
        mistakePnl.set(part, (mistakePnl.get(part) || 0) + (t.profit_loss || 0));
      }
    }
  }

  const winningSetups: any[] = [];
  const antiPatterns: any[] = [];

  // Strategy-level winning setups
  for (const [name, sample] of byStrategy.entries()) {
    if (name === 'Unknown' || name === 'Not specified') continue;
    if (sample.length < MIN_SAMPLES_FOR_WINNER) continue;

    const wins = sample.filter((t) => (t.profit_loss || 0) > 0).length;
    const winRate = wins / sample.length;
    const avgR = sample.reduce((sum, t) => sum + estimateR(t), 0) / sample.length;
    const totalPnl = sample.reduce((sum, t) => sum + (t.profit_loss || 0), 0);

    if (winRate >= MIN_WIN_RATE_FOR_WINNER && avgR >= MIN_AVG_R_FOR_WINNER) {
      winningSetups.push({
        title: `Winning strategy: ${name}`,
        patternType: 'winning_setup',
        category: 'strategy',
        description: `Your "${name}" strategy shows a positive expectancy over ${sample.length} journaled trades.`,
        conditions: { strategyName: name },
        meta: {
          source: 'historical',
          count: sample.length,
          winRate,
          avgR,
          totalPnl,
          lastFive: sample.slice(-5).map((t) => t.profit_loss || 0),
        },
      });
    } else if (sample.length >= MIN_SAMPLES_FOR_ANTI && winRate <= MAX_WIN_RATE_FOR_ANTI) {
      antiPatterns.push({
        title: `Losing setup: ${name}`,
        patternType: 'anti_pattern',
        category: 'strategy',
        description: `Your "${name}" strategy has a ${(winRate * 100).toFixed(0)}% win rate over ${sample.length} trades — below your profitable threshold.`,
        conditions: { strategyName: name },
        severity: 'warning',
        meta: {
          source: 'historical',
          count: sample.length,
          winRate,
          avgR,
          totalPnl,
        },
      });
    }
  }

  // Recurring mistakes → anti-patterns
  for (const [mistake, count] of mistakeCounts.entries()) {
    if (count >= MIN_SAMPLES_FOR_ANTI) {
      const avgPnl = (mistakePnl.get(mistake) || 0) / count;
      antiPatterns.push({
        title: `Recurring mistake: ${mistake}`,
        patternType: 'anti_pattern',
        category: 'behavioral',
        description: `You made "${mistake}" ${count} times. Average P&L on those trades: ${avgPnl.toFixed(2)}.`,
        conditions: { mistake },
        severity: count >= 5 ? 'block' : 'warning',
        meta: { source: 'ai_review_extract', count, avgPnl },
      });
    }
  }

  // --- Setup-level (PA-signature) mining ---------------------------------
  // Live auto-trader / price-engine stamp every entry with a setup_snapshot.
  // Grouping on that fingerprint lets the engine learn a finer granularity than
  // a whole strategy: "same PA + trend keeps losing" even if the broader
  // strategy looks fine (and vice-versa).
  const bySetup = new Map<string, TradeLike[]>();
  for (const t of trades) {
    const fp = setupFingerprint(t);
    if (!fp) continue;
    if (!bySetup.has(fp.key)) bySetup.set(fp.key, []);
    bySetup.get(fp.key)!.push(t);
  }
  for (const [key, sample] of bySetup.entries()) {
    if (sample.length < 2) continue;
    const wins = sample.filter((x) => (x.profit_loss || 0) > 0).length;
    const winRate = wins / sample.length;
    const avgR = sample.reduce((s, x) => s + estimateR(x), 0) / sample.length;
    const [, pair, timeframe, direction, paPattern, trend, closeReason] = key.split('|');

    if (
      sample.length >= MIN_SAMPLES_FOR_SETUP_WINNER &&
      winRate >= MIN_WIN_RATE_FOR_WINNER &&
      avgR >= MIN_AVG_R_FOR_WINNER * 0.5
    ) {
      winningSetups.push({
        title: `Winning setup: ${paPattern || 'any'} · ${direction} @ ${pair}`,
        patternType: 'winning_setup',
        category: 'setup',
        description: `${direction} on ${paPattern} (${trend} trend, closed ${closeReason}) at ${pair} ${timeframe} shows a positive expectancy over ${sample.length} live trades (${(winRate * 100).toFixed(0)}% WR, avg ${avgR.toFixed(2)}R) — finer than the whole strategy.`,
        conditions: { signatureType: 'entry', setupFingerprint: key },
        source: 'live',
        // Fine grain = lower statistical certainty → require review before gating.
        requiresApproval: true,
        meta: {
          source: 'live',
          category: 'setup',
          count: sample.length,
          winRate,
          avgR,
          pair,
          timeframe,
        },
      });
    } else if (
      sample.length >= MIN_SAMPLES_FOR_SETUP_ANTI &&
      winRate <= MAX_WIN_RATE_FOR_ANTI + 0.1
    ) {
      // Never auto 'block' — only a warning so the user keeps control of hard blocks.
      antiPatterns.push({
        title: `Recurring loser: ${paPattern || 'any'} · ${direction} @ ${pair}`,
        patternType: 'anti_pattern',
        category: 'setup',
        description: `${direction} on ${paPattern} (${trend} trend, closed ${closeReason}) at ${pair} has only a ${(winRate * 100).toFixed(0)}% win rate over ${sample.length} live trades (avg ${avgR.toFixed(2)}R). Route through extra LLM scrutiny.`,
        conditions: { signatureType: 'anti_entry', setupFingerprint: key },
        severity: 'warning',
        source: 'live',
        // Fine grain = lower statistical certainty → require review before gating.
        requiresApproval: true,
        meta: {
          source: 'live',
          category: 'setup',
          count: sample.length,
          winRate,
          avgR,
          pair,
          timeframe,
        },
      });
    }
  }

  return { winningSetups, antiPatterns };
}


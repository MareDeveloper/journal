/**
 * Setup Signature (C1)
 *
 * Captures a compact, comparable "entry signature" from the PRE-ENTRY candle
 * context so the Learning Engine can recognize the SAME setup appearing again
 * on live price (from memory) OR a clearly-distinct (losing) setup it should
 * avoid. Used by the live engines:
 *   - price-engine / auto-trader (live decision)
 * and stored inside `learned-pattern.conditions` for later matching.
 *
 * "Node-first, LLM-as-filter": the signature is produced deterministically by
 * the node (no LLM). The LLM only READS it to assert match/no-match in the
 * ambiguous gray zone.
 *
 * A candle is { open, high, low, close, volume? }.
 */

export interface SignatureCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/** The reusable entry signature stored in memory. */
export interface SetupSignature {
  strategy: string;
  pair: string;
  timeframe: string;
  direction: 'BUY' | 'SELL';
  /** Bars examined BEFORE the entry candle (node's lookback). */
  lookbackBars: number;
  /** The detected price-action pattern on/near the entry candle. */
  paPattern: string;
  /** Entry candle volume relative to the lookback average (1.0 = average). */
  volumeRatio: number;
  /** ATR as a fraction of price (%) at decision time. */
  atrPercent: number;
  /** Recent trend context over the lookback window. */
  trend: 'bullish' | 'bearish' | 'neutral';
  /** Structural placement: in-zone, near support/resistance, etc. */
  context?: string;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  /** Risk:Reward implied by entry/SL/TP. */
  riskReward: number;
  /** Optional raw trace for humans/debugging (not used for matching). */
  note?: string;
}

/**
 * Build a full signature from a pre-entry candle window + the decided levels.
 *
 * @param ctx  the window of candles UP TO AND INCLUDING the entry candle
 *             (the entry candle is the last element). Order: oldest → newest.
 * @param opts the decision the node/LLM produced.
 */
export function buildSetupSignature(
  ctx: SignatureCandle[],
  opts: {
    strategy: string;
    pair: string;
    timeframe: string;
    direction: 'BUY' | 'SELL';
    entry: number;
    stopLoss: number;
    takeProfit?: number;
    fallbackRR?: number;
    note?: string;
  }
): SetupSignature {
  const lookbackBars = ctx.length;

  const paPattern = detectPattern(ctx);
  const volumeRatio = volumeRatioOf(ctx);
  const atrPercent = atrPercentOf(ctx, opts.entry);
  const trend = trendOf(ctx);

  const riskDist = Math.abs(opts.entry - opts.stopLoss);
  const rewardDist = opts.takeProfit ? Math.abs(opts.takeProfit - opts.entry) : 0;
  const rr = riskDist > 0 ? rewardDist / riskDist : opts.fallbackRR || 0;

  return {
    strategy: opts.strategy,
    pair: opts.pair,
    timeframe: opts.timeframe,
    direction: opts.direction,
    lookbackBars,
    paPattern,
    volumeRatio: round(volumeRatio, 2),
    atrPercent: round(atrPercent, 3),
    trend,
    entry: round(opts.entry, 6),
    stopLoss: round(opts.stopLoss, 6),
    takeProfit: opts.takeProfit ? round(opts.takeProfit, 6) : 0,
    riskReward: round(rr, 2),
    note: opts.note,
  };
}

/**
 * A coarse canonical key so the node can do a fast deterministic pre-match
 * before deciding whether to call the LLM. Two setups differing only in the
 * exact price level still share a key; the LLM does the fine judgment.
 */
export function signatureKey(sig: SetupSignature): string {
  return [
    sig.strategy.toUpperCase(),
    sig.pair.toUpperCase(),
    sig.direction,
    sig.paPattern,
    sig.trend,
  ].join('|');
}

/**
 * The same coarse key WITHOUT the strategy label.
 *
 * Why this exists: a "never take this setup again" rule is usually created from a
 * MANUALLY opened trade (no engine strategy) and must still stop a later identical
 * setup opened by an engine (e.g. strategy "S&D Zone Retest"). Matching on
 * `signatureKey()` alone silently failed in exactly that case. The market features
 * (pair, direction, price-action pattern, trend) are what "this setup" means.
 */
export function strategyAgnosticKey(sig: SetupSignature): string {
  return [sig.pair.toUpperCase(), sig.direction, sig.paPattern, sig.trend].join('|');
}

/** The market-context features a "same setup" comparison is based on. */
export interface SignatureFeatures {
  strategy?: string;
  pair?: string;
  direction?: string;
  paPattern?: string;
  trend?: string;
}

/**
 * Do two signatures describe the SAME setup?
 *
 * Direction and pair must agree (when both sides record them) AND at least two of the
 * three MARKET features (price-action pattern, trend, volume regime) must agree.
 *
 * The strategy label is deliberately NOT compared: a rule created from a hand-opened
 * trade carries `strategy: 'manual'`, and requiring it to equal the engine's strategy
 * ("S&D Zone Retest") is exactly why such rules never fired. The strategy is still used
 * by stricter callers via `signatureKey()`.
 */
export function signaturesResemble(a: SignatureFeatures | null | undefined, b: SignatureFeatures | null | undefined): boolean {
  if (!a || !b) return false;

  const eq = (x?: string, y?: string) =>
    !!x && !!y && String(x).trim().toUpperCase() === String(y).trim().toUpperCase();

  if (a.direction && b.direction && !eq(a.direction, b.direction)) return false;
  if (a.pair && b.pair && !eq(a.pair, b.pair)) return false;

  let agreed = 0;
  if (eq(a.paPattern, b.paPattern)) agreed += 1;
  if (eq(a.trend, b.trend)) agreed += 1;
  const av = Number((a as any).volumeRatio);
  const bv = Number((b as any).volumeRatio);
  if (Number.isFinite(av) && Number.isFinite(bv) && Math.abs(av - bv) <= 0.5) agreed += 1;

  return agreed >= 2;
}

/** The compact slice of a signature stored on a rule (keeps the JSON small). */
export function compactSignature(sig: SetupSignature | null | undefined): SignatureFeatures | null {
  if (!sig || !sig.paPattern) return null;
  const out: SignatureFeatures = {};
  if (sig.strategy) out.strategy = sig.strategy;
  if (sig.pair) out.pair = sig.pair;
  if (sig.direction) out.direction = sig.direction;
  if (sig.paPattern) out.paPattern = sig.paPattern;
  if (sig.trend) out.trend = sig.trend;
  return out;
}

/** Detect a price-action pattern on the final candle(s). */
export function detectPattern(ctx: SignatureCandle[]): string {
  if (ctx.length === 0) return 'none';
  const last = ctx[ctx.length - 1];
  const body = Math.abs(last.close - last.open);
  const range = last.high - last.low;
  const upperWick = last.high - Math.max(last.open, last.close);
  const lowerWick = Math.min(last.open, last.close) - last.low;

  if (range <= 0) return 'doji';

  // Pin / hammer bars: body < 1/3 of range and one dominant wick.
  if (body < range / 3) {
    if (lowerWick >= range * 0.6) return 'pin_lower';   // bullish rejection
    if (upperWick >= range * 0.6) return 'pin_upper';   // bearish rejection
    return 'doji';
  }

  // Bullish / bearish engulfing requires the prior candle to be complete.
  if (ctx.length >= 2) {
    const prev = ctx[ctx.length - 2];
    const up = last.close > last.open && prev.close < prev.open &&
      last.close >= prev.open && last.open <= prev.close;
    const down = last.close < last.open && prev.close > prev.open &&
      last.close <= prev.open && last.open >= prev.close;
    if (up) return 'engulf_bull';
    if (down) return 'engulf_bear';
  }

  // Inside bar: current range fully inside prior range.
  if (ctx.length >= 2) {
    const prev = ctx[ctx.length - 2];
    if (last.high <= prev.high && last.low >= prev.low) return 'inside_bar';
  }

  // Trend continuation vs breakout heuristics by body direction & position.
  if (last.close > last.open) {
    return last.close >= last.high - range * 0.2 ? 'strong_close_bull' : 'body_bull';
  }
  if (last.close < last.open) {
    return last.close <= last.low + range * 0.2 ? 'strong_close_bear' : 'body_bear';
  }
  return 'doji';
}

/** Entry candle volume / average volume of the window (1.0 = average). */
export function volumeRatioOf(ctx: SignatureCandle[]): number {
  if (ctx.length < 2) return 1;
  const last = ctx[ctx.length - 1].volume ?? 0;
  const prev = ctx.slice(0, -1)
    .map((c) => c.volume ?? 0)
    .filter((v) => v > 0);
  const avg = prev.length ? prev.reduce((a, b) => a + b, 0) / prev.length : 0;
  return avg > 0 ? last / avg : 1;
}

/** ATR as % of the reference price. */
export function atrPercentOf(ctx: SignatureCandle[], refPrice: number): number {
  const atr = atrOf(ctx);
  if (refPrice <= 0) return 0;
  return (atr / refPrice) * 100;
}

/** Simple ATR(14) over the window. */
export function atrOf(ctx: SignatureCandle[], period = 14): number {
  if (ctx.length < 2) return 0;
  const lookback = Math.min(period, ctx.length - 1);
  let sum = 0;
  for (let i = ctx.length - lookback; i < ctx.length; i++) {
    const tr = Math.max(
      ctx[i].high - ctx[i].low,
      Math.abs(ctx[i].high - ctx[i - 1].close),
      Math.abs(ctx[i].low - ctx[i - 1].close)
    );
    sum += tr;
  }
  return sum / lookback;
}

/** Coarse trend over the window (close vs prior close / moving behavior). */
export function trendOf(ctx: SignatureCandle[]): 'bullish' | 'bearish' | 'neutral' {
  if (ctx.length < 3) return 'neutral';
  const closes = ctx.map((c) => c.close);
  const up = closes.filter((c, i) => i > 0 && c > closes[i - 1]).length;
  const down = closes.filter((c, i) => i > 0 && c < closes[i - 1]).length;
  if (up >= closes.length * 0.6) return 'bullish';
  if (down >= closes.length * 0.6) return 'bearish';
  return 'neutral';
}

function round(n: number, dp: number): number {
  const m = Math.pow(10, dp);
  return Math.round(n * m) / m;
}

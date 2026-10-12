/**
 * Setup snapshot — the approving AI's decision, frozen at execution time.
 *
 * WHY THIS EXISTS
 * ---------------
 * Trades are reviewed after they close by an LLM (`services/ai-review.ts`), but that
 * review had no access to the reasoning of the AI that APPROVED the trade: it could
 * only see the outcome numbers plus fresh candles. `setup_snapshot` was declared on
 * the trade schema but never written by the engines (it is `null` on every legacy
 * trade), so the review LLM was effectively a different analyst guessing at the thesis.
 *
 * This module builds one canonical snapshot at entry and is used by every engine that
 * opens a position (AI Monitor auto-execute, Auto-Trader, Price Engine). Consumers:
 *   - `ai-review.ts`  → the post-trade review knows the original thesis
 *   - the per-trade AI chat → answers "why did you take this?" with real context
 */

/** Which engine approved and opened the position. */
export type SetupSource = 'ai-monitor' | 'auto-trader' | 'price-engine' | 'manual';

export interface SetupSnapshotInput {
  source: SetupSource;
  /** The approving engine's own reasoning text (the key field). */
  reasoning?: string | null;
  /** LLM confidence 0-100, when the engine produced one. */
  confidence?: number | null;
  /** Strategy that governed the trade. */
  strategyName?: string | null;
  strategyDescription?: string | null;
  /** The entry zone the engine was working from. */
  entryZone?: string | null;
  entryPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  /** Planned risk:reward (e.g. 2.0 = 1:2). */
  riskRewardRatio?: number | null;
  /** Computed position size and the % of balance it risked. */
  size?: number | null;
  riskPercent?: number | null;
  riskAmount?: number | null;
  accountBalance?: number | null;
  pair?: string | null;
  timeframe?: string | null;
  direction?: string | null;
  /** Market context the engine used (ATR, trend, regime, ...). */
  marketContext?: Record<string, unknown> | null;
  /** Why this engine decided to trade now (e.g. 'zone retest', 'alert timeout'). */
  decisionTrigger?: string | null;
  /** Model/provider that produced the approval, for provenance in the UI. */
  model?: string | null;
  /**
   * The pre-entry setup signature (see `setup-signature.ts`).
   *
   * STORED ON THE TRADE AT ENTRY — this is what makes setup-scoped rules and the
   * loss memory work at all. Previously the signature only lived in the Trade
   * Manager's in-memory map and was copied onto the trade at CLOSE, so a restart
   * between entry and close lost it forever (`learned_patterns` was empty and no
   * trade carried a snapshot).
   */
  signature?: Record<string, unknown> | null;
  /**
   * The candle window the engine decided on, AT THE TRADE'S OWN TIMEFRAME
   * (e.g. 4H candles for a 4H strategy). Never a fixed 15m. Lets the review AI
   * verify the entry rule (rejection/confirmation candle in zone) and whether the
   * stop was structurally placed. Bounded + rounded before storage.
   */
  entryCandles?: Record<string, unknown> | null;
  /** Broker contract specification (lets the AI verify the sizing math). */
  contractSpec?: Record<string, unknown> | null;
  /** Calculated vs submitted position size (exposes rounding / point-value bugs). */
  sizeMath?: Record<string, unknown> | null;
  /** Spread at entry (helps explain P&L vs theoretical gaps). */
  spreadAtEntry?: number | null;
  /** Free-form extras (pattern ids, matched conditions, ...). */
  extra?: Record<string, unknown> | null;
}

/**
 * Build the snapshot stored on `trade.setup_snapshot`.
 *
 * Only meaningful values are kept so the JSON stays small and readable (an object full
 * of nulls is noise in the AI prompt and in the UI). Returns `null` when nothing useful
 * could be captured — callers should store that as-is rather than an empty object.
 */
export function buildSetupSnapshot(input: SetupSnapshotInput): Record<string, unknown> | null {
  const snapshot: Record<string, unknown> = {};

  const put = (key: string, value: unknown) => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string' && value.trim() === '') return;
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    snapshot[key] = value;
  };

  put('source', input.source);
  put('capturedAt', new Date().toISOString());
  put('direction', input.direction);
  put('pair', input.pair);
  put('timeframe', input.timeframe);

  put('reasoning', input.reasoning);
  put('confidence', input.confidence);
  put('decisionTrigger', input.decisionTrigger);
  put('model', input.model);

  put('strategy', input.strategyName);
  put('strategyDescription', input.strategyDescription);

  put('entryZone', input.entryZone);
  put('entryPrice', input.entryPrice);
  put('stopLoss', input.stopLoss);
  put('takeProfit', input.takeProfit);
  put('riskReward', input.riskRewardRatio);

  put('size', input.size);
  put('riskPercent', input.riskPercent);
  put('riskAmount', input.riskAmount);
  put('accountBalance', input.accountBalance);

  // Contract spec + size math + spread — let the review AI verify the sizing and
  // explain P&L/slippage gaps instead of inferring from the summary numbers.
  if (input.contractSpec && Object.keys(input.contractSpec).length > 0) {
    put('contractSpec', input.contractSpec);
  }
  if (input.sizeMath && Object.keys(input.sizeMath).length > 0) {
    put('sizeMath', input.sizeMath);
  }
  put('spreadAtEntry', input.spreadAtEntry);

  // The entry candle window AT THE TRADE'S TIMEFRAME (bounded + rounded).
  if (input.entryCandles && Array.isArray((input.entryCandles as any).bars) && (input.entryCandles as any).bars.length > 0) {
    put('entryCandles', input.entryCandles);
  }

  // The setup signature (the math rules and the loss memory match against).
  if (input.signature && Object.keys(input.signature).length > 0) {
    put('signature', input.signature);
  }

  if (input.marketContext && Object.keys(input.marketContext).length > 0) {
    put('marketContext', input.marketContext);
  }
  if (input.extra && Object.keys(input.extra).length > 0) {
    // Spread last so extra keys win, but never let it clobber the core provenance.
    for (const [k, v] of Object.entries(input.extra)) {
      if (k === 'source' || k === 'capturedAt') continue;
      put(k, v);
    }
  }

  // A snapshot with no source and no reasoning carries nothing a review could use.
  if (!snapshot.source && !snapshot.reasoning) return null;

  return snapshot;
}

/**
 * Build the entry-context candle window for the snapshot.
 *
 * IMPORTANT: the candles MUST be from the trade's OWN timeframe (the window the
 * engine actually decided on), never a fixed one. Callers pass the market-context
 * `candles` (already at `timeframe`) plus the timeframe label — this only bounds
 * the count and rounds prices so the stored JSON stays small and readable.
 *
 * @param candles  oldest→newest bars: { open, high, low, close, volume? }
 * @param timeframe human label, e.g. '15m' | '1H' | '4H' | '1D'
 * @param maxBars  keep at most this many (newest) bars
 * @param precision price decimals (from the instrument); default 5
 */
export function buildEntryCandles(
  candles: any[],
  timeframe: string,
  resolution?: string,
  maxBars = 40,
  precision = 5
): Record<string, unknown> | null {
  if (!Array.isArray(candles) || candles.length === 0) return null;

  const round = (n: any) => {
    const v = Number(n);
    return Number.isFinite(v) ? Number(v.toFixed(precision)) : null;
  };

  const window = candles.slice(-maxBars);
  const bars = window
    .map((c: any) => {
      const o = round(c?.open ?? c?.o);
      const h = round(c?.high ?? c?.h);
      const l = round(c?.low ?? c?.l);
      const cl = round(c?.close ?? c?.c);
      if (o === null || h === null || l === null || cl === null) return null;
      const bar: Record<string, unknown> = { o, h, l, c: cl };
      const t = c?.time ?? c?.t ?? c?.timestamp ?? c?.date;
      if (t !== undefined && t !== null) bar.t = t;
      const v = Number(c?.volume ?? c?.v);
      if (Number.isFinite(v) && v > 0) bar.v = v;
      return bar;
    })
    .filter(Boolean);

  if (bars.length === 0) return null;

  return {
    timeframe,
    resolution: resolution || undefined,
    count: bars.length,
    bars,
  };
}

/**
 * Build a setup snapshot for a MANUALLY opened trade (no engine context).
 *
 * A hand-opened trade has no approving thesis, but we can still give the review AI
 * real market context by reconstructing it at sync time:
 *   - contract spec from the broker (sizing verification),
 *   - the current account balance (approximate — labelled as such),
 *   - the entry candle window AT THE TRADE'S TIMEFRAME, reconstructed around the
 *     entry time from historical candles.
 *
 * Everything is best-effort: a failure in any part must never block the trade.
 */
export async function buildManualTradeSnapshot(
  strapi: any,
  input: {
    userId: number;
    environment: 'demo' | 'real';
    pair: string;
    direction?: string | null;
    entryPrice?: number | null;
    stopLoss?: number | null;
    takeProfit?: number | null;
    size?: number | null;
    entryTime?: Date | null;
    timeframe?: string;
  }
): Promise<Record<string, unknown> | null> {
  const timeframe = input.timeframe || '15m';

  let accountBalance: number | null = null;
  let currency = 'USD';
  try {
    const { getAccountInfo } = await import('../api/ai-trader/services/ai-trader.js');
    const info = await getAccountInfo(strapi, input.userId, input.environment);
    accountBalance = info.balance ?? null;
    currency = info.currency || 'USD';
  } catch {
    accountBalance = null;
  }

  let contractSpec: Record<string, unknown> | null = null;
  try {
    const { resolveEpic } = await import('../api/agent/services/market-data.js');
    const { getDealingRules } = await import('../api/ai-trader/services/ai-trader.js');
    const epic = (await resolveEpic(strapi, input.userId, input.pair)) || input.pair;
    const dr = await getDealingRules(strapi, input.userId, input.environment, epic);
    contractSpec = {
      minDealSize: dr.minDealSize,
      increment: dr.increment,
      pip: dr.pip,
      pipValue: dr.pipValue,
    };
  } catch {
    contractSpec = null;
  }

  let entryCandles: Record<string, unknown> | null = null;
  try {
    const { getEntryCandlesForTrade } = await import('../api/agent/services/market-data.js');
    const res = await getEntryCandlesForTrade(
      strapi, input.userId, input.pair, timeframe, input.entryTime || null, input.environment, 40
    );
    if (res && res.candles.length > 0) {
      const precision = Math.abs(Number(input.entryPrice) || 0) >= 100 ? 2 : 5;
      entryCandles = buildEntryCandles(res.candles, res.timeframe, res.resolution, 40, precision);
    }
  } catch {
    entryCandles = null;
  }

  const snapshot = buildSetupSnapshot({
    source: 'manual',
    reasoning: 'No approving thesis was recorded — this position was opened by hand on the broker, not by an engine.',
    entryPrice: input.entryPrice ?? null,
    stopLoss: input.stopLoss ?? null,
    takeProfit: input.takeProfit ?? null,
    size: input.size ?? null,
    accountBalance,
    pair: input.pair,
    timeframe,
    direction: input.direction ?? null,
    decisionTrigger: 'Manual entry (detected by trade sync)',
    contractSpec,
    entryCandles,
    extra: {
      // Make the approximate nature explicit so the AI does not treat the balance
      // as a precise at-entry figure (it is read at sync/close time).
      balanceIsApproximate: true,
      currency,
    },
  });

  return snapshot;
}

/**
 * Human-readable description of who approved a trade, for UI provenance
 * (e.g. "AI Monitor (78% confidence)").
 */
export function describeSetupSource(snapshot: any): string {
  if (!snapshot || typeof snapshot !== 'object') return 'Unknown';

  const label =
    snapshot.source === 'ai-monitor'
      ? 'AI Monitor'
      : snapshot.source === 'auto-trader'
        ? 'Auto-Trader'
        : snapshot.source === 'price-engine'
          ? 'Price Engine'
          : snapshot.source === 'manual'
            ? 'Manual (opened by the trader)'
            : 'Unknown';

  const confidence =
    typeof snapshot.confidence === 'number' && Number.isFinite(snapshot.confidence)
      ? ` (${Math.round(snapshot.confidence)}% confidence)`
      : '';

  return `${label}${confidence}`;
}

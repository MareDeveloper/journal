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

import { buildSetupSignature, SetupSignature } from './setup-signature';

export interface SetupSnapshotInput {
  source: SetupSource;
  /**
   * HOW the approval happened — the finer-grained origin of the position:
   *   - 'trade_manager'   the engine opened it and the Trade Manager tracked it (full
   *                       snapshot written at entry);
   *   - 'engine_executed' the engine opened it but the position was NOT tracked (e.g.
   *                       the backend restarted before the close), so the snapshot is
   *                       reconstructed at sync time from the execution alert;
   *   - 'manual'          the trader opened it by hand on the broker;
   *   - 'unknown'         nothing proves the origin (deliberately NOT guessed).
   *
   * Recorded as `approvalPath` so the UI / AI review can say who really opened a trade
   * instead of collapsing every engine trade into "Manual".
   */
  approvalPath?: 'trade_manager' | 'engine_executed' | 'manual' | 'unknown';
  /** How the journal row learned about the position. */
  tradeOrigin?: 'engine' | 'broker_sync';
  /** The AI Monitor alert that approved the entry (when known). */
  alertId?: number | string | null;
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
  // Provenance: WHO approved the entry and HOW the journal row learned about it.
  put('approvalPath', input.approvalPath);
  put('tradeOrigin', input.tradeOrigin);
  put('alertId', input.alertId);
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
 * The engine that executed an AI Monitor alert, read from its `type`.
 * Price-Engine alerts carry `price_engine`; everything else is an AI Monitor analysis.
 */
export function engineSourceFromAlert(alert: any): SetupSource {
  // "price_engine", "price-engine" and "Price Engine" all mean the same engine.
  const type = String(alert?.type || '').toLowerCase().replace(/[\s_-]+/g, '');
  if (type.includes('priceengine')) return 'price-engine';
  return 'ai-monitor';
}

/**
 * Rebuild the setup snapshot for a trade that an ENGINE opened but the Trade Manager
 * no longer remembers.
 *
 * WHY: the engines write the rich snapshot into the Trade Manager's IN-MEMORY map and
 * the journal row gets it when the position closes. If the backend restarts before the
 * close (or the position is journaled by the broker sync first, as happens for trades
 * that close within a minute), that map is empty — and the sync used to fall back to
 * `buildManualTradeSnapshot()`. Result: trades opened 100% automatically were recorded
 * as `source: 'manual'`, which mislabels their origin for the review AI, the
 * Discipline page and the rule buttons.
 *
 * This reconstructs the same canonical shape from what the EXECUTION ALERT still
 * carries (reasoning, zone, SL/TP, size) plus the entry-candle window fetched around
 * the entry time. It returns a snapshot with `source` set to the real engine and
 * `approvalPath: 'engine_executed'`; when no alert can be attributed to the trade it
 * returns null and the caller records the origin as unknown rather than guessing.
 */
export async function buildEngineTradeSnapshot(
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
    strategyName?: string | null;
    riskRewardRatio?: number | null;
    /** The execution alert (required: the origin is read from it). */
    alert: any;
    /** The alert id, when the caller already resolved it (defaults to `alert.id`). */
    alertId?: number | string | null;
  }
): Promise<Record<string, unknown> | null> {
  const alert = input.alert;
  if (!alert) return null;

  const timeframe = String(alert.timeframe || input.timeframe || '15m');
  const source = engineSourceFromAlert(alert);
  const direction = (String(input.direction || alert.direction || 'BUY').toUpperCase() === 'SELL'
    ? 'SELL'
    : 'BUY');

  // The engine's own reasoning is the whole point: without it the entry is unknown.
  const reasoning = typeof alert.reasoning === 'string' ? alert.reasoning.trim() : '';

  let accountBalance: number | null = null;
  try {
    const { getAccountInfo } = await import('../api/ai-trader/services/ai-trader.js');
    const info = await getAccountInfo(strapi, input.userId, input.environment);
    accountBalance = info.balance ?? null;
  } catch {
    accountBalance = null;
  }

  // The entry window — only bars CLOSED at the entry, never the outcome bars.
  let entryCandles: Record<string, unknown> | null = null;
  let rawCandles: any[] = [];
  try {
    const { getEntryCandlesForTrade } = await import('../api/agent/services/market-data.js');
    const res = await getEntryCandlesForTrade(
      strapi, input.userId, input.pair, timeframe, input.entryTime || null, input.environment, 40
    );
    if (res && res.candles.length > 0) {
      const precision = Math.abs(Number(input.entryPrice) || 0) >= 100 ? 2 : 5;
      entryCandles = buildEntryCandles(res.candles, res.timeframe, res.resolution, 40, precision);
      rawCandles = closedCandlesUpTo(res.candles, input.entryTime || null);
    }
  } catch {
    entryCandles = null;
  }

  let signature: SetupSignature | null = null;
  try {
    signature = deriveSignatureFromCandles(rawCandles, {
      strategy: input.strategyName || alert.type || source,
      pair: input.pair,
      timeframe,
      direction,
      entry: Number(input.entryPrice) || 0,
      stopLoss: Number(input.stopLoss) || 0,
      takeProfit: input.takeProfit != null ? Number(input.takeProfit) : undefined,
      fallbackRR: input.riskRewardRatio ?? 0,
      note: 'signature derived at sync time from the entry candle window (engine trade)',
    });
  } catch {
    signature = null;
  }

  return buildSetupSnapshot({
    source,
    approvalPath: 'engine_executed',
    tradeOrigin: 'broker_sync',
    alertId: alert.id ?? input.alertId ?? null,
    reasoning: reasoning || undefined,
    confidence: typeof alert.confidence === 'number' ? alert.confidence : null,
    strategyName: input.strategyName ?? null,
    entryZone: alert.entryZone ?? null,
    entryPrice: input.entryPrice ?? null,
    stopLoss: input.stopLoss ?? null,
    takeProfit: input.takeProfit ?? null,
    riskRewardRatio: input.riskRewardRatio ?? null,
    size: input.size ?? null,
    riskPercent: Number(alert.riskPercent) || null,
    riskAmount: Number(alert.riskAmount) || null,
    accountBalance,
    pair: input.pair,
    timeframe,
    direction,
    decisionTrigger: `${source} auto-executed alert #${alert.id} (${alert.type || 'analysis'}); ` +
      `journaled by trade sync, snapshot reconstructed from the alert`,
    signature: signature ? ({ ...signature } as Record<string, unknown>) : null,
    entryCandles,
  });
}

/**
 * Snapshot for a trade whose origin could NOT be established.
 *
 * Used instead of `buildManualTradeSnapshot()` when the journal row came from the
 * broker sync and no execution alert explains it. It records `source: 'manual'` only
 * as the schema default and says so explicitly via `approvalPath: 'unknown'`, so the
 * review AI and the UI never claim a trade was hand-opened on a guess.
 */
export function buildUnknownOriginSnapshot(
  input: {
    pair: string;
    direction?: string | null;
    entryPrice?: number | null;
    stopLoss?: number | null;
    takeProfit?: number | null;
    size?: number | null;
    timeframe?: string;
  }
): Record<string, unknown> | null {
  return buildSetupSnapshot({
    source: 'manual',
    approvalPath: 'unknown',
    tradeOrigin: 'broker_sync',
    reasoning:
      'The origin of this position could not be established: it was journaled by the broker ' +
      'sync and no engine execution alert matches its entry.',
    entryPrice: input.entryPrice ?? null,
    stopLoss: input.stopLoss ?? null,
    takeProfit: input.takeProfit ?? null,
    size: input.size ?? null,
    pair: input.pair,
    timeframe: input.timeframe || '15m',
    direction: input.direction ?? null,
    decisionTrigger: 'Broker sync (origin unknown)',
  });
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
    /** Strategy the alert/plan assigned to this trade, when known. */
    strategyName?: string | null;
    /** Planned Risk:Reward, when known. */
    riskRewardRatio?: number | null;
    /** The alert that explained this trade, if any (recorded for provenance). */
    alertId?: number | string | null;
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
  let rawCandles: any[] = [];
  try {
    const { getEntryCandlesForTrade } = await import('../api/agent/services/market-data.js');
    const res = await getEntryCandlesForTrade(
      strapi, input.userId, input.pair, timeframe, input.entryTime || null, input.environment, 40
    );
    if (res && res.candles.length > 0) {
      const precision = Math.abs(Number(input.entryPrice) || 0) >= 100 ? 2 : 5;
      entryCandles = buildEntryCandles(res.candles, res.timeframe, res.resolution, 40, precision);
      // Keep the closed bars UP TO the entry time: the outcome bars that came after
      // the entry must never influence the "this setup" signature.
      rawCandles = closedCandlesUpTo(res.candles, input.entryTime || null);
    }
  } catch {
    entryCandles = null;
  }

  // The setup signature. A hand-opened trade has no engine signature, but its entry
  // window is real market context — deriving the signature from it is what lets the
  // trader create a "don't repeat this setup" rule (and lets the loss memory learn
  // from the trade). Without it every setup rule on a manual trade was impossible.
  let signature: SetupSignature | null = null;
  try {
    signature = deriveSignatureFromCandles(rawCandles, {
      strategy: input.strategyName || 'manual',
      pair: input.pair,
      timeframe,
      direction: (String(input.direction || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY'),
      entry: Number(input.entryPrice) || 0,
      stopLoss: Number(input.stopLoss) || 0,
      takeProfit: input.takeProfit != null ? Number(input.takeProfit) : undefined,
      fallbackRR: input.riskRewardRatio ?? 0,
      note: 'signature derived at sync time from the entry candle window (manual trade)',
    });
  } catch {
    signature = null;
  }

  const snapshot = buildSetupSnapshot({
    source: 'manual',
    // Journaled by the broker sync with no attributable engine alert → hand-opened.
    approvalPath: 'manual',
    tradeOrigin: 'broker_sync',
    alertId: input.alertId ?? null,
    reasoning: 'No approving thesis was recorded — this position was opened by hand on the broker, not by an engine.',
    entryPrice: input.entryPrice ?? null,
    stopLoss: input.stopLoss ?? null,
    takeProfit: input.takeProfit ?? null,
    size: input.size ?? null,
    accountBalance,
    pair: input.pair,
    timeframe,
    direction: input.direction ?? null,
    strategyName: input.strategyName ?? null,
    riskRewardRatio: input.riskRewardRatio ?? null,
    decisionTrigger: 'Manual entry (detected by trade sync)',
    signature: signature ? ({ ...signature } as Record<string, unknown>) : null,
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
 * Derive a setup signature from an entry candle window (oldest→newest).
 *
 * The window is trimmed to a sane lookback so a snapshot built long after the entry
 * is compared LIKE FOR LIKE with a live engine window (the engines use 30 bars).
 * Returns null when there is not at least one usable bar.
 */
export function deriveSignatureFromCandles(
  candles: any[],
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
): SetupSignature | null {
  const window = normalizeCandles(candles).slice(-SIGNATURE_LOOKBACK);
  if (window.length === 0) return null;
  return buildSetupSignature(window, opts);
}

/**
 * Keep only the bars that had CLOSED at (or before) `cutoff`, oldest→newest.
 *
 * `getEntryCandlesForTrade()` returns a window CENTRED on the entry time, so it
 * contains bars from after the entry. Feeding those into the signature would describe
 * the outcome instead of the setup. When no usable bar precedes the cutoff, the last
 * bar is used as-is (best effort — never blocks snapshot creation).
 */
export function closedCandlesUpTo(candles: any[], cutoff: Date | null): any[] {
  const bars = normalizeCandles(candles);
  if (!cutoff || !(cutoff instanceof Date) || Number.isNaN(cutoff.getTime())) return bars;

  const cut = cutoff.getTime();
  // Bars carry arbitrary time formats → only filter when the timestamps parse.
  const stamped = bars.filter((b: any) => {
    const t = b.time ?? b.t ?? b.timestamp ?? b.date;
    const ms = t instanceof Date ? t.getTime() : Date.parse(String(t));
    return Number.isFinite(ms);
  });
  if (stamped.length === 0) return bars; // no parseable timestamps → use the window

  const before = stamped.filter((b: any) => {
    const t = b.time ?? b.t ?? b.timestamp ?? b.date;
    const ms = t instanceof Date ? t.getTime() : Date.parse(String(t));
    return ms <= cut;
  });
  return before.length > 0 ? before : stamped.slice(0, 1);
}

/** Max bars used for a derived signature (matches the engines' live window). */
const SIGNATURE_LOOKBACK = 30;

/** Coerce candles (long or short field names) into `{ open, high, low, close, volume }`. */
function normalizeCandles(candles: any[]): any[] {
  if (!Array.isArray(candles)) return [];
  return candles
    .map((c: any) => {
      const open = Number(c?.open ?? c?.o);
      const high = Number(c?.high ?? c?.h);
      const low = Number(c?.low ?? c?.l);
      const close = Number(c?.close ?? c?.c);
      if (![open, high, low, close].every(Number.isFinite)) return null;
      const out: any = { open, high, low, close, volume: Number(c?.volume ?? c?.v) || 0 };
      const t = c?.time ?? c?.t ?? c?.timestamp ?? c?.date;
      if (t !== undefined && t !== null) out.time = t;
      return out;
    })
    .filter(Boolean);
}

/**
 * Human-readable description of who approved a trade, for UI provenance
 * (e.g. "AI Monitor (78% confidence)").
 */
export function describeSetupSource(snapshot: any): string {
  if (!snapshot || typeof snapshot !== 'object') return 'Unknown';

  // An origin that could not be established is reported as such — never as "Manual"
  // (which would falsely blame/imply the trader opened it by hand).
  if (snapshot.approvalPath === 'unknown') {
    return 'Unknown (origin could not be established)';
  }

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

  // An engine entry whose snapshot was rebuilt by the sync is still automated — say so,
  // so the UI/AI never reads it as a hand-opened trade.
  const automation =
    snapshot.tradeOrigin === 'engine' && snapshot.source !== 'manual' ? ' — automated' : '';

  const confidence =
    typeof snapshot.confidence === 'number' && Number.isFinite(snapshot.confidence)
      ? ` (${Math.round(snapshot.confidence)}% confidence)`
      : '';

  return `${label}${automation}${confidence}`;
}

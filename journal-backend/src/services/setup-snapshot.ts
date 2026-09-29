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
export type SetupSource = 'ai-monitor' | 'auto-trader' | 'price-engine';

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
          : 'Unknown';

  const confidence =
    typeof snapshot.confidence === 'number' && Number.isFinite(snapshot.confidence)
      ? ` (${Math.round(snapshot.confidence)}% confidence)`
      : '';

  return `${label}${confidence}`;
}

/**
 * Position-sizing helpers shared by the live engines
 * (Price Engine, AI Monitor, mentor/Agent and AI-Trader).
 *
 * IMPORTANT — Capital.com's deal `size` is expressed in UNITS OF THE UNDERLYING,
 * not lots. The dollar amount at risk is therefore `size × |entry − SL|` with a
 * factor of exactly 1.0 (verified against real executed trades across forex,
 * gold, oil and indices — see the note on `getDealingRules()` in
 * api/ai-trader/services/ai-trader.ts). So the risk-correct size is simply
 * `riskAmount / priceRisk`; there is NO contract-size / pip-value conversion.
 *
 * Because `size` is in units, hard-capping it to an arbitrary number (the old
 * `Math.min(size, 10)` / `size > 100`) treated it like "lots" and under-sized
 * forex/gold/index trades by orders of magnitude. The helpers below replace those
 * caps with an instrument-agnostic NOTIONAL ceiling.
 */

/**
 * Sanity ceiling on a single position's NOTIONAL exposure, expressed as a
 * multiple of the account balance (i.e. implicit leverage).
 *
 * This is NOT used to scale a position down from the user's configured risk % —
 * the risk is already correct (`size × priceRisk = riskAmount`). It only guards
 * against absurd sizes produced by a pathologically tight stop loss. Normal
 * risk-based trades sit well below this ceiling, so it never affects them.
 */
export const MAX_POSITION_LEVERAGE = 30;

/**
 * Loose upper bound for a requested deal size, used to reject obviously invalid
 * API input. This is a sanity limit only — the real per-instrument maximum is
 * enforced by Capital.com's dealing rules.
 */
export const MAX_REQUESTED_SIZE = 10_000_000;

/**
 * Cap a risk-based position size so its notional (`size × price`) never exceeds
 * `accountBalance × maxLeverage`. Returns the size unchanged when it is already
 * within the ceiling.
 *
 * @param size           risk-based size (`riskAmount / priceRisk`)
 * @param price          entry price of the instrument
 * @param accountBalance account balance in the account currency
 * @param maxLeverage    optional override of the leverage ceiling
 */
export function capSizeByNotional(
  size: number,
  price: number,
  accountBalance: number,
  maxLeverage: number = MAX_POSITION_LEVERAGE
): { size: number; capped: boolean } {
  if (!(size > 0) || !(price > 0) || !(accountBalance > 0) || !(maxLeverage > 0)) {
    return { size, capped: false };
  }
  const maxSize = (accountBalance * maxLeverage) / price;
  if (size <= maxSize) return { size, capped: false };
  return { size: Math.floor(maxSize * 100) / 100, capped: true };
}

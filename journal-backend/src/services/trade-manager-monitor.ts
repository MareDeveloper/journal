/**
 * Trade Manager Monitor
 *
 * Realized partial-TP + stop-loss-to-breakeven (BE) execution monitor.
 *
 * Every closed Capital.com trade is recorded by the existing trade-sync as a
 * journal trade with `setup_snapshot` (which carries `partialTpEnabled` from the
 * matched ActiveZone). The broker auto-manages SL/TP for the MAIN target; this
 * monitor is responsible for the PARTIAL bookkeeping that the broker can't do:
 * when a tracked position reaches 1R, it (a) closes 50% and (b) moves SL to BE.
 *
 * It is best-effort while the WebSocket is connected (per the accepted limitation).
 *
 * EXECUTION PATH
 *   - Attaches to CapitalStream via addOnTickListener (same tick feed as PE/Auto-Trader).
 *   - On each tick, checks tracked positions for partial-target hits.
 *   - Uses ai-trader's closePosition()/modifyPosition() through the global,
 *     rate-limited executeWithRetry — never exceeds the 3 req/s bucket.
 *   - Reads partialTpEnabled from the tracked position's stored zone metadata.
 */

import { getCapitalStream } from './capital-stream';

/**
 * Normalize a Capital.com epic for comparison. The tracked position stores the
 * short/resolved form (e.g. "GOLD", "US500", "EURUSD"), while the WebSocket tick
 * feed emits the full epic (e.g. "CS.D.GOLD.TODAY.IP", "CS.D.US500.TODAY.IP").
 * Without stripping the "CS.D." prefix and the ".TODAY/.SPOT/.WEEKLY/.MONTHLY"
 * suffix the two never match, so partial-TP + BE would silently never fire.
 * This mirrors the normalizeEpic() used in price-engine / auto-trader / market-data.
 */
function normalizeEpic(epic: string | undefined | null): string {
  return (epic || '')
    .toUpperCase()
    .replace(/^CS\.D\./, '')
    .replace(/\.(?:TODAY|SPOT|WEEKLY|MONTHLY)\..+$/, '');
}

interface TrackedRule {
  userId: number;
  environment: 'demo' | 'real';
  epic: string;
  positionId: string;
  direction: 'BUY' | 'SELL';
  entryLevel: number;
  stopLoss: number;
  /** Main take-profit level (broker-managed). Used to compute trailing-SL levels. */
  takeProfit: number;
  partialTpEnabled: boolean;
  size: number;
  /** Set true once the 1R partial has been executed for this position. */
  partialDone: boolean;
  /**
   * Trailing-SL stage (only meaningful once `partialDone` is true):
   *   0 = partial not done / breakeven not yet applied
   *   1 = SL at breakeven (entry); waiting for 50% of profit
   *   2 = SL at 25% of profit; waiting for 75% of profit
   *   3 = SL at 50% of profit; trailing complete
   * Initialized to 0 by `trackPosition()` — callers need not provide it.
   */
  trailStage?: number;
  /** Snapshot of the setup/zone that generated this position (for setup_snapshot). */
  setupSnapshot?: any;
}

/** Tracks positions that still need partial-TP handling. */
const tracked = new Map<string, TrackedRule>();
const log = (strapi: any, msg: string) => strapi?.log?.info?.(`[TradeManager] ${msg}`);

/** Module-level state so callers can toggle the monitor on/off. */
let enabled = true;

export function setTradeManagerEnabled(flag: boolean): void {
  enabled = flag;
}
export function isTradeManagerEnabled(): boolean {
  return enabled;
}

let removeListener: (() => void) | null = null;

/**
 * Register / replace the partial-TP state for an open position.
 * Call this right after a trade that should be partially managed executes.
 * Passing setupSnapshot lets the eventual journal trade carry partialTpEnabled.
 */
export function trackPosition(rule: TrackedRule): void {
  const key = `${rule.userId}:${rule.positionId}:${rule.epic}`;
  rule.partialDone = false;
  rule.trailStage = 0;
  tracked.set(key, rule);
}

/** Remove tracking (e.g. position fully closed by broker SL/TP). */
export function untrackPosition(userId: number, positionId: string, epic: string): void {
  tracked.delete(`${userId}:${positionId}:${epic}`);
}

export function getTrackedCount(): number {
  return tracked.size;
}

/**
 * Retrieve the stored setup snapshot for a closed position (matched by positionId + epic).
 * Trade-sync calls this when a Capital.com position closes so the journal trade
 * carries the snapshot (winning setup / anti-pattern linkage for the Learning Engine).
 */
export function getSetupSnapshot(
  userId: number,
  positionId: string,
  epic?: string
): any | null {
  // Try exact keys first.
  const exactKeys = [
    epic ? `${userId}:${positionId}:${epic}` : null,
    `${userId}:${positionId}`,
  ].filter(Boolean) as string[];

  for (const key of exactKeys) {
    const rule = tracked.get(key);
    if (rule?.setupSnapshot) return rule.setupSnapshot;
  }

  // Fallback: scan for any key matching "userId:positionId:*" (epic-agnostic).
  const prefix = `${userId}:${positionId}:`;
  for (const [key, rule] of tracked.entries()) {
    if (key.startsWith(prefix) && rule?.setupSnapshot) return rule.setupSnapshot;
  }
  return null;
}

/**
 * Clean up tracking for a position that has been fully closed by the broker.
 * Called by trade-sync after it processes a closed transaction.
 */
export function untrackClosedPosition(userId: number, positionId: string, epic?: string): void {
  if (epic) tracked.delete(`${userId}:${positionId}:${epic}`);
  tracked.delete(`${userId}:${positionId}`);
}

/**
 * Initialize the Trade Manager. Attaches to the CapitalStream WS tick feed.
 * Idempotent — safe to call repeatedly (replaces listener).
 */
export async function initializeTradeManager(strapi: any): Promise<void> {
  const stream = getCapitalStream();
  if (!stream) {
    strapi.log.warn('[TradeManager] CapitalStream not ready yet; deferred.');
    return;
  }

  // Replace prior listener to avoid duplicates on re-init.
  if (removeListener) {
    removeListener();
    removeListener = null;
  }

  removeListener = stream.addOnTickListener(async (tick: any) => {
    await processTick(strapi, tick);
  });

  log(strapi, `Trade Manager initialized (${tracked.size} tracked positions).`);
}

/**
 * WS tick handler — scans tracked positions for partial-target hits.
 */
async function processTick(strapi: any, tick: { epic: string; bid: number; ask: number; timestamp: number }): Promise<void> {
  if (!enabled) return;

  for (const [key, rule] of tracked.entries()) {
    if (!rule.partialTpEnabled) continue;
    // Match by epic (positionId/epic are stable identities). Normalize both sides
    // so the short tracked epic matches Capital.com's full tick epic format.
    if (normalizeEpic(rule.epic) !== normalizeEpic(tick.epic)) continue;

    // Once the 1R partial + breakeven have fired, keep trailing the SL as price
    // moves further into profit (no-op until `trailStage` is advanced).
    if (rule.partialDone) {
      await trailStop(strapi, rule, tick);
      continue;
    }

    const risk = Math.abs(rule.entryLevel - rule.stopLoss);
    if (risk <= 0) continue;

    // First target at 1R.
    const firstTarget =
      rule.direction === 'BUY' ? rule.entryLevel + risk : rule.entryLevel - risk;

    let hit = false;
    if (rule.direction === 'BUY' && tick.bid >= firstTarget) hit = true;
    if (rule.direction === 'SELL' && tick.bid <= firstTarget) hit = true;
    if (!hit) continue;

    // Execute partial: close 50% + move SL to breakeven (entry).
    rule.partialDone = true; // set before awaiting to avoid duplicate ticks firing
    log(strapi, `🎯 ${rule.direction} ${rule.epic} hit 1R (${tick.bid.toFixed(5)}). Closing 50%, moving SL to BE.`);

    // Close 50% (best-effort; failure doesn't block the BE move).
    try {
      await closeHalf(strapi, rule);
    } catch (err: any) {
      strapi.log.warn(`[TradeManager] Partial close failed for ${rule.positionId}: ${err.message}`);
    }

    // Move SL to breakeven (entry).
    try {
      await moveStopLoss(strapi, rule, rule.entryLevel);
    } catch (err: any) {
      strapi.log.warn(`[TradeManager] SL→BE move failed for ${rule.positionId}: ${err.message}`);
    }

    // Trailing is now active: SL is at breakeven (stage 1).
    rule.trailStage = 1;
  }
}

/**
 * Close roughly half of a position via ai-trader's rate-limited wrapper.
 *
 * The nominal "close 50%" is `rule.size / 2`, but that value must be a valid deal
 * size for the instrument (a multiple of the dealing-rules increment and at least
 * `minDealSize`), otherwise Capital.com rejects the partial close. We round the
 * half DOWN to a valid increment and skip the partial close entirely (moving
 * straight to SL→breakeven) when a valid partial isn't possible — e.g. a
 * minimum-sized position that can't be split any further.
 */
async function closeHalf(strapi: any, rule: TrackedRule): Promise<void> {
  const { closePosition, getDealingRules, adjustSizeForDealingRules } =
    await import('../api/ai-trader/services/ai-trader.js');

  const rules = await getDealingRules(strapi, rule.userId, rule.environment, rule.epic);
  const half = rule.size / 2;
  const { adjustedSize, belowMinimum } = adjustSizeForDealingRules(half, rules.minDealSize, rules.increment);

  // A valid partial must be > 0, strictly less than the full position, and leave a
  // remainder that is itself >= minDealSize (Capital.com rejects otherwise).
  const remaining = rule.size - adjustedSize;
  if (belowMinimum || adjustedSize <= 0 || adjustedSize >= rule.size || remaining < rules.minDealSize) {
    strapi.log.warn(
      `[TradeManager] Skipping partial close for ${rule.positionId}: half ${half} is not a valid deal size ` +
        `(min=${rules.minDealSize}, inc=${rules.increment}). Moving SL to BE only.`
    );
    return;
  }

  const res = await closePosition(strapi, rule.userId, rule.environment, rule.positionId, adjustedSize);
  if (res.status !== 'CLOSED') {
    strapi.log.warn(`[TradeManager] closePosition returned ${res.status}: ${res.reason}.`);
  }
}

/** Move the stop loss to a specific level via ai-trader's rate-limited wrapper. */
async function moveStopLoss(strapi: any, rule: TrackedRule, level: number): Promise<void> {
  const { modifyPosition } = await import('../api/ai-trader/services/ai-trader.js');
  const res = await modifyPosition(strapi, rule.userId, rule.environment, rule.positionId, { stopLoss: level });
  if (res.status !== 'MODIFIED') {
    strapi.log.warn(`[TradeManager] modifyPosition returned ${res.status}: ${res.reason}.`);
  }
}

/**
 * Trailing stop after the 1R partial has fired. "Profit" is the full entry→TP
 * distance. As price climbs deeper into profit we ratchet the SL up to lock in a
 * growing fraction of it:
 *
 *   at 50% of profit → SL to 25% of profit
 *   at 75% of profit → SL to 50% of profit
 *
 * Each step is guarded by `trailStage` so it fires at most once and never moves the
 * SL backwards. If the price pulls back and touches the SL, the locked profit is kept.
 */
async function trailStop(strapi: any, rule: TrackedRule, tick: { bid: number }): Promise<void> {
  // Not ready to trail yet (partial/breakeven still in flight).
  const stage = rule.trailStage ?? 0;
  if (stage < 1) return;

  const tp = rule.takeProfit;
  if (!tp || tp <= 0) return;
  const profit = Math.abs(tp - rule.entryLevel);
  if (profit <= 0) return;

  const isBuy = rule.direction === 'BUY';
  // Level N% into profit (positive offset from entry toward TP).
  const profitLevel = (pct: number) =>
    isBuy ? rule.entryLevel + profit * pct : rule.entryLevel - profit * pct;

  // Stage 1 → 2: 50% profit → SL to 25% profit.
  if (stage <= 1) {
    const hit = isBuy ? tick.bid >= profitLevel(0.5) : tick.bid <= profitLevel(0.5);
    if (hit) {
      const sl = profitLevel(0.25);
      log(strapi, `📈 ${rule.direction} ${rule.epic} at 50% profit → SL to 25% (${sl.toFixed(5)}).`);
      await moveStopLoss(strapi, rule, sl);
      rule.trailStage = 2;
    }
  }

  // Stage 2 → 3: 75% profit → SL to 50% profit.
  if (stage <= 2) {
    const hit = isBuy ? tick.bid >= profitLevel(0.75) : tick.bid <= profitLevel(0.75);
    if (hit) {
      const sl = profitLevel(0.5);
      log(strapi, `📈 ${rule.direction} ${rule.epic} at 75% profit → SL to 50% (${sl.toFixed(5)}).`);
      await moveStopLoss(strapi, rule, sl);
      rule.trailStage = 3;
    }
  }
}

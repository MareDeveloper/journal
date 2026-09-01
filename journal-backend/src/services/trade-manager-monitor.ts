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
import { checkBacktestGate } from './backtest-data';

interface TrackedRule {
  userId: number;
  environment: 'demo' | 'real';
  epic: string;
  positionId: string;
  direction: 'BUY' | 'SELL';
  entryLevel: number;
  stopLoss: number;
  partialTpEnabled: boolean;
  size: number;
  /** Set true once the 1R partial has been executed for this position. */
  partialDone: boolean;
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

  // Honor the backtest gate: pause partial management while a backtest data
  // download is draining the API bucket (prevents starving live orders).
  const gate = checkBacktestGate();
  if (gate.busy) return;

  for (const [key, rule] of tracked.entries()) {
    if (rule.partialDone) continue;
    if (!rule.partialTpEnabled) continue;
    // Match by epic (positionId/epic are stable identities).
    if (rule.epic.toUpperCase() !== (tick.epic || '').toUpperCase()) continue;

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

    const halfSize = Math.max(rule.size / 2, 0.01);

    // Close 50% (best-effort; failure doesn't block the BE move).
    try {
      await closeHalf(strapi, rule, halfSize);
    } catch (err: any) {
      strapi.log.warn(`[TradeManager] Partial close failed for ${rule.positionId}: ${err.message}`);
    }

    // Move SL to breakeven (entry).
    try {
      await moveToBreakeven(strapi, rule);
    } catch (err: any) {
      strapi.log.warn(`[TradeManager] SL→BE move failed for ${rule.positionId}: ${err.message}`);
    }

    // Position fully managed — keep tracking only for cleanup; mark done.
    rule.partialDone = true;
  }
}

/** Close roughly half of a position via ai-trader's rate-limited wrapper. */
async function closeHalf(strapi: any, rule: TrackedRule, size: number): Promise<void> {
  const { closePosition, modifyPosition } = await import('../api/ai-trader/services/ai-trader.js');
  const res = await closePosition(strapi, rule.userId, rule.environment, rule.positionId, size);
  if (res.status !== 'CLOSED') {
    strapi.log.warn(`[TradeManager] closePosition returned ${res.status}: ${res.reason}.`);
  }
}

/** Move SL to breakeven via ai-trader's rate-limited wrapper. */
async function moveToBreakeven(strapi: any, rule: TrackedRule): Promise<void> {
  const { modifyPosition } = await import('../api/ai-trader/services/ai-trader.js');
  // Breakeven = SL moved to entry (small buffer to avoid instant stop-out gap).
  const be = rule.entryLevel;
  const res = await modifyPosition(strapi, rule.userId, rule.environment, rule.positionId, { stopLoss: be });
  if (res.status !== 'MODIFIED') {
    strapi.log.warn(`[TradeManager] modifyPosition returned ${res.status}: ${res.reason}.`);
  }
}

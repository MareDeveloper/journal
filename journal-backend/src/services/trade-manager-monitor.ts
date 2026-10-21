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

import { getCapitalStream, getCapitalStreamForEnvironment, getCapitalStreams } from './capital-stream';
import { getStyleProfile, timeframeMs as timeframeToMs } from './style-profile';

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
  /**
   * The stop level currently live on the broker. Updated on every SUCCESSFUL
   * move and used as the ratchet baseline — the SL is only ever moved in the
   * favourable direction (up for BUY, down for SELL), never backwards.
   * Initialized to `stopLoss` by `trackPosition()`.
   */
  currentStopLoss?: number;
  /** Throttle for the breakeven retry (ms since epoch). Internal. */
  lastBeAttemptAt?: number;
  /**
   * ATR(14) at entry, in price units (captured from the engine's market context).
   * Drives the volatility-aware trailing stop: after breakeven we trail the SL at
   * `price − ATR×multiplier` (BUY) / `price + ATR×multiplier` (SELL), so a routine
   * retest does not clip the position. Optional — when absent, the trailing falls
   * back to the fixed %-of-profit step.
   */
  atr?: number;
  /**
   * How far behind price the ATR trail sits (default 1.0 ATR). Internal constant
   * for now; per-strategy tuning can be added later.
   */
  atrTrailMultiplier?: number;
  /** Snapshot of the setup/zone that generated this position (for setup_snapshot). */
  setupSnapshot?: any;
  /** Trading stil strategije (scalping/day_trading/swing…) — vodi izlaznu politiku. */
  style?: string;
  /**
   * Exit profile of the governing trading style (STYLE_PROFILES).
   *
   *   'partial_1r' → 50% na 1R + SL na BE (swing/day)
   *   'full_1r'    → 100% na 1R (scalping: mali profit, spread ga pojede ako se čeka)
   *
   * Kada korisnik eksplicitno uključi `partialTpEnabled` na strategiji, taj izbor
   * POBEĐUJE profil (vidi `resolveExitPolicy`).
   */
  exitMode?: 'partial_1r' | 'full_1r';
  /** Trajanje sveće u ms (za vremenski izlaz). */
  timeframeMs?: number;
  /** Koliko sveća pozicija sme da "visi" bez profita pre nego što se zatvori (0 = off). */
  timeStopCandles?: number;
  /** Kada je pozicija otvorena (ms) — osnova za vremenski izlaz. */
  openedAt?: number;
  /** Da li je korisnik eksplicitno tražio partial TP (override profila). */
  partialTpExplicit?: boolean;
  /**
   * Zašto je Trade Manager zatvorio poziciju (piše se pre zatvaranja, čita u sync-u).
   *
   * Broker vraća `source: 'USER'` i za close koji je poslao backend, pa bez ovoga
   * journal ne bi mogao da razlikuje SL/TP od naše akcije. Vrednosti:
   * 'time_stop' | 'first_target_full' (scalping 1R izlaz).
   */
  autoCloseReason?: 'time_stop' | 'first_target_full';
  /** Ljudski opis za journal/UI (npr. "Time stop (3 candles)"). */
  autoCloseLabel?: string;
}

/** Tracks positions that still need partial-TP handling. */
const tracked = new Map<string, TrackedRule>();
const log = (strapi: any, msg: string) => strapi?.log?.info?.(`[TradeManager] ${msg}`);

/**
 * Kako izlaziti iz pozicije datog stila.
 *
 * Pravilo: strategija korisnika je iznad profila. Kada je `partialTpEnabled` eksplicitno
 * postavljen (bilo `true` ili `false`), korisnik je rekao šta želi — profil se ne meša.
 * Kada nije, stil odlučuje: scalping zatvara 100% na 1R, ostali 50% + BE.
 *
 * Pure funkcija (bez I/O) pa je direktno testabilna.
 */
export function resolveExitPolicy(input: {
  style?: string | null;
  /** Vrednost iz strategije: true/false kada je korisnik eksplicitno izabrao. */
  partialTpEnabled?: boolean | null;
  /** Trajanje sveće u ms (za time-stop). */
  timeframeMs?: number;
}): { exitMode: 'partial_1r' | 'full_1r'; enablePartialTp: boolean; trailAtrMultiplier: number; timeStopMs: number } {
  const profile = getStyleProfile(input.style);

  // Eksplicitna korisnikova odluka pobeđuje profil.
  if (input.partialTpEnabled === true) {
    return {
      exitMode: 'partial_1r',
      enablePartialTp: true,
      trailAtrMultiplier: profile.trailAtrMult,
      timeStopMs: (input.timeframeMs || 0) * profile.timeStopCandles,
    };
  }
  if (input.partialTpEnabled === false) {
    // Korisnik NE želi partial — pozicija ide ka glavnom TP-u (nema 1R akcije).
    return {
      exitMode: 'partial_1r',
      enablePartialTp: false,
      trailAtrMultiplier: profile.trailAtrMult,
      timeStopMs: (input.timeframeMs || 0) * profile.timeStopCandles,
    };
  }

  return {
    exitMode: profile.exitMode,
    enablePartialTp: true,
    trailAtrMultiplier: profile.trailAtrMult,
    timeStopMs: (input.timeframeMs || 0) * profile.timeStopCandles,
  };
}

/**
 * Vremenski izlaz: treba li zatvoriti poziciju jer se ne pomera u plusu dovoljno dugo?
 *
 * Scalping ne sme da "visi" 2h na 5m grafiku — kapital i pažnja se troše. Pure funkcija.
 *
 * @returns 'close' kada je istekao time-stop i pozicija NIJE u plusu, inače null.
 */
export function timeStopDecision(
  rule: {
    direction: 'BUY' | 'SELL';
    entryLevel: number;
    openedAt?: number;
    timeStopCandles?: number;
    timeframeMs?: number;
  },
  price: number,
  now: number = Date.now()
): 'close' | null {
  const candles = Number(rule.timeStopCandles) || 0;
  const tf = Number(rule.timeframeMs) || 0;
  const opened = Number(rule.openedAt) || 0;
  if (candles <= 0 || tf <= 0 || opened <= 0) return null;
  if (now - opened < candles * tf) return null;

  const inProfit = rule.direction === 'BUY' ? price > rule.entryLevel : price < rule.entryLevel;
  return inProfit ? null : 'close';
}


// ---------------------------------------------------------------
// WS SUBSCRIPTION MANAGEMENT
// ---------------------------------------------------------------
// The monitor LISTENS to the tick feed, but Capital only STREAMS data for epics
// that are SUBSCRIBED. If nothing else has the epic subscribed (e.g. auto-trade
// is OFF and the Price Engine has no zones for it), no ticks arrive and the 1R
// partial / breakeven NEVER fires — the monitor is effectively deaf. So we make
// sure every tracked epic is subscribed, and release it when no longer needed.
//
// The subscription set is SHARED with the engines, so we ref-count only the
// epics WE add and never unsubscribe one another consumer still needs.
const epicSubRefCount = new Map<string, number>();

function ensureEpicSubscribed(strapi: any, epic: string, environment: 'demo' | 'real' = 'demo'): void {
  const key = normalizeEpic(epic);
  if (!key) return;
  const next = (epicSubRefCount.get(key) || 0) + 1;
  epicSubRefCount.set(key, next);
  if (next === 1) {
    // Always take OUR OWN reference on the stream for THIS position's environment
    // (even if an engine already subscribed) so our later release cannot drop someone
    // else's subscription. The stream ref-counts, so a duplicate subscribe is safe.
    const stream = getCapitalStreamForEnvironment(environment);
    if (stream) {
      const ok = stream.subscribe(key);
      log(strapi, `📡 Subscribed to ${key} on ${environment} so the monitor receives its ticks (ok=${ok}).`);
    }
  }
}

function releaseEpicSubscription(strapi: any, epic: string, environment: 'demo' | 'real' = 'demo'): void {
  const key = normalizeEpic(epic);
  if (!key) return;
  const next = (epicSubRefCount.get(key) || 0) - 1;
  if (next > 0) {
    epicSubRefCount.set(key, next);
    return;
  }
  epicSubRefCount.delete(key);

  // SAFETY: never drop the shared stream subscription while an ENGINE still needs
  // this EPIC. The Trade Manager is the only consumer that releases on position
  // close; the Price Engine / Auto-Trader keep their own reference for as long as
  // they have a zone/config for the EPIC. If either still needs it, KEEP the feed
  // (otherwise the engines go dark and their logs/trading silently stop).
  if (isEpicNeededByEngines(strapi, key)) {
    log(strapi, `📡 Keeping ${key} subscribed — still used by an engine.`);
    return;
  }

  // Release exactly the reference we took, on this position's environment stream.
  const stream = getCapitalStreamForEnvironment(environment) || getCapitalStream();
  if (stream) {
    stream.unsubscribe(key);
    log(strapi, `📡 Released tick subscription for ${key} (no more tracked positions).`);
  }
}

/**
 * True when the Price Engine or the Auto-Trader still needs this EPIC's tick feed.
 * Checked before the Trade Manager unsubscribes, so we never steal a subscription
 * the engines depend on (which left the engines deaf after a position closed).
 */
function isEpicNeededByEngines(strapi: any, epicKey: string): boolean {
  try {
    const { getAutoTrader } = require('./auto-trader');
    const at = getAutoTrader?.();
    if (at?.getActiveConfigs) {
      const needed = at.getActiveConfigs().some(
        (c: any) => normalizeEpic(c?.epic) === epicKey
      );
      if (needed) return true;
    }
  } catch {
    // If we cannot tell, be conservative: assume it may be needed.
    return true;
  }

  try {
    const { getPriceEngine } = require('./price-engine');
    const pe = getPriceEngine?.();
    if (pe?.getActiveZoneEpics) {
      const needed = pe.getActiveZoneEpics().some(
        (e: string) => normalizeEpic(e) === epicKey
      );
      if (needed) return true;
    }
  } catch {
    // best-effort
  }

  return false;
}

// ---------------------------------------------------------------
// PERSISTENCE (survive restarts)
// ---------------------------------------------------------------
// `tracked` is in-memory, so before this a restart/redeploy silently dropped
// every open position from partial-TP + breakeven management. We mirror the map
// onto the user record (field `tracked_positions`) and rehydrate it on boot.
let strapiRef: any = null;
let persistTimer: NodeJS.Timeout | null = null;
const PERSIST_DEBOUNCE_MS = 3000;

/** Users that currently have (or recently had) a persisted row — used to clear. */
const persistedUserIds = new Set<number>();

/** Schedule a debounced write of the tracked map to the DB (per user). */
function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistAll();
  }, PERSIST_DEBOUNCE_MS);
  // Don't keep the process alive just for a flush.
  if (typeof persistTimer.unref === 'function') persistTimer.unref();
}

/** Write every tracked rule back onto its owning user record (best-effort). */
async function persistAll(): Promise<void> {
  if (!strapiRef) return;
  const byUser = new Map<number, TrackedRule[]>();
  for (const rule of tracked.values()) {
    const list = byUser.get(rule.userId) || [];
    list.push(rule);
    byUser.set(rule.userId, list);
  }

  // Any user we persisted before must be written too — with an empty array when
  // their last rule was untracked/closed — otherwise a stale row would rehydrate
  // a position that no longer exists.
  for (const userId of persistedUserIds) {
    if (!byUser.has(userId)) byUser.set(userId, []);
  }

  try {
    for (const [userId, rules] of byUser.entries()) {
      await strapiRef.db.query('plugin::users-permissions.user').update({
        where: { id: userId },
        data: { tracked_positions: serializeForStorage(rules) },
      });
      persistedUserIds.add(userId);
    }
  } catch (err: any) {
    // Best-effort: a persistence failure must never affect trading.
    if (strapiRef?.log?.warn) {
      strapiRef.log.warn(`[TradeManager] Could not persist tracked positions: ${err.message}`);
    }
  }
}

/**
 * Persist immediately (used on untrack / explicit removal). Falls back to the
 * debounced path when strapi isn't available yet.
 */
function persistNow(): void {
  void persistAll();
}

/** Only persist the serializable fields (skip nothing — the rule is plain data). */
function serializeForStorage(rules: TrackedRule[]): any[] {
  return rules.map((r) => ({ ...r }));
}

/**
 * Rehydrate tracked positions from the DB on startup, so a restart/redeploy does
 * not orphan open positions. Called by initializeTradeManager().
 */
export async function rehydrateTrackedPositions(strapi: any): Promise<number> {
  strapiRef = strapi;
  let restored = 0;
  try {
    const users = await strapi.db.query('plugin::users-permissions.user').findMany({
      select: ['id', 'tracked_positions'],
    });
    for (const user of users) {
      const list = Array.isArray(user.tracked_positions) ? user.tracked_positions : [];
      for (const rule of list) {
        if (!rule?.positionId || !rule?.epic || !rule?.userId) continue;
        // Fill defaults for any fields added after this rule was persisted.
        rule.partialDone = rule.partialDone === true;
        rule.trailStage = rule.trailStage ?? 0;
        rule.currentStopLoss = rule.currentStopLoss ?? rule.stopLoss;
        // Ne pretvaraj 'nije postavljeno' u `true`: nedefinisano znači "profil stila
        // odlučuje", a eksplicitno `false` poštuje korisnikov izbor.
        if (rule.partialTpEnabled === undefined) {
          rule.partialTpEnabled = !getStyleProfile((rule as any).style).exitMode.startsWith('full');
        }
        tracked.set(`${rule.userId}:${rule.positionId}:${rule.epic}`, rule as TrackedRule);
        // Re-subscribe so ticks flow after a restart (the WS set is rebuilt on
        // reconnect too, but this covers an already-connected stream).
        if (rule.partialTpEnabled) ensureEpicSubscribed(strapi, rule.epic, (rule as any).environment === 'real' ? 'real' : 'demo');
        // Remember this user so that untracking the last rule later writes an
        // EMPTY array (clearing the DB row) instead of being skipped.
        persistedUserIds.add(rule.userId);
        restored++;
      }
    }
  } catch (err: any) {
    strapi.log.warn(`[TradeManager] Could not rehydrate tracked positions: ${err.message}`);
  }
  if (restored > 0) {
    strapi.log.info(`[TradeManager] ♻️ Rehydrated ${restored} tracked position(s) after restart.`);
  }
  return restored;
}

// ---------------------------------------------------------------
// AUTO-ADOPT OPEN POSITIONS (self-healing)
// ---------------------------------------------------------------
// Positions opened BEFORE tracking existed (or that a restart/crash missed) were
// never managed. On startup — and then on a slow interval — we reconcile the
// broker's open positions against the tracked map and start tracking anything
// missing, using its REAL dealId/entry/SL/TP from GET /positions.
//
// RATE-LIMIT DISCIPLINE (Capital allows ~3 req/s):
//   • ONE GET /positions per user per pass (goes through the shared limiter).
//   • Runs at most once on startup + on a slow interval (default 3 min) — never
//     per-tick.
//   • No extra API call per position: re-anchoring is skipped for adopted
//     positions (we use the broker's own entry/SL/TP as-is).
const ADOPT_INTERVAL_MS = 3 * 60 * 1000;
let adoptTimer: NodeJS.Timeout | null = null;

/**
 * Pure guard: can this broker position be tracked for partial TP + BE?
 * Needs a positive entry and a usable SL (entry != SL) so a 1R baseline exists.
 * Exported for unit testing.
 */
export function isAdoptablePosition(pos: any): {
  ok: boolean;
  entry: number;
  stopLoss: number;
  reason: string;
} {
  const entry = Number(pos?.entryLevel);
  const stopLoss = Number(pos?.stopLoss);
  if (!Number.isFinite(entry) || entry <= 0) {
    return { ok: false, entry, stopLoss, reason: `invalid entry (${pos?.entryLevel})` };
  }
  if (!Number.isFinite(stopLoss) || stopLoss <= 0) {
    return { ok: false, entry, stopLoss, reason: `no SL (${pos?.stopLoss})` };
  }
  if (Math.abs(entry - stopLoss) <= 0) {
    return { ok: false, entry, stopLoss, reason: `entry equals SL` };
  }
  return { ok: true, entry, stopLoss, reason: '' };
}

/**
 * Reconcile open broker positions with the tracked map; adopt the missing ones.
 * Best-effort and rate-limited. Returns how many positions were newly adopted.
 */
export async function adoptOpenPositions(strapi: any): Promise<number> {
  if (!strapiRef) strapiRef = strapi;
  let adopted = 0;

  let users: any[] = [];
  try {
    users = await strapi.db.query('plugin::users-permissions.user').findMany({
      // Only users whose engines can trade (they have a monitor/plan).
      where: { ai_monitor_enabled: true },
    });
  } catch (err: any) {
    strapi.log.warn(`[TradeManager] adopt: could not list users: ${err.message}`);
    return 0;
  }
  if (!Array.isArray(users) || users.length === 0) return 0;

  const { getOpenPositions } = await import('../api/ai-trader/services/ai-trader.js');
  const { resolveEpic } = await import('../api/agent/services/market-data.js');

  for (const user of users) {
    const userId: number = user.id;
    const environment: 'demo' | 'real' = user.ai_trader_environment === 'real' ? 'real' : 'demo';

    let openPositions: any[] = [];
    try {
      // Single, rate-limited list call per user.
      openPositions = await getOpenPositions(strapi, userId, environment);
    } catch (err: any) {
      strapi.log.warn(`[TradeManager] adopt: could not fetch open positions for user ${userId}: ${err.message}`);
      continue;
    }

    // Build the set of already-tracked positionIds for this user (any epic).
    const alreadyTracked = new Set<string>();
    for (const rule of tracked.values()) {
      if (rule.userId === userId) alreadyTracked.add(rule.positionId);
    }

    // RECONCILE: untrack anything we're tracking that the broker no longer lists
    // (closed by SL/TP/manually). Runs EVEN WHEN there are zero open positions, so
    // a stale persisted rule (ghost) is cleaned up on startup instead of firing a
    // doomed "hit 1R" against a dead dealId on the first tick.
    //
    // SAFETY: never untrack on a SUSPICIOUS response. A transient/partial broker
    // reply that lists no positions while we DO have tracked rules for this user
    // would otherwise wipe every rule (and unsubscribe their EPICs). We only trust an
    // empty list when we have nothing to lose (no tracked rules for this user).
    const openIds = new Set(openPositions.map((p) => String(p.positionId || '')));
    const trackedForUserBefore = Array.from(tracked.values()).filter(r => r.userId === userId);
    if (trackedForUserBefore.length > 0 && openPositions.length === 0) {
      strapi.log.warn(
        `[TradeManager] ⚠️ Broker listed 0 open positions but ${trackedForUserBefore.length} rule(s) are tracked ` +
        `— treating as a suspicious/transient response and SKIPPING reconcile this sweep.`
      );
    } else {
      for (const rule of Array.from(tracked.values())) {
        if (rule.userId === userId && !openIds.has(rule.positionId)) {
          strapi.log.info(
            `[TradeManager] 🧹 Position ${rule.positionId} (${rule.epic}) is no longer open — untracking.`
          );
          untrackPosition(rule.userId, rule.positionId, rule.epic);
          alreadyTracked.delete(rule.positionId);
        }
      }
    }

    if (openPositions.length === 0) continue;

    for (const pos of openPositions) {
      const positionId = String(pos.positionId || '');
      if (!positionId) continue;

      // ---- SAFETY NET: already-tracked position that is ALREADY past 1R --------
      // If the WebSocket was down when price crossed 1R, the live tick handler
      // never fired. We compute the current price from the broker's own position
      // data (upl / size) — NO extra API call — and take the missed action here.
      if (alreadyTracked.has(positionId)) {
        const rule = Array.from(tracked.values()).find(
          (r) => r.userId === userId && r.positionId === positionId
        );
        if (rule && rule.partialTpEnabled && !rule.partialDone) {
          const current = deriveCurrentPrice(pos);
          if (current !== null && hasHitFirstTarget(rule, current)) {
            strapi.log.warn(
              `[TradeManager] 🩹 Safety net: ${rule.epic} ${positionId} is past 1R ` +
              `(price ${current.toFixed(5)}) — firing the missed partial + breakeven.`
            );
            await firePartialAndBreakeven(strapi, rule, current);
          }
        }
        continue;
      }

      // Pure guard: needs a positive entry AND a usable SL (entry != SL) so a
      // real 1R baseline exists. Without it the rule can never fire correctly.
      const check = isAdoptablePosition(pos);
      if (!check.ok) {
        strapi.log.info(`[TradeManager] adopt: skipping ${pos.epic} ${positionId} — ${check.reason}.`);
        continue;
      }
      const entry = check.entry;
      const sl = check.stopLoss;

      // Resolve the short epic for tick matching (falls back to the broker epic).
      let epic = pos.epic || pos.pair || '';
      try {
        const resolved = await resolveEpic(strapi, userId, pos.pair || pos.epic);
        if (resolved) epic = resolved;
      } catch {
        // keep the broker epic
      }

      // Honour the governing strategy's partialTpEnabled. `undefined` = strategija se
      // nije izjasnila → TradeManager koristi profil stila (vidi trackPosition).
      let partialTpEnabled: boolean | undefined = undefined;
      let partialTpExplicit = false;
      try {
        const pairUpper = String(pos.pair || '').toUpperCase();
        const strategies: any[] = Array.isArray(user.trading_plan?.strategies)
          ? user.trading_plan.strategies
          : [];
        const governing = strategies.find((s: any) => {
          if (!s || s.active === false) return false;
          const pairs = Array.isArray(s.pairs) ? s.pairs : [];
          return pairs.length === 0 ||
            pairs.some((p: string) => String(p).toUpperCase() === pairUpper);
        });
        if (governing) {
          partialTpEnabled = governing.partialTpEnabled === false ? false : undefined;
          partialTpExplicit = governing.partialTpExplicit === true;
        }
      } catch {
        partialTpEnabled = undefined;
      }

      // Best-effort ATR estimate so the adopted position still gets an ATR trail.
      let adoptedAtr: number | undefined;
      try {
        const { getMarketContext } = await import('../api/agent/services/market-data.js');
        const { calculateATRFromCandles } = await import('./sl-tp-calculator.js');
        const ctx = await getMarketContext(strapi, userId, pos.pair || epic, '15m', environment);
        if (ctx?.candles && ctx.candles.length > 1) {
          const a = calculateATRFromCandles(ctx.candles, 14);
          if (Number.isFinite(a) && a > 0) adoptedAtr = a;
        }
      } catch {
        adoptedAtr = undefined;
      }

      trackPosition({
        userId,
        environment,
        epic,
        positionId,
        direction: (pos.direction === 'SELL' ? 'SELL' : 'BUY'),
        entryLevel: entry,
        stopLoss: sl,
        takeProfit: Number(pos.takeProfit) || 0,
        partialTpEnabled,
        partialTpExplicit,
        size: Number(pos.size) || 0,
        partialDone: false,
        atr: adoptedAtr,
      });
      adopted++;
      strapi.log.info(
        `[TradeManager] 🩹 Adopted existing position ${positionId} (${pos.pair || epic}) for partial TP + BE ` +
        `(partialTpEnabled=${partialTpEnabled}).`
      );
    }
  }

  if (adopted > 0) {
    strapi.log.info(`[TradeManager] 🩹 Adopted ${adopted} pre-existing open position(s).`);
  }
  return adopted;
}

/**
 * Pure: derive the current price of a position from the broker's own data, so a
 * missed 1R can be caught WITHOUT an extra quote call. Capital's `upl` is the
 * unrealised P&L in account currency; price moves ~upl / size for these CFDs
 * (verified factor 1.0 for the instruments this app trades).
 * Returns null when it cannot be derived safely.
 */
export function deriveCurrentPrice(pos: any): number | null {
  const entry = Number(pos?.entryLevel);
  const size = Number(pos?.size);
  const upl = Number(pos?.upl ?? pos?.pnl);
  if (!Number.isFinite(entry) || !Number.isFinite(size) || size <= 0) return null;
  if (!Number.isFinite(upl)) return null;
  const dir = pos?.direction === 'SELL' ? -1 : 1;
  const current = entry + (upl / size) * dir;
  return Number.isFinite(current) ? current : null;
}

/** Pure: has this rule's price reached its 1R first target? */
export function hasHitFirstTarget(rule: { direction: 'BUY' | 'SELL'; entryLevel: number; stopLoss: number }, price: number): boolean {
  const risk = Math.abs(rule.entryLevel - rule.stopLoss);
  if (risk <= 0) return false;
  const firstTarget = rule.direction === 'BUY' ? rule.entryLevel + risk : rule.entryLevel - risk;
  // Epsilon guards floating-point residue (e.g. 4170.05 + 12.89 = 4182.9400000005)
  // so a price exactly AT the trigger fires.
  const EPS = Math.max(1e-9, Math.abs(firstTarget) * 1e-9);
  return rule.direction === 'BUY' ? price >= firstTarget - EPS : price <= firstTarget + EPS;
}

/** Start the periodic auto-adopt sweep (idempotent). */
function startAdoptSweep(strapi: any): void {
  if (adoptTimer) return;
  adoptTimer = setInterval(() => {
    void adoptOpenPositions(strapi);
  }, ADOPT_INTERVAL_MS);
  if (typeof adoptTimer.unref === 'function') adoptTimer.unref();
}

/** Module-level state so callers can toggle the monitor on/off. */
let enabled = true;

export function setTradeManagerEnabled(flag: boolean): void {
  enabled = flag;
}
export function isTradeManagerEnabled(): boolean {
  return enabled;
}

let removeListener: (() => void) | null = null;
/** One tick-listener cleanup per stream (demo + real). */
let removeListeners: Array<() => void> = [];

/**
 * Register / replace the partial-TP state for an open position.
 * Call this right after a trade that should be partially managed executes.
 * Passing setupSnapshot lets the eventual journal trade carry partialTpEnabled.
 */
export function trackPosition(rule: TrackedRule): void {
  const key = `${rule.userId}:${rule.positionId}:${rule.epic}`;
  rule.partialDone = false;
  rule.trailStage = 0;
  rule.openedAt = rule.openedAt || Date.now();

  // IZLAZ PO STILU: scalping zatvara 100% na 1R i prati tesniji ATR trail; ostali
  // stilovi ostaju na 50% @1R + BE. Eksplicitna `partialTpEnabled` postavka korisnika
  // pobeđuje profil (resolveExitPolicy).
  const policy = resolveExitPolicy({
    style: (rule.setupSnapshot as any)?.style || (rule as any).style,
    partialTpEnabled: rule.partialTpExplicit ? rule.partialTpEnabled : undefined,
    timeframeMs: rule.timeframeMs,
  });
  rule.exitMode = policy.exitMode;
  rule.partialTpEnabled = policy.enablePartialTp;
  rule.timeStopCandles = rule.timeStopCandles ?? (policy.timeStopMs > 0 && rule.timeframeMs
    ? Math.round(policy.timeStopMs / rule.timeframeMs)
    : 0);

  // Default the ATR trail distance from the style profile (scalping = 0.5×ATR).
  if (rule.atrTrailMultiplier === undefined) rule.atrTrailMultiplier = policy.trailAtrMultiplier;
  // Ratchet baseline starts at the SL that is live right after the entry
  // (callers must pass the RE-ANCHORED SL, i.e. relative to the real fill).
  rule.currentStopLoss = rule.stopLoss;
  tracked.set(key, rule);
  // Make sure we actually RECEIVE ticks for this epic — otherwise the monitor is
  // deaf and the 1R partial / breakeven never fires.
  if (rule.partialTpEnabled || (rule.timeStopCandles || 0) > 0) {
    ensureEpicSubscribed(strapiRef, rule.epic, rule.environment);
  }
  // Persist so this survives a restart/redeploy (see rehydrateTrackedPositions).
  schedulePersist();
}

/** Remove tracking (e.g. position fully closed by broker SL/TP). */
export function untrackPosition(userId: number, positionId: string, epic: string): void {
  const key = `${userId}:${positionId}:${epic}`;
  const rule = tracked.get(key);
  tracked.delete(key);
  if (rule?.partialTpEnabled) releaseEpicSubscription(strapiRef, rule.epic, rule.environment);
  persistNow();
}

export function getTrackedCount(): number {
  return tracked.size;
}

/**
 * Why the Trade Manager closed this position (or null when it did not).
 *
 * Must be read by the trade sync BEFORE `untrackClosedPosition()` — the reason lives on
 * the in-memory rule and the broker only reports `USER` for a close we sent ourselves.
 */
export function getAutoCloseReason(
  userId: number,
  positionId: string,
  epic?: string
): { reason: 'time_stop' | 'first_target_full'; label: string } | null {
  const exactKeys = [
    epic ? `${userId}:${positionId}:${epic}` : null,
    `${userId}:${positionId}`,
  ].filter(Boolean) as string[];

  for (const key of exactKeys) {
    const rule = tracked.get(key);
    if (rule?.autoCloseReason) {
      return { reason: rule.autoCloseReason, label: rule.autoCloseLabel || rule.autoCloseReason };
    }
  }

  const prefix = `${userId}:${positionId}:`;
  for (const [key, rule] of tracked.entries()) {
    if (key.startsWith(prefix) && rule?.autoCloseReason) {
      return { reason: rule.autoCloseReason, label: rule.autoCloseLabel || rule.autoCloseReason };
    }
  }
  return null;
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
  const keys = [
    epic ? `${userId}:${positionId}:${epic}` : null,
    `${userId}:${positionId}`,
  ].filter(Boolean) as string[];
  for (const k of keys) {
    const rule = tracked.get(k);
    if (rule) {
      tracked.delete(k);
      if (rule.partialTpEnabled) releaseEpicSubscription(strapiRef, rule.epic, rule.environment);
    }
  }
  persistNow();
}

/**
 * Initialize the Trade Manager. Attaches to the CapitalStream WS tick feed.
 * Idempotent — safe to call repeatedly (replaces listener).
 */
export async function initializeTradeManager(strapi: any): Promise<void> {
  strapiRef = strapi;

  // Restore positions tracked before a restart/redeploy, so they keep being
  // managed for partial TP + breakeven instead of silently going unmanaged.
  await rehydrateTrackedPositions(strapi);

  // Reconcile with the broker: adopt any open position that isn't tracked yet
  // (e.g. opened before tracking existed, or missed by a restart). Rate-limited.
  try {
    await adoptOpenPositions(strapi);
  } catch (err: any) {
    strapi.log.warn(`[TradeManager] adopt on startup failed: ${err.message}`);
  }
  startAdoptSweep(strapi);

  const streams = getCapitalStreams();
  if (!streams || streams.length === 0) {
    strapi.log.warn('[TradeManager] CapitalStream not ready yet; deferred.');
    return;
  }

  // Replace prior listeners to avoid duplicates on re-init.
  for (const rm of removeListeners) {
    try { rm(); } catch { /* ignore */ }
  }
  removeListeners = [];

  // Attach to EVERY stream (demo + real) so the monitor sees ticks for positions on
  // both accounts — the old code only listened to one environment's feed.
  for (const s of streams) {
    const rm = s.addOnTickListener(async (tick: any) => {
      await processTick(strapi, tick);
    });
    removeListeners.push(rm);
  }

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

    // ── VREMENSKI IZLAZ (scalping) ─────────────────────────────────────────
    // Ako je prošlo N sveća a pozicija nije u plusu, setup je mrtav — zatvaramo je
    // umesto da čekamo SL/TP. Isto pravilo važi i pre i posle 1R akcije.
    if (timeStopDecision(rule, tick.bid) === 'close') {
      // Označi RAZLOG pre zatvaranja — broker vraća 'USER' i za naš close, pa bi
      // journal inače prikazao "Manual close" umesto "Time stop".
      rule.autoCloseReason = 'time_stop';
      rule.autoCloseLabel =
        `Time stop - ${rule.timeStopCandles} candles closed, not in profit`;
      log(strapi, `⏱️ ${rule.direction} ${rule.epic} time-stop (${rule.timeStopCandles} candles, not in profit) — closing.`);
      try {
        await closePositionFully(strapi, rule);
      } catch (err: any) {
        strapi.log.warn(`[TradeManager] Time-stop close failed for ${rule.positionId}: ${err.message}`);
      }
      continue;
    }

    // Once the 1R partial has fired we manage the stop. If the breakeven move has
    // not been confirmed yet (rejected / WS hiccup), retry it BEFORE trailing —
    // otherwise the trailing would run off a stop that was never actually moved.
    if (rule.partialDone) {
      if ((rule.trailStage ?? 0) < 1) {
        // Throttle the retry so a permanently-rejected level can't hit the API
        // on every tick (the global rate limiter is shared with live orders).
        const now = Date.now();
        if (!rule.lastBeAttemptAt || now - rule.lastBeAttemptAt > 5000) {
          rule.lastBeAttemptAt = now;
          const beMoved = await moveStopLoss(strapi, rule, rule.entryLevel);
          if (beMoved) rule.trailStage = 1;
        }
      } else {
        await trailStop(strapi, rule, tick);
      }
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

    // SCALPING: 100% izlaz na 1R. Profil kaže da je ciljani pokret mali i da spread
    // pojede dobit ako se čeka dalji trail — zato se ovde pozicija zatvara cela.
    if (rule.exitMode === 'full_1r') {
      rule.partialDone = true; // spreči dupli close na sledećem tick-u
      rule.autoCloseReason = 'first_target_full';
      rule.autoCloseLabel =
        `First target reached - 100% closed at 1R (scalping exit)`;
      log(strapi, `🎯 ${rule.direction} ${rule.epic} hit 1R (${tick.bid.toFixed(5)}) — scalping exit, closing 100%.`);
      try {
        await closePositionFully(strapi, rule);
      } catch (err: any) {
        strapi.log.warn(`[TradeManager] 1R full close failed for ${rule.positionId}: ${err.message}`);
      }
      continue;
    }

    await firePartialAndBreakeven(strapi, rule, tick.bid);
  }
}

/**
 * Execute the 1R action for a rule: close 50% and move SL to breakeven.
 *
 * Shared by the live tick handler AND the periodic safety-net sweep, so a 1R
 * that was missed while the WebSocket was down is still acted on (the sweep
 * computes the current price from the broker's position data).
 *
 * `partialDone` is set BEFORE the awaits so two near-simultaneous callers can't
 * double-fire.
 */
async function firePartialAndBreakeven(strapi: any, rule: TrackedRule, priceAtHit: number): Promise<void> {
  rule.partialDone = true; // set before awaiting to avoid duplicate ticks firing
  log(strapi, `🎯 ${rule.direction} ${rule.epic} hit 1R (${priceAtHit.toFixed(5)}). Closing 50%, moving SL to BE.`);

  // Close 50% (best-effort; failure doesn't block the BE move).
  let closeResult: 'closed' | 'skipped' | 'gone' = 'skipped';
  try {
    closeResult = await closeHalf(strapi, rule);
  } catch (err: any) {
    strapi.log.warn(`[TradeManager] Partial close failed for ${rule.positionId}: ${err.message}`);
  }

  // If the broker told us the position no longer exists, it has already been
  // untracked — do NOT continue to the BREAKEVEN move (that would just log another
  // not-found and waste a rate-limited call).
  if (closeResult === 'gone') return;

  // Move SL to breakeven (entry). Stage 1 is only set on a CONFIRMED move — if it
  // fails, the next tick/sweep retries (see the partialDone branch).
  const beOk = await moveStopLoss(strapi, rule, rule.entryLevel);
  rule.trailStage = beOk ? 1 : 0;
  if (!beOk) {
    strapi.log.warn(
      `[TradeManager] SL→BE not confirmed for ${rule.positionId} — will retry before trailing.`
    );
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
/**
 * Zatvori CELU poziciju (scalping izlaz na 1R ili vremenski izlaz).
 *
 * Namerno odvojeno od `closeHalf`: ovde nema BE koraka i nema ostatka pozicije, pa
 * nema rizika od "pola zatvoreno, pola visi". Ako pozicija više ne postoji (SL/TP/manual
 * close), poziv je bezopasan — samo prestanemo da je pratimo.
 */
async function closePositionFully(strapi: any, rule: TrackedRule): Promise<'closed' | 'gone' | 'failed'> {
  const { closePosition } = await import('../api/ai-trader/services/ai-trader.js');
  const res = await closePosition(strapi, rule.userId, rule.environment, rule.positionId);
  if (untrackIfPositionGone(strapi, rule, res.reason, res.status)) return 'gone';
  if (res.status === 'CLOSED') {
    log(strapi, `✅ ${rule.direction} ${rule.epic} closed fully (${res.exitPrice ?? 'n/a'}) — exit by style profile.`);
    untrackPosition(rule.userId, rule.positionId, rule.epic);
    return 'closed';
  }
  strapi.log.warn(`[TradeManager] Full close returned ${res.status}: ${res.reason}.`);
  return 'failed';
}

async function closeHalf(strapi: any, rule: TrackedRule): Promise<'closed' | 'skipped' | 'gone'> {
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
    return 'skipped';
  }

  const res = await closePosition(strapi, rule.userId, rule.environment, rule.positionId, adjustedSize);
  if (res.status === 'CLOSED') return 'closed';
  strapi.log.warn(`[TradeManager] closePosition returned ${res.status}: ${res.reason}.`);
  // If the position no longer exists, stop trying and stop tracking it.
  if (untrackIfPositionGone(strapi, rule, res.reason, res.status)) return 'gone';
  return 'skipped';
}

/**
 * Pure: does a Capital.com error/reason indicate the position no longer exists?
 * (e.g. `error.not-found.dealId` — the deal was closed by SL/TP/manually.)
 */
export function isPositionGoneCode(reasonOrCode: string | undefined | null): boolean {
  const s = String(reasonOrCode || '').toLowerCase();
  return s.includes('not-found') || s.includes('not_found') || s.includes('notfound') ||
    s.includes('error.not.found');
}

/**
 * If the broker says the position is gone, stop tracking it (in-memory + persisted
 * + release its subscription) and return true. Prevents the 5s retry loop from
 * hammering a dead dealId forever.
 *
 * We do NOT verify with an extra GET /positions call here — the not-found code IS
 * the authority, and we must not spend an API call in the tick path.
 */
function untrackIfPositionGone(
  strapi: any,
  rule: TrackedRule,
  reason: string | undefined,
  status?: string
): boolean {
  const gone = isPositionGoneCode(reason) || isPositionGoneCode(status);
  if (!gone) return false;
  strapi?.log?.warn?.(
    `[TradeManager] Position ${rule.positionId} (${rule.epic}) no longer exists (${reason || status}) — ` +
    `untracking and stopping retries.`
  );
  untrackPosition(rule.userId, rule.positionId, rule.epic);
  return true;
}

/**
 * Move the stop loss to a specific level via ai-trader's rate-limited wrapper.
 *
 * SAFETY — this is the ratchet that prevents the "breakeven that isn't" bug:
 *   - the new level must be strictly BETTER than the level currently live
 *     (higher for BUY, lower for SELL). A worse/equal level is refused, so a bad
 *     computation can never widen risk.
 *   - once the trade has moved into profit (partial fired), the SL is never
 *     allowed to sit below the entry (BUY) / above the entry (SELL) — a
 *     "breakeven" move that would actually lock in a loss is refused.
 *   - `currentStopLoss` is only updated when Capital.com confirms MODIFIED, so a
 *     REJECTED move leaves the baseline intact and will be retried on the next tick.
 *
 * @returns true only when the broker confirmed the move.
 */
async function moveStopLoss(strapi: any, rule: TrackedRule, level: number): Promise<boolean> {
  const isBuy = rule.direction === 'BUY';
  const current = rule.currentStopLoss ?? rule.stopLoss;

  // CEILING — the stop never passes 25% of the entry→TP distance.
  //
  // This is the model's hard edge: BE at 50%, one move to 25% at 75%, then the stop
  // stays put and the TARGET is the exit. Without this cap a stop that keeps chasing
  // price ends up at/near the target, the broker drops `profitLevel`, and the trade
  // silently stops following the plan (that is the reported "TP disappeared" bug).
  //
  // Applied HERE, not only in nextTrailStop(), so no caller (and no future one) can
  // move the stop past the line by accident.
  const tp = Number(rule.takeProfit);
  if (Number.isFinite(tp) && tp > 0) {
    const profit = Math.abs(tp - rule.entryLevel);
    if (profit > 0) {
      const ceiling = isBuy
        ? rule.entryLevel + profit * 0.25
        : rule.entryLevel - profit * 0.25;
      const beyondCeiling = isBuy ? level > ceiling : level < ceiling;
      if (beyondCeiling) {
        strapi.log.warn(
          `[TradeManager] ⛔ Capping SL ${level.toFixed(5)} → ${ceiling.toFixed(5)} for ` +
          `${rule.direction} ${rule.positionId}: the stop may not pass 25% of the way to TP ` +
          `${tp} (entry ${rule.entryLevel}). The target stays live.`
        );
        level = ceiling;
      }
    }
  }

  // Ratchet: only ever tighten.
  if (isBuy && level <= current) return true; // already at/above — nothing to do
  if (!isBuy && level >= current) return true;

  // Profit floor: never place the stop on the losing side of the entry once the
  // position is being managed (this is what turned "breakeven" into a real loss).
  if (isBuy && level < rule.entryLevel) {
    strapi.log.warn(
      `[TradeManager] ⛔ Refusing SL ${level} for BUY ${rule.positionId}: below entry ${rule.entryLevel} (would lock a loss). Keeping ${current}.`
    );
    return false;
  }
  if (!isBuy && level > rule.entryLevel) {
    strapi.log.warn(
      `[TradeManager] ⛔ Refusing SL ${level} for SELL ${rule.positionId}: above entry ${rule.entryLevel} (would lock a loss). Keeping ${current}.`
    );
    return false;
  }

  const { modifyPosition } = await import('../api/ai-trader/services/ai-trader.js');
  const res = await modifyPosition(strapi, rule.userId, rule.environment, rule.positionId, { stopLoss: level });
  if (res.status !== 'MODIFIED') {
    // If the position no longer exists, stop retrying and stop tracking it —
    // otherwise we hammer a dead dealId forever ("error.not-found.dealId").
    if (untrackIfPositionGone(strapi, rule, res.reason, res.status)) return false;
    // Do NOT advance state — the next tick will retry this exact level.
    strapi.log.warn(
      `[TradeManager] modifyPosition returned ${res.status}${res.reason ? `: ${res.reason}` : ''}. ` +
        `SL stays ${current} (will retry).`
    );
    return false;
  }
  rule.currentStopLoss = level;
  // Reflect the live stop on the in-memory snapshot AND on the OPEN journal trade,
  // so the trade detail page shows the stop that is ACTUALLY live (BE / trailed)
  // instead of the value captured when the position was opened.
  if (rule.setupSnapshot) rule.setupSnapshot.stopLoss = level;
  await persistStopToJournal(strapi, rule, level);
  return true;
}

/**
 * Best-effort: write the live stop onto the OPEN journal trade for this position
 * (matched by `external_id` = Capital positionId). Never throws and never blocks
 * trading — a failed journal write must not affect the position.
 */
async function persistStopToJournal(strapi: any, rule: TrackedRule, level: number): Promise<void> {
  try {
    const q = strapi?.db?.query?.('api::trade.trade');
    if (!q?.updateMany) return;
    await q.updateMany({
      where: { external_id: rule.positionId, status_type: 'open' },
      data: { stop_loss: level },
    });
  } catch {
    // best-effort only
  }
}
 
/**
 * Pure trailing-step decision for a tracked rule.
 *
 * MODEL (post-1R, after breakeven is confirmed) — ONE step, then it STOPS:
 *
 *   entry ─50%─ BE ─75%─ SL→25% ───────── TP
 *                       ↑ moved here once, never again
 *
 *   - at 75% of the entry→TP distance → move SL to 25% of that distance
 *   - stage 2 means the step already happened → return null forever after
 *
 * WHY IT STOPS: this used to trail at `price − ATR×mult` on EVERY tick with no upper
 * bound. That is not a strategy exit — it walks the stop up behind price until the
 * broker drops `profitLevel` (the position is effectively "already out"), so the
 * take-profit silently disappeared and the trade no longer followed the plan.
 * The model above is the trader's own rule: one protective move, then let the
 * target do its job.
 *
 * The ATR trail is deliberately NOT used any more. ATR belongs in sizing and in the
 * initial SL cap, not in an unbounded ratchet behind price.
 *
 * Kept pure + exported so the model is locked in by tests.
 */
export function nextTrailStop(
  rule: {
    direction: 'BUY' | 'SELL';
    entryLevel: number;
    stopLoss: number;
    takeProfit: number;
    trailStage?: number;
    /** @deprecated No longer used — kept so existing callers/tests don't break. */
    atr?: number;
    /** @deprecated No longer used (see above). */
    atrTrailMultiplier?: number;
  },
  price: number
): { level: number; nextStage: number } | null {
  const stage = rule.trailStage ?? 0;
  // Stage 1 = breakeven confirmed. Once we reach stage 2 the single step is done:
  // no more moves, ever — the target is the exit from here on.
  if (stage < 1 || stage >= 2) return null;

  const isBuy = rule.direction === 'BUY';
  const tp = Number(rule.takeProfit);
  // Without a target there is no "percent of profit" to measure against, so there is
  // nothing to trail relative to. (Never fall back to chasing price itself.)
  if (!Number.isFinite(tp) || tp <= 0) return null;

  const profit = Math.abs(tp - rule.entryLevel);
  if (profit <= 0) return null;

  const profitLevel = (pct: number) =>
    isBuy ? rule.entryLevel + profit * pct : rule.entryLevel - profit * pct;

  const hit75 = isBuy ? price >= profitLevel(0.75) : price <= profitLevel(0.75);
  if (!hit75) return null;

  return { level: profitLevel(0.25), nextStage: 2 };
}

/**
 * Trailing stop after the 1R partial has fired.
 * See nextTrailStop() for the model (ATR buffer, with a fixed-% fallback).
 */
async function trailStop(strapi: any, rule: TrackedRule, tick: { bid: number }): Promise<void> {
  const decision = nextTrailStop(rule, tick.bid);
  if (!decision) return;

  // moveStopLoss() enforces the ratchet, so calling this on every tick is harmless —
  // and because nextTrailStop() returns null past stage 2, the stop moves exactly once.
  log(strapi, `📈 ${rule.direction} ${rule.epic} at 75% profit → SL to 25% (${decision.level.toFixed(5)}), ` +
    `then held — the target stays the exit.`);
  // Only advance when the broker confirms — otherwise retry next tick.
  if (await moveStopLoss(strapi, rule, decision.level)) rule.trailStage = decision.nextStage;
}

/**
 * Trading session windows (in UTC, matching Capital.com server time).
 *
 * A strategy can mark one or more sessions as "inactive" — while the current UTC
 * time falls inside any of those windows, the strategy is soft-gated (skipped by
 * every engine) without flipping the user's `active`/`autoTradeEnabled` flags.
 */

export interface TradingSession {
  /** Stable id stored on the strategy (e.g. 'asia'). */
  id: string;
  /** Human label shown in the UI (e.g. 'Asia'). */
  label: string;
  /** Start of the window in minutes since UTC midnight (e.g. 0 = 00:00). */
  fromUtc: number;
  /** End of the window in minutes since UTC midnight (e.g. 540 = 09:00). */
  toUtc: number;
  /** True when the window wraps past midnight (e.g. 21:00 → 06:00). */
  crossesMidnight: boolean;
  /** Display labels for the UI. */
  fromLabel: string;
  toLabel: string;
}

export const TRADING_SESSIONS: TradingSession[] = [
  { id: 'asia',      label: 'Asia',      fromUtc: 0,    toUtc: 540,  crossesMidnight: false, fromLabel: '00:00', toLabel: '09:00' },
  { id: 'australia', label: 'Australia', fromUtc: 1260, toUtc: 360,  crossesMidnight: true,  fromLabel: '21:00', toLabel: '06:00' },
  { id: 'london',    label: 'London',    fromUtc: 420,  toUtc: 960,  crossesMidnight: false, fromLabel: '07:00', toLabel: '16:00' },
  { id: 'newyork',   label: 'New York',  fromUtc: 720,  toUtc: 1260, crossesMidnight: false, fromLabel: '12:00', toLabel: '21:00' },
];

/** Look up a session by its id. */
export function getTradingSession(id: string): TradingSession | undefined {
  return TRADING_SESSIONS.find((s) => s.id === id);
}

/** Is the given UTC time (in minutes since midnight) inside this session window? */
export function isTimeInSession(session: TradingSession, nowUtcMinutes: number): boolean {
  if (session.crossesMidnight) {
    return nowUtcMinutes >= session.fromUtc || nowUtcMinutes < session.toUtc;
  }
  return nowUtcMinutes >= session.fromUtc && nowUtcMinutes < session.toUtc;
}

/**
 * Is a strategy currently inside one of its "inactive" session windows?
 * Returns false when `inactiveSessions` is empty/undefined (feature not used).
 */
export function isStrategyInactiveBySession(
  inactiveSessions: string[] | undefined,
  now: Date = new Date()
): boolean {
  if (!inactiveSessions || inactiveSessions.length === 0) return false;
  return isInAnyInactiveSession(inactiveSessions, now);
}

/**
 * Same check as {@link isStrategyInactiveBySession}, but for a single session id list.
 * Exposed separately so callers that already normalised the list can reuse it.
 */
export function isInAnyInactiveSession(
  inactiveSessions: string[],
  now: Date = new Date()
): boolean {
  if (inactiveSessions.length === 0) return false;
  const nowUtcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return inactiveSessions.some((id) => {
    const session = getTradingSession(id);
    return session ? isTimeInSession(session, nowUtcMinutes) : false;
  });
}

/**
 * Normalise a raw `inactiveSessions` value coming from the DB (JSON column) or a
 * request body into a clean list of KNOWN session ids.
 *
 * The trading plan is stored as a raw `json` column, so it is entirely possible for
 * it to hold a non-array (legacy data) or ids that no longer exist (a session got
 * renamed/removed). Both would previously reach `.some()` on a non-array and throw,
 * or silently never match. Returning a filtered array keeps the gate well-defined.
 *
 * @param value raw value (array, string, null, ...) from storage or the client
 */
export function normalizeInactiveSessions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    if (!getTradingSession(id)) continue; // drop unknown ids
    seen.add(id);
  }
  return Array.from(seen);
}

/**
 * Resolve a strategy's CURRENT `inactiveSessions` straight from the user's stored
 * trading plan, then test it against the clock.
 *
 * WHY THIS EXISTS
 * ---------------
 * `AutoTrader.loadConfigs()` bakes `inactiveSessions` into the in-memory
 * `AutoTradeConfig`. Configs are only rebuilt on `start()` / `refresh()` (a plan
 * save or a "run while logged out" toggle), and `loadConfigs()` picks only the ONE
 * strategy with `autoTradeEnabled === true`.
 *
 * That made the session gate fragile in practice: a strategy edited while the
 * server was up kept the OLD session list until the next refresh, and any change
 * that did not trigger `refresh()` (or a failed fire-and-forget refresh) left the
 * gate stale — so the auto-trader kept trading straight through a session the user
 * had just marked as inactive.
 *
 * Reading the value at decision time makes the gate authoritative, exactly like
 * `risk-settings.ts` does for `ai_trader_risk_percent`.
 *
 * @returns the normalised session ids for the user's active auto-trade strategy,
 *          or `[]` when there is no such strategy / the lookup fails.
 */
export async function resolveActiveStrategyInactiveSessions(
  strapi: any,
  userId: number
): Promise<string[]> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const strategies = user?.trading_plan?.strategies;
    if (!Array.isArray(strategies)) return [];

    // Mirror loadConfigs(): the single strategy that owns auto-trading.
    const active = strategies.find(
      (s: any) => s?.autoTradeEnabled === true && s?.active !== false && s?.title
    );
    if (!active) return [];

    return normalizeInactiveSessions(active.inactiveSessions);
  } catch (err: any) {
    strapi?.log?.warn(
      `[TradingSessions] Could not read inactiveSessions for user ${userId}: ${err.message}`
    );
    return [];
  }
}

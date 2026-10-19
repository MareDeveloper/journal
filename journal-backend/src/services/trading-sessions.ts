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

/**
 * Is the given time (in minutes since midnight IN THE EVALUATION ZONE) inside
 * this session window?
 *
 * The session windows are DEFINED in UTC (see TRADING_SESSIONS). When a user has a
 * timezone set, we convert "now" into the user's local minutes-of-day and compare
 * against the SAME UTC window boundaries — this is equivalent to shifting the
 * boundaries by the user's offset. Because we re-read the offset for the actual
 * instant on every call, DST transitions are handled automatically.
 */
export function isTimeInSession(session: TradingSession, nowMinutes: number): boolean {
  if (session.crossesMidnight) {
    return nowMinutes >= session.fromUtc || nowMinutes < session.toUtc;
  }
  return nowMinutes >= session.fromUtc && nowMinutes < session.toUtc;
}

/**
 * Minutes since midnight for a given instant, evaluated in `timeZone` (IANA, e.g.
 * "Europe/Zagreb"). Falls back to UTC when the timezone is missing/invalid, so the
 * legacy UTC behaviour is preserved for users without a timezone on record.
 *
 * Uses Intl so the real offset for THAT instant is applied (DST-correct) instead of
 * a fixed ±N hours guess.
 */
export function minutesOfDayInZone(now: Date, timeZone?: string | null): number {
  if (!timeZone) {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const hh = Number(parts.find((p) => p.type === 'hour')?.value);
    const mm = Number(parts.find((p) => p.type === 'minute')?.value);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) {
      return now.getUTCHours() * 60 + now.getUTCMinutes();
    }
    // `hour` can be "24" for midnight in some locales — normalise to 0.
    return ((hh % 24) * 60) + mm;
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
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
 *
 * `timeZone` (optional, IANA): when set, the window boundaries are interpreted as
 * LOCAL WALL-CLOCK times in that zone. e.g. a user in Europe/Zagreb marks "Asia"
 * (00:00–09:00) off — they mean 00:00–09:00 on THEIR clock, which is the same
 * instants as 22:00–07:00 UTC. We shift the boundaries by the zone's current offset
 * (DST-correct) and compare against the UTC instant, so the pause matches the user's
 * wall clock. Omitted = the boundaries are read as UTC (legacy behaviour).
 */
export function isInAnyInactiveSession(
  inactiveSessions: string[],
  now: Date = new Date(),
  timeZone?: string | null
): boolean {
  if (inactiveSessions.length === 0) return false;
  const nowUtcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  // Offset to SUBTRACT from a local wall-clock boundary to get its UTC minute.
  let offset = 0;
  if (timeZone) {
    try {
      offset = zoneOffsetMinutes(timeZone, now);
    } catch {
      offset = 0;
    }
  }
  return inactiveSessions.some((id) => {
    const session = getTradingSession(id);
    if (!session) return false;
    // Shift the (local) boundaries back into UTC minutes. Recompute `crossesMidnight`
    // because a shift can turn a normal window into a wrapping one (and vice versa).
    const fromUtc = (((session.fromUtc - offset) % 1440) + 1440) % 1440;
    const toUtc = (((session.toUtc - offset) % 1440) + 1440) % 1440;
    const shifted: TradingSession = {
      ...session,
      fromUtc,
      toUtc,
      crossesMidnight: fromUtc > toUtc,
    };
    return isTimeInSession(shifted, nowUtcMinutes);
  });
}

/**
 * Session ids that are blocked for a trading STYLE (STYLE_PROFILES.sessions), i.e. the
 * sessions the style does not trade. Empty for styles without a session window.
 *
 * Kept here (next to the session table) so the engine, the status endpoint and the UI
 * all derive "which sessions are off" the same way.
 */
export function sessionsBlockedByStyle(styleSessions: string[]): string[] {
  if (!Array.isArray(styleSessions) || styleSessions.length === 0) return [];
  return TRADING_SESSIONS.map((s) => s.id).filter((id) => !styleSessions.includes(id));
}

/**
 * Which of these sessions are running RIGHT NOW (UTC minute-of-day)?
 * Used to name only the session that is actually pausing trading.
 */
export function sessionsActiveNow(ids: string[], now: Date = new Date()): string[] {
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return ids.filter((id) => {
    const s = getTradingSession(id);
    if (!s) return false;
    return s.crossesMidnight
      ? minutes >= s.fromUtc || minutes < s.toUtc
      : minutes >= s.fromUtc && minutes < s.toUtc;
  });
}

/**
 * Local (display) clock window for a session in `timeZone`, e.g. Asia →
 * "02:00–11:00". Purely for the UI/formatting; returns null for unknown ids.
 */
export function sessionLocalWindow(
  id: string,
  timeZone?: string | null
): { fromLabel: string; toLabel: string; crossesMidnight: boolean } | null {
  const session = getTradingSession(id);
  if (!session) return null;
  // Without a known timezone there is no "local" clock to show — return null so the
  // caller falls back to UTC only (avoids printing "16:00 local / 16:00 UTC").
  if (!timeZone) return null;
  try {
    const offsetMinutes = zoneOffsetMinutes(timeZone);
    const fmt = (m: number) => {
      const norm = ((m % 1440) + 1440) % 1440;
      const hh = Math.floor(norm / 60).toString().padStart(2, '0');
      const mm = (norm % 60).toString().padStart(2, '0');
      return `${hh}:${mm}`;
    };
    const from = session.fromUtc + offsetMinutes;
    const to = session.toUtc + offsetMinutes;
    return { fromLabel: fmt(from), toLabel: fmt(to), crossesMidnight: from % 1440 > to % 1440 };
  } catch {
    return { fromLabel: session.fromLabel, toLabel: session.toLabel, crossesMidnight: session.crossesMidnight };
  }
}

/** Current offset (minutes) of `timeZone` vs UTC, DST-aware. Throws on bad zone. */
function zoneOffsetMinutes(timeZone: string, at: Date = new Date()): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = dtf.formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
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

/**
 * Decide whether a ZONE/strategy is gated, given the LIVE per-strategy context and
 * the zone's parsed fallback. Pure so it is directly unit-testable and so both
 * engines share the exact same rule.
 *
 * @param liveByStrategyId per-strategy session map from resolveSessionGateContext
 * @param strategyId the zone/config strategy id (may be missing on legacy zones)
 * @param fallbackSessions the zone's own parsed inactiveSessions (legacy fallback)
 * @param timeZone the user's timezone (null → UTC)
 */
export function isStrategyGatedBySessions(
  liveByStrategyId: Map<string, string[]>,
  strategyId: string | undefined | null,
  fallbackSessions: string[] | undefined,
  timeZone: string | null | undefined,
  now: Date = new Date()
): boolean {
  const live = strategyId ? liveByStrategyId.get(strategyId) : undefined;
  const sessions = live !== undefined ? live : (fallbackSessions || []);
  return isInAnyInactiveSession(sessions, now, timeZone);
}

/**
 * Everything the session gate needs for ONE user, resolved LIVE from the stored
 * plan: the user's timezone plus each strategy's normalised inactive sessions.
 *
 * WHY PER-STRATEGY: a session marked inactive on strategy A must NOT silence
 * strategy B. The engines used to resolve a single user-wide list (the auto-trade
 * strategy's) and apply it to every strategy's zones — so pausing Asia on the
 * auto-trade strategy also muted unrelated strategies for the whole window. Each
 * zone carries its own `strategyId`, so the gate is now keyed per strategy.
 *
 * @returns `{ timeZone, byStrategyId }` — `byStrategyId` maps a strategy id to its
 *          normalised session ids. `timeZone` is null when unset (→ UTC fallback).
 */
export async function resolveSessionGateContext(
  strapi: any,
  userId: number
): Promise<{ timeZone: string | null; byStrategyId: Map<string, string[]> }> {
  const byStrategyId = new Map<string, string[]>();
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const timeZone = typeof user?.timezone === 'string' && user.timezone.trim()
      ? user.timezone.trim()
      : null;
    const strategies = user?.trading_plan?.strategies;
    if (Array.isArray(strategies)) {
      for (const s of strategies) {
        if (!s || s.active === false) continue;
        const id = typeof s.id === 'string' ? s.id : null;
        if (!id) continue;
        byStrategyId.set(id, normalizeInactiveSessions(s.inactiveSessions));
      }
    }
    return { timeZone, byStrategyId };
  } catch (err: any) {
    strapi?.log?.warn(
      `[TradingSessions] Could not read session gate context for user ${userId}: ${err.message}`
    );
    return { timeZone: null, byStrategyId };
  }
}

/**
 * Read just a user's timezone (IANA), or null when unset. Cheap read used where we
 * only need the zone for formatting/gating a single strategy.
 */
export async function resolveUserTimeZone(strapi: any, userId: number): Promise<string | null> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    return typeof user?.timezone === 'string' && user.timezone.trim() ? user.timezone.trim() : null;
  } catch {
    return null;
  }
}


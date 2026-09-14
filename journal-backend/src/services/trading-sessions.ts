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
  const nowUtcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return inactiveSessions.some((id) => {
    const session = getTradingSession(id);
    return session ? isTimeInSession(session, nowUtcMinutes) : false;
  });
}

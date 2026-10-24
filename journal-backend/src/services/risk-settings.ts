/**
 * Risk-per-trade setting (`ai_trader_risk_percent`) — single source of truth.
 *
 * WHY THIS EXISTS
 * ---------------
 * The value lives on the user row, but the engines used to read it ONCE and bake
 * it into long-lived in-memory state:
 *
 *   - Price Engine: `parseStrategy()` writes `riskPercent` into every `ActiveZone`,
 *     and sizing uses `zone.riskPercent || 1.0` (price-engine.ts). Zones are only
 *     rebuilt on boot, on a trading-plan save, or on an `ai_monitor_auto_execute`
 *     toggle.
 *   - Auto-Trader: `loadConfigs()` sets `config.riskPercent`, and `loadConfigs()`
 *     only runs on `start()` / `refresh()` (plan save, "run while logged out" toggle).
 *
 * Changing the risk % in Trading Settings triggers none of those rebuilds, so both
 * engines kept trading the OLD percentage (e.g. 1% default) until a server restart
 * or a plan re-save. The owner (who redeploys/restarts often) never noticed, while
 * a regular user who only edited Trading Settings kept risking more than configured.
 *
 * Engines therefore resolve the value AT EXECUTION TIME through this helper. A single
 * primary-key lookup per executed trade is negligible, and it guarantees the hard
 * safety property: a trade can never risk more than the user's CURRENT setting.
 */

/** Fallback when the user has no valid value stored (matches the user schema default). */
export const DEFAULT_RISK_PERCENT = 1.0;
/** Lower bound of the user schema (`ai_trader_risk_percent`). */
export const MIN_RISK_PERCENT = 0.1;
/** Upper bound of the user schema (`ai_trader_risk_percent`). */
export const MAX_RISK_PERCENT = 5.0;

/**
 * Coerce a stored value into a usable risk percentage.
 * Returns null for anything that is not a finite number > 0 so callers can fall back.
 * (The DB column is a float, but JSON/driver round-trips have historically produced
 * numeric strings — those are accepted rather than silently dropped to the default.)
 */
export function normalizeRiskPercent(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
}

/**
 * Read the user's CURRENT risk-per-trade setting from the database.
 *
 * @param strapi   Strapi instance
 * @param userId   numeric user id (the engine owner of the position)
 * @param fallback value to use when the lookup fails or the stored value is invalid
 *                 (callers pass the value that was baked into the zone/config so a
 *                 DB hiccup degrades to the old behaviour, never to "unlimited risk")
 */
export async function resolveUserRiskPercent(
  strapi: any,
  userId: number,
  fallback: number = DEFAULT_RISK_PERCENT
): Promise<number> {
  const safeFallback = normalizeRiskPercent(fallback) ?? DEFAULT_RISK_PERCENT;

  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const live = normalizeRiskPercent(user?.ai_trader_risk_percent);
    if (live !== null) return live;
  } catch (err: any) {
    strapi?.log?.warn(
      `[RiskSettings] Could not read ai_trader_risk_percent for user ${userId}: ${err.message} — using ${safeFallback}%`
    );
  }

  return safeFallback;
}

/**
 * Read the user's small-account SL widening preference (`ai_trader_small_account_sl`).
 *
 * When ON (default), accounts below `SMALL_ACCOUNT_THRESHOLD` get a wider stop that
 * scales with the balance — see services/sl-width-policy.ts. When OFF, the engines
 * keep the old ATR-only behaviour.
 *
 * Read LIVE at execution time for the same reason as `resolveUserRiskPercent`:
 * a value baked into `ActiveZone` / `config` goes stale after a settings change.
 *
 * Defaults to TRUE on any read failure — widening the stop can only ever REDUCE
 * position size, never increase risk, so failing "safe" here means failing "on".
 */
export async function resolveUserSmallAccountSl(
  strapi: any,
  userId: number,
  fallback: boolean = true
): Promise<boolean> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const live = user?.ai_trader_small_account_sl;
    if (typeof live === 'boolean') return live;
  } catch (err: any) {
    strapi?.log?.warn(
      `[RiskSettings] Could not read ai_trader_small_account_sl for user ${userId}: ${err.message} — using ${fallback}`
    );
  }

  return fallback;
}

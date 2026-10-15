/**
 * Trading environment (demo | real) — single source of truth.
 *
 * WHY THIS EXISTS
 * ---------------
 * A user row has TWO account-ish fields:
 *   - `ai_trader_environment` — the demo/real switch in Trading Settings. This is
 *     the account the user has explicitly chosen to TRADE on. It is `demo | real`.
 *   - `account_type` — the HISTORY/portfolio filter (`demo | real | all`). It only
 *     decides which accounts' trades are LISTED in the journal, NOT where new trades
 *     are opened.
 *
 * The engines (Price Engine, Auto-Trader) used to read `account_type` to decide the
 * trading environment. For any user whose `account_type` is `all` (or `demo`) that
 * meant trades landed on the DEMO account even when Trading Settings said REAL — the
 * exact bug: "the auto-trader opened a trade on demo while I set real".
 *
 * The chosen trading environment is ALWAYS `ai_trader_environment`. `account_type` is
 * only used as a legacy fallback when `ai_trader_environment` is missing (e.g. very
 * old rows) and is coerced: `real` -> real, anything else -> demo.
 */

export type TradingEnvironment = 'demo' | 'real';

/**
 * Resolve the environment a user trades on, from their stored settings.
 * @param user any object carrying `ai_trader_environment` and/or `account_type`
 */
export function resolveTradingEnvironment(user: any): TradingEnvironment {
  const chosen = user?.ai_trader_environment;
  if (chosen === 'real') return 'real';
  if (chosen === 'demo') return 'demo';

  // Legacy fallback: no explicit trading environment stored → derive from account_type.
  // 'all' is ambiguous; defaulting to demo (the safe, non-money account) is correct.
  return user?.account_type === 'real' ? 'real' : 'demo';
}

/**
 * Read the user's CURRENT trading environment from the database.
 * Falls back to the provided value (e.g. the one baked into a zone/config) on a DB
 * hiccup so behaviour degrades to the last known good value, never to a wrong account.
 */
export async function resolveUserTradingEnvironment(
  strapi: any,
  userId: number,
  fallback: TradingEnvironment = 'demo'
): Promise<TradingEnvironment> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    if (!user) return fallback;
    return resolveTradingEnvironment(user);
  } catch {
    return fallback;
  }
}

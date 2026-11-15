/**
 * Backtest Replay — HTTP kontroler.
 *
 * Pristup: samo `authGuard` (svaki registrovan korisnik). Nema owner/ACL provera —
 * feature je dostupan svima, a podaci su ionako javna tržišna istorija. Korisniku
 * se vraćaju SAMO njegove keširane sveće (keš je per-user).
 */

import {
  getCandles,
  getCapabilities,
  normalizeTimeframe,
  SUPPORTED_TIMEFRAMES,
  BacktestError,
} from '../services/backtest';
import { resolveTradingEnvironment } from '../../../services/trading-environment';

export default {
  /** Koliko dana po timeframe-u Capital dozvoljava — UI prikazuje ovaj limit. */
  async capabilities(ctx: any) {
    try {
      // Strapi ne obavija odgovor; frontend očekuje `{ data: ... }` (isti obrazac
      // kao `trading-plan.stylePresets`). `ctx.send(payload)` bi vratio payload
      // bez `data` omotača → klijent bi pročitao `undefined`.
      return { data: getCapabilities() };
    } catch (err: any) {
      ctx.throw(500, err.message);
    }
  },

  /** Lista instrumenata za replay (poznati parovi + korisnikovi monitored parovi). */
  async instruments(ctx: any) {
    try {
      const user = ctx.state.user;
      const monitored: string[] = Array.isArray(user?.ai_monitor_pairs) ? user.ai_monitor_pairs : [];
      // Poznati parovi koje Capital može da razreši bez mrežnog poziva.
      const known = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'XAU/USD', 'XAG/USD', 'US500', 'OIL', 'BTC/USD', 'ETH/USD'];
      const all = Array.from(new Set([...known, ...monitored.filter(Boolean)])).sort();
      return {
        data: {
          pairs: all,
          timeframes: SUPPORTED_TIMEFRAMES,
          defaultTimeframe: '15m',
        },
      };
    } catch (err: any) {
      ctx.throw(500, err.message);
    }
  },

  /**
   * GET /api/backtest/candles?pair=EUR/USD&timeframe=15m&days=7
   *
   * Vraća OHLCV sveće u UNIX sekundama (lightweight-charts format).
   * `days` se clamp-uje na Capital limit; `truncated` kaže da li je zahtev bio veći.
   */
  async candles(ctx: any) {
    const user = ctx.state.user;
    if (!user?.id) return ctx.throw(401, 'Authentication required.');

    const q = ctx.query || {};
    const pair = typeof q.pair === 'string' ? q.pair.trim() : '';
    if (!pair) {
      return ctx.throw(400, '`pair` query parameter is required (e.g. ?pair=EUR/USD).');
    }

    const timeframe = typeof q.timeframe === 'string' ? q.timeframe : '15m';
    if (!SUPPORTED_TIMEFRAMES.includes(normalizeTimeframe(timeframe))) {
      return ctx.throw(400, `Unsupported timeframe. Use one of: ${SUPPORTED_TIMEFRAMES.join(', ')}.`);
    }

    const days = q.days !== undefined ? Number(q.days) : undefined;
    if (q.days !== undefined && (!Number.isFinite(days) || (days as number) <= 0)) {
      return ctx.throw(400, '`days` must be a positive number.');
    }

    // Environment sa korisnika — ISTI izvor istine kao live engine-i
    // (`ai_trader_environment`, sa `account_type` legacy fallback-om).
    const environment = resolveTradingEnvironment(user);

    try {
      const result = await getCandles(ctx.strapi, {
        userId: user.id,
        environment,
        pair,
        timeframe,
        days: days as number | undefined,
      });
      return { data: result };
    } catch (err: any) {
      if (err instanceof BacktestError) {
        return ctx.throw(err.status, { message: err.message, code: err.code });
      }
      ctx.strapi?.log?.warn?.(`[Backtest] candles failed for ${pair}: ${err.message}`);
      return ctx.throw(500, `Could not load candles: ${err.message}`);
    }
  },
};
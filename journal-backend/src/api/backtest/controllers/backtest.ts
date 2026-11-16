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
  listInstruments,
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

  /**
   * Instrumenti za replay — ISTI izvor kao Trading Settings.
   *
   * Ranije je ovde bila hardkodovana lista od 9 parova. To se razišlo sa onim što
   * korisnik stvarno vidi u Settings-u (Capital.com `GET /markets`, filtriran i
   * normalizovan u `ai-trader.availablePairs`). Sada pozivamo TU istu logiku, pa
   * replay nudi tačno ono što korisnik može i da trguje.
   *
   * Ako Capital nije dostupan, `availablePairs` vraća svoje default-e — nikad
   * praznu listu iz koje se ne može izabrati ništa.
   */
  async instruments(ctx: any) {
    try {
      const user = ctx.state.user;
      const environment = resolveTradingEnvironment(user);
      const result = await listInstruments(strapi, user, environment);
      return {
        data: {
          pairs: result.pairs,
          instruments: result.instruments,
          timeframes: SUPPORTED_TIMEFRAMES,
          defaultTimeframe: '15m',
        },
      };
    } catch (err: any) {
      strapi?.log?.warn?.(`[Backtest] instruments failed: ${err.message}`);
      // Degradiraj na default-e umesto praznog dropdown-a.
      const fallback = await listInstruments(strapi, ctx.state.user, 'demo', { fallbackOnly: true });
      return {
        data: {
          pairs: fallback.pairs,
          instruments: fallback.instruments,
          timeframes: SUPPORTED_TIMEFRAMES,
          defaultTimeframe: '15m',
        },
      };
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

    // Opcioni tačan Capital EPIC (dolazi iz `/instruments`). Bez njega backend mora
    // da ga IZVODI iz naziva, što za egzotiku ne može da uspe ("ADA/BIT" ≠ ADABIT).
    const epic = typeof q.epic === 'string' ? q.epic.trim() : '';

    // Environment sa korisnika — ISTI izvor istine kao live engine-i
    // (`ai_trader_environment`, sa `account_type` legacy fallback-om).
    const environment = resolveTradingEnvironment(user);

    try {
      // ⚠️ `strapi` je GLOBALNA instanca, ne `ctx.strapi` — `ctx.strapi` je
      // `undefined` u ovoj Strapi verziji, pa je prosleđivanje dovodilo do
      // "Cannot read properties of undefined (reading 'db')" pri svakom pozivu.
      const result = await getCandles(strapi, {
        userId: user.id,
        environment,
        pair,
        epic: epic || undefined,
        timeframe,
        days: days as number | undefined,
      });
      return { data: result };
    } catch (err: any) {
      if (err instanceof BacktestError) {
        return ctx.throw(err.status, { message: err.message, code: err.code });
      }
      strapi?.log?.warn?.(`[Backtest] candles failed for ${pair}: ${err.message}`);
      return ctx.throw(500, `Could not load candles: ${err.message}`);
    }
  },
};
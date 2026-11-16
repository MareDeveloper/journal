/**
 * Backtest Replay — servisna logika.
 *
 * Namenjeno "TradingView-like" replay-u: korisnik ide kroz istoriju, crta i ručno
 * simulira trejdove. Backend radi SAMO JEDNU stvar — daje sveće. Simulacija,
 * crteži i statistika žive u browseru (LocalStorage), bez DB šeme i bez stanja
 * na serveru.
 *
 * DVE GARANCIJE
 * -------------
 *  1. PER-USER gate, nikad globalni. Dok korisnik vuče podatke, pauziraju se SAMO
 *     njegovi engine-i (`setUserBacktestActive`). Globalni `setBacktestGate` je
 *     gasio Auto-Trader i Price Engine SVIM korisnicima — uklonjen je.
 *  2. Request budget. Capital.com je ograničen (globalni 3 req/s). Zato candle keš
 *     (`backtest-candle`) + throttle po korisniku + collapse identičnih paralelnih
 *     zahteva.
 */

import {
  ensureBacktestCandles,
  resolutionFromTimeframe,
  resolutionPolicy,
  setUserBacktestActive,
  mapPairToEpic,
  resolveBacktestEpic,
} from '../../../services/backtest-data';

/** Timeframe-ovi za replay, u UI redosledu. 15m je default (day-trading). */
export const SUPPORTED_TIMEFRAMES = ['5m', '15m', '1H', '4H', '1D'] as const;
export type SupportedTimeframe = typeof SUPPORTED_TIMEFRAMES[number];

/** Minimum gap between two Capital fetches for the SAME user. */
const USER_FETCH_COOLDOWN_MS = 60_000;
const lastFetchAt = new Map<number, number>();
const inFlight = new Map<string, Promise<CandleResponse>>();

export interface CandleResponse {
  pair: string;
  epic: string;
  timeframe: SupportedTimeframe;
  resolution: string;
  days: number;
  maxDays: number;
  truncated: boolean;
  candles: Array<{
    time: number;   // UNIX seconds (lightweight-charts)
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>;
  meta: {
    count: number;
    cached: number;
    fetched: number;
    apiRequests: number;
    servedFromCache: boolean;
    /** ms the client should wait before another Capital fetch is allowed. */
    cooldownMs: number;
  };
}

export interface CapabilitiesResponse {
  timeframes: Array<{
    timeframe: SupportedTimeframe;
    resolution: string;
    maxDays: number;
    approxCandles: number;
  }>;
}

const MS_PER_RESOLUTION: Record<string, number> = {
  MINUTE_5: 5 * 60_000,
  MINUTE_15: 15 * 60_000,
  HOUR: 60 * 60_000,
  HOUR_4: 4 * 60 * 60_000,
  DAY: 24 * 60 * 60_000,
};

/** Normalize a timeframe string (default 15m — day-trading). */
export function normalizeTimeframe(tf: unknown): SupportedTimeframe {
  const raw = String(tf ?? '').trim().toLowerCase();
  const map: Record<string, SupportedTimeframe> = {
    '5m': '5m', '5': '5m', 'm5': '5m',
    '15m': '15m', '15': '15m', 'm15': '15m',
    '1h': '1H', '60': '1H', 'h1': '1H', 'hour': '1H',
    '4h': '4H', '240': '4H', 'h4': '4H',
    '1d': '1D', 'd': '1D', 'd1': '1D', 'day': '1D', 'daily': '1D',
  };
  return map[raw] || '15m';
}

/** What the client can choose: timeframe → Capital depth limit. */
export function getCapabilities(): CapabilitiesResponse {
  return {
    timeframes: SUPPORTED_TIMEFRAMES.map((tf) => {
      const resolution = resolutionFromTimeframe(tf);
      const policy = resolutionPolicy(resolution);
      const msPer = MS_PER_RESOLUTION[resolution] || 60 * 60_000;
      return {
        timeframe: tf,
        resolution,
        maxDays: policy.maxDays,
        approxCandles: Math.round((policy.maxDays * 24 * 3600_000) / msPer),
      };
    }),
  };
}

export class BacktestError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface InstrumentInfo {
  pair: string;
  epic: string;
  category: string;
}

/** Fallback kada Capital nije dostupan — isti parovi kao `ai-trader.DEFAULT_PAIRS`. */
const FALLBACK_INSTRUMENTS: InstrumentInfo[] = [
  { pair: 'EUR/USD', epic: 'EURUSD', category: 'forex' },
  { pair: 'GBP/USD', epic: 'GBPUSD', category: 'forex' },
  { pair: 'USD/JPY', epic: 'USDJPY', category: 'forex' },
  { pair: 'XAU/USD', epic: 'GOLD', category: 'commodities' },
];

/**
 * Instrumenti za replay — ISTI izvor kao Trading Settings.
 *
 * `ai-trader.availablePairs` je jedino mesto koje zna kako se Capital.com
 * `GET /markets` prevodi u ticker oblik koji korisnik vidi ("BTC/USD", "XAU/USD"),
 * uz filtriranje futures/wallet kripto varijanti. Replay mora da nudi ISTO, inače
 * korisnik u backtestu vidi parove koje u Settings-u nema (ili obrnuto).
 *
 * Pozivamo kontroler direktno (ne preko HTTP-a) da ne dupliramo logiku i da
 * izbegnemo dodatni round-trip. Kontroler već ima try/catch koji vraća default-e.
 *
 * @param fallbackOnly preskoči Capital poziv (koristi se u error putu kontrolera)
 */
export async function listInstruments(
  strapi: any,
  user: any,
  environment: 'demo' | 'real',
  opts: { fallbackOnly?: boolean } = {}
): Promise<{ pairs: string[]; instruments: InstrumentInfo[] }> {
  if (opts.fallbackOnly) {
    return {
      pairs: FALLBACK_INSTRUMENTS.map((i) => i.pair),
      instruments: FALLBACK_INSTRUMENTS,
    };
  }

  try {
    const mod = await import('../../ai-trader/controllers/ai-trader.js');

    // ⚠️ `ai-trader` kontroler je FACTORY oblik (`export default ({ strapi }) => ({...})`).
    // Međutim, OBLIK modula zavisi od build/runtime interop-a:
    //   - čist CJS:            mod.default === factory
    //   - ESM->CJS interop:    mod.default === { default: factory }
    //   - transpilovan await:  mod.default.default === factory
    // Zato ne pretpostavljamo jedan oblik — probamo sve dok ne nađemo funkciju
    // koja vraća objekat sa `availablePairs`.
    const candidates: any[] = [mod, mod?.default, mod?.default?.default];
    let controller: any = null;
    let factory: any = null;

    for (const cand of candidates) {
      if (!cand) continue;
      // Već objekat sa metodom (npr. `export default { ... }`).
      if (typeof cand.availablePairs === 'function') { controller = cand; break; }
      // Factory — pozovi sa strapi i proveri rezultat.
      if (typeof cand === 'function') {
        try {
          const produced = cand({ strapi });
          if (produced && typeof produced.availablePairs === 'function') {
            controller = produced;
            factory = cand;
            break;
          }
        } catch { /* probaj sledeći kandidat */ }
      }
    }

    if (!controller) {
      throw new Error(
        'ai-trader controller could not be resolved to an object with availablePairs ' +
        `(module keys: ${Object.keys(mod || {}).join(', ')})`,
      );
    }

    // Minimalni ctx koji `availablePairs` očekuje.
    //
    // VAŽNO: `ai-trader` kontroler čita `ctx.query`, `ctx.state.user` i koristi
    // `ctx.unauthorized(...)`. Takođe, u Strapi v5 `ctx.state.user.id` može biti
    // **documentId (UUID)**, ne broj — `resolveUserId()` tada radi DB lookup.
    // Zato moramo proslediti PUNOG korisnika iz baze (sa numeričkim `id`), inače
    // lookup padne i kontroler tiho vrati DEFAULT_PAIRS (4 para).
    let fullUser = user;
    try {
      if (user?.id !== undefined) {
        const byId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: typeof user.id === 'number' ? { id: user.id } : { documentId: user.id },
        });
        if (byId) fullUser = byId;
      }
    } catch { /* nastavi sa onim što imamo */ }

    const ctx = {
      state: { user: fullUser },
      query: { environment },
      unauthorized: (msg: string) => { throw new BacktestError(msg, 401, 'UNAUTHORIZED'); },
      throw: (status: number, msg: string) => { throw new BacktestError(msg, status); },
      internalServerError: (msg: string) => { throw new BacktestError(msg, 500); },
      badRequest: (msg: string) => { throw new BacktestError(msg, 400); },
    };

    const response = await controller.availablePairs(ctx);
    const raw = Array.isArray(response?.data) ? response.data : [];

    const instruments: InstrumentInfo[] = raw
      .map((p: any) => ({
        pair: String(p?.name || '').trim(),
        epic: String(p?.epic || '').trim(),
        category: String(p?.category || 'other').toLowerCase(),
      }))
      .filter((p: InstrumentInfo) => p.pair && p.epic);

    // Dijagnostika: `availablePairs` tiho vraća DEFAULT_PAIRS kada Capital ne
    // uspe (session 401, rate limit, itd.). To izgleda identično kao "radi ali
    // samo 4 para", pa ovde eksplicitno merimo da li je pala na default-e.
    //
    // Takođe beležimo KOJI je userId razrešen — Capital kredencijali se traže po
    // numeričkom `id`, pa pogrešan id = "No Capital.com API credentials" i tiha
    // zamena default-ima.
    strapi?.log?.info?.(
      `[Backtest] availablePairs returned ${raw.length} entries ` +
      `(${instruments.length} usable) for user ${fullUser?.id} ` +
      `(env=${environment}, suspended/blocked=${fullUser?.blocked === true})`
    );

    if (instruments.length === 0) {
      return {
        pairs: FALLBACK_INSTRUMENTS.map((i) => i.pair),
        instruments: FALLBACK_INSTRUMENTS,
      };
    }

    return {
      pairs: Array.from(new Set(instruments.map((i) => i.pair))),
      instruments,
    };
  } catch (err: any) {
    strapi?.log?.warn?.(`[Backtest] availablePairs failed: ${err.message} — using defaults`);
    return {
      pairs: FALLBACK_INSTRUMENTS.map((i) => i.pair),
      instruments: FALLBACK_INSTRUMENTS,
    };
  }
}

/** Remaining cooldown (ms) before this user may trigger another Capital fetch. */
export function getCooldownMs(userId: number): number {
  const last = lastFetchAt.get(userId) || 0;
  return Math.max(0, USER_FETCH_COOLDOWN_MS - (Date.now() - last));
}

/**
 * Fetch candles for replay.
 *
 * `days` is CLAMPED to the Capital depth limit for the timeframe — we never ask
 * for data that cannot exist, and we tell the client via `truncated`.
 */
export async function getCandles(
  strapi: any,
  params: {
    userId: number;
    environment: 'demo' | 'real';
    pair: string;
    /**
     * Pravi Capital EPIC za `pair`, ako ga klijent zna (dolazi iz instrument liste).
     *
     * ZAŠTO je ovo neophodno: `/backtest/instruments` vraća tačan `epic` za svaki
     * instrument, ali backtest je ranije pokušavao da ga PONOVO izvede iz naziva.
     * To ne može da radi za egzotiku — "ADA/BIT" (Cardano/Bitcoin) nije
     * `ADABIT`, pa je `/prices/ADABIT` vraćao 404 i chart je bio prazan za sve
     * osim par najčešćih FX parova.
     *
     * Kada je prosleđen, koristi se DOSLOVNO — bez ikakvog nagađanja.
     */
    epic?: string;
    timeframe?: string;
    days?: number;
  }
): Promise<CandleResponse> {
  const { userId, environment } = params;
  const pair = String(params.pair || '').trim();
  if (!pair) throw new BacktestError('`pair` is required (e.g. EUR/USD).');

  const timeframe = normalizeTimeframe(params.timeframe);
  const resolution = resolutionFromTimeframe(timeframe);
  const policy = resolutionPolicy(resolution);

  const requestedDays = Number.isFinite(Number(params.days)) && Number(params.days) > 0
    ? Math.floor(Number(params.days))
    : policy.maxDays;
  const days = Math.max(1, Math.min(requestedDays, policy.maxDays));
  const truncated = requestedDays > policy.maxDays;

  // ⚠️ REDOSLED JE KRITIČAN.
  //
  // Bilo je: `mapPairToEpic(pair) || await resolveBacktestEpic(...)`
  //
  // Ali `mapPairToEpic` NIKAD ne vraća falsy — uvek izbaci string (u najgorem
  // slučaju "ADABIT"). Zato se `resolveBacktestEpic` NIKAD nije pozvao, pa su i
  // `isFastEpic` i `knownEpic` bili mrtav kod. Posledica: svaki instrument osim
  // par najčešćih FX parova je dobijao izmišljen EPIC i 404.
  //
  // Sada: 1) eksplicitni EPIC iz instrument liste, 2) deterministička mapa/fast
  // put kroz `resolveBacktestEpic` (koja zna i za `knownEpic`), 3) Capital search.
  const epic = params.epic
    ? String(params.epic).trim()
    : await resolveBacktestEpic(strapi, userId, environment, pair);
  if (!epic) {
    throw new BacktestError(`Unknown instrument "${pair}".`, 400, 'UNKNOWN_INSTRUMENT');
  }

  // Collapse concurrent identical requests (double-click / two tabs) into one.
  const key = `${userId}:${environment}:${epic}:${resolution}:${days}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const run = (async (): Promise<CandleResponse> => {
    // Per-user gate for the WHOLE request (fetch + clamp), never global.
    setUserBacktestActive(userId, true, `Backtest replay ${pair} ${timeframe}`);

    let result;
    try {
      result = await ensureBacktestCandles(
        strapi, userId, environment, pair, timeframe, days,
        { epic, skipUserGate: true }   // API owns the gate for the whole request
      );
    } finally {
      setUserBacktestActive(userId, false);
    }

    const progress = result.progress;
    const servedFromCache = progress.apiRequests === 0;
    if (!servedFromCache) lastFetchAt.set(userId, Date.now());

    const candles = result.candles.map((c) => ({
      time: Math.floor(c.open_time / 1000),   // ms → s (lightweight-charts)
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume || 0,
    }));

    return {
      pair,
      epic,
      timeframe,
      resolution,
      days,
      maxDays: policy.maxDays,
      truncated,
      candles,
      meta: {
        count: candles.length,
        cached: progress.cached,
        fetched: progress.fetched,
        apiRequests: progress.apiRequests,
        servedFromCache,
        cooldownMs: getCooldownMs(userId),
      },
    };
  })();

  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    inFlight.delete(key);
    setUserBacktestActive(userId, false);
  }
}
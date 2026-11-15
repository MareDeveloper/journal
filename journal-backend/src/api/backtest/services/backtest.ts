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

  const epic = mapPairToEpic(pair) || await resolveBacktestEpic(strapi, userId, environment, pair);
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
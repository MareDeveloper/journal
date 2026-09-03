/**
 * Backtest Data Service
 *
 * Request-budget-safe historical candle loader for the Backtesting Engine.
 *
 * KEY DESIGN GOALS (rate-limit discipline):
 *   1. CACHE-FIRST — before any Capital.com call, check the `backtest-candle`
 *      cache. Repeat backtests and the live Playbook scanner cost ZERO requests.
 *   2. RESOLUTION-AWARE — 90-day scans use HOUR / HOUR_4 / DAY (bounded pages).
 *      5m/15m are capped to Capital's limited intraday depth (~a few days).
 *   3. SEQUENTIAL, RATE-LIMITED — every fetch goes through executeWithRetry()
 *      (global 3 req/s token bucket) and pages run one-after-another.
 *   4. BACKTEST GATE — while a large download is draining the bucket, live
 *      auto-execution (Price Engine / Auto-Trader) can pause via checkGate().
 *
 * 90-day request budget (worst case, per pair):
 *   - HOUR   ≈ 2160 candles  → ~3 pages of 1000 →  ~3 requests
 *   - HOUR_4 ≈  540 candles  →  ~1 page          →  ~1 request
 *   - DAY    ≈   90 candles  →  ~1 page          →  ~1 request
 *   - 5m/15m → capped window (see below)         →  2-4 requests
 * With ≤ 2 monitored pairs, a full 90-day backtest ≈ 2-8 requests first run,
 * then 0 forever.
 */

import 'dotenv/config';
import { executeWithRetry } from '../api/agent/services/capital-auth';

export type Resolution = 'MINUTE_5' | 'MINUTE_15' | 'HOUR' | 'HOUR_4' | 'DAY';

export interface BacktestCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  open_time: number; // ms
}

export interface FetchProgress {
  epic: string;
  resolution: Resolution;
  requested: number;   // candles wanted in the window
  cached: number;      // already in cache
  fetched: number;     // newly fetched this run
  apiRequests: number; // Capital.com calls made this run
}

interface MapPairToEpicOptions { epic?: string }

/**
 * Signal/flag set while a backtest download is actively draining the API budget.
 * Price Engine / Auto-Trader check `checkGate()` before executing trades.
 */
let backtestGate = false;
let gateDetails: string | null = null;

/** Set/unset the backtest gate. */
export function setBacktestGate(active: boolean, details?: string): void {
  backtestGate = active;
  gateDetails = active ? details || 'backtest data download in progress' : null;
}

// ================================================================
// LIVE-TRADING PAUSE (user-initiated)
// ----------------------------------------------------------------
// A user can pause live auto-trading from the Backtest page so they can run
// a backtest without the Auto-Trader / Price Engine placing trades at the
// same time. `checkBacktestGate()` honors this flag, so live engines pause.
// This is INDEPENDENT of `backtestActive` so it does NOT block a new backtest
// from starting — it only pauses live execution.
// ================================================================

let livePaused = false;
let livePauseReason: string | null = null;

/** Pause live auto-trading (Auto-Trader / Price Engine / Trade Manager). */
export function setLivePaused(paused: boolean, reason?: string): void {
  livePaused = paused;
  livePauseReason = paused ? reason || 'user requested pause' : null;
}

/** Is live auto-trading currently paused by the user? */
export function isLivePaused(): boolean {
  return livePaused;
}

/** Current live-pause reason (for status endpoints). */
export function getLivePauseReason(): string | null {
  return livePauseReason;
}

// ================================================================
// BACKTEST RUNTIME COORDINATOR
// ----------------------------------------------------------------
// Global mutual-exclusion + stop support. A backtest is "active" for the
// WHOLE run (data fetch + simulation + aggregation), not just the fetch.
// While active, live auto-execution (Price Engine / Auto-Trader) pauses via
// checkBacktestGate(). A user can request a stop; the engine polls the flag
// and aborts cleanly. The two never run simultaneously.
// ================================================================

let backtestActive = false;
const abortRequests = new Set<number>();

/** Mark a backtest as running/finished. */
export function setBacktestActive(active: boolean): void {
  backtestActive = active;
  if (!active) {
    // A finished/aborted backtest clears abort requests so a later run is clean.
    abortRequests.clear();
  }
}

/** Is a backtest currently running? */
export function getBacktestActive(): boolean {
  return backtestActive;
}

/** User asks the running backtest to stop. */
export function requestBacktestAbort(userId: number): void {
  abortRequests.add(userId);
}

/** Clear a user's pending abort request (called at the start of a fresh run). */
export function clearBacktestAbort(userId: number): void {
  abortRequests.delete(userId);
}

/** Has this user asked the running backtest to stop? */
export function checkBacktestAbort(userId: number): boolean {
  return abortRequests.has(userId);
}

/** Live execution systems call this before placing a trade. */
export function checkBacktestGate(): { busy: boolean; details: string | null } {
  if (backtestActive) {
    return { busy: true, details: gateDetails || 'backtest in progress' };
  }
  if (backtestGate) {
    return { busy: true, details: gateDetails };
  }
  if (livePaused) {
    return { busy: true, details: livePauseReason || 'live trading paused by user' };
  }
  return { busy: false, details: null };
}

/**
 * Convert a pair (e.g. "EUR/USD", "XAU/USD") to a Capital.com EPIC.
 */
export function mapPairToEpic(pair: string, opts?: MapPairToEpicOptions): string {
  if (opts?.epic) return opts.epic;
  const n = pair.trim().toUpperCase().replace(/\s+/g, '');
  if (n === 'XAU/USD' || n === 'XAUUSD' || n === 'GOLD') return 'GOLD';
  if (n === 'XAG/USD' || n === 'XAGUSD' || n === 'SILVER') return 'SILVER';
  if (n === 'BTC/USD' || n === 'BTCUSD') return 'BTCUSD';
  if (n === 'ETH/USD' || n === 'ETHUSD') return 'ETHUSD';
  return n.replace('/', '');
}

/**
 * Runtime memo of "pair name → real Capital EPIC" so instruments that need a
 * Capital market search (commodities, indexes, non ticker-style names) only pay
 * for that lookup once per server process.
 */
const RESOLVED_EPICS: Record<string, string> = {};

/**
 * True when the deterministic mapPairToEpic() output is already the real,
 * fetchable Capital EPIC (FX pairs, the metals & crypto fast-paths). Instruments
 * with spaces/dots or non-ticker names (CRUDE OIL SPOT, "US 500", etc.) must be
 * resolved via a Capital market lookup, mirroring the live Price Engine.
 */
function isFastEpic(pair: string, naive: string): boolean {
  const p = pair.trim().toUpperCase();
  // Explicit known fast-paths (their naive mapping is already the exact epic).
  if (['XAU/USD', 'XAG/USD', 'BTC/USD', 'ETH/USD', 'GOLD', 'SILVER'].includes(p)) return true;
  // FX / crypto in ticker style: "EUR/USD"/"EURUSD" — naive strip produces the real epic.
  if (p.includes('/')) {
    const [b, q] = p.split('/');
    if (/^[A-Z]{3}$/.test(b) && /^[A-Z]{2,7}$/.test(q)) return true;
  }
  if (/^[A-Z]{3}(USD|EUR|GBP|JPY|AUD|NZD|CAD|CHF)$/.test(p)) return true;
  return false;
}

/**
 * Resolve the actual Capital.com EPIC for a pair used to fetch backtest candles.
 * Uses the deterministic fast map for standard instruments and a runtime Capital
 * market search (same as the live engine) for everything else.
 */
async function resolveBacktestEpic(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  pair: string,
  opts?: MapPairToEpicOptions
): Promise<string> {
  if (opts?.epic) return opts.epic;
  const naive = mapPairToEpic(pair, opts);
  if (isFastEpic(pair, naive)) return naive;
  const key = pair.trim().toUpperCase();
  if (RESOLVED_EPICS[key]) return RESOLVED_EPICS[key];

  try {
    const { resolveEpic } = await import('../api/agent/services/market-data.js');
    const resolved = await resolveEpic(strapi, userId, pair, environment);
    if (resolved && typeof resolved === 'string' && resolved.length) {
      RESOLVED_EPICS[key] = resolved;
      return resolved;
    }
  } catch (err: any) {
    strapi.log?.warn?.(`[BacktestData] EPIC resolve failed for ${pair}: ${err.message}`);
  }
  return naive;
}

/**
 * Capital.com resolution string from a user timeframe ("5m","15m","1H","4H","1D").
 */
export function resolutionFromTimeframe(timeframe: string): Resolution {
  const tf = (timeframe || '').toUpperCase();
  if (tf === '5M' || tf === '5') return 'MINUTE_5';
  if (tf === '15M' || tf === '15') return 'MINUTE_15';
  if (tf === '1H' || tf === '60' || tf === 'H1') return 'HOUR';
  if (tf === '4H' || tf === 'H4' || tf === '240') return 'HOUR_4';
  if (tf === '1D' || tf === 'D1' || tf === 'DAILY') return 'DAY';
  return 'HOUR_4';
}

/**
 * Max safe request window (days) and per-page candle cap for a resolution.
 * Keeps the request budget bounded and matches Capital's intraday depth.
 */
export function resolutionPolicy(res: Resolution): { maxDays: number; pageSize: number } {
  switch (res) {
    case 'MINUTE_5':
      return { maxDays: 2, pageSize: 1000 };  // ~576/day; 2 days ≈ ~1150 → 2 pages
    case 'MINUTE_15':
      return { maxDays: 7,  pageSize: 1000 }; // ~96/day; 7 days ≈ ~672 → 1 page
    case 'HOUR':
      return { maxDays: 90, pageSize: 1000 }; // ~24/day; 90 days = 2160 → 3 pages
    case 'HOUR_4':
      return { maxDays: 90, pageSize: 1000 }; // ~6/day; 90 days ≈ 540 → 1 page
    case 'DAY':
      return { maxDays: 90, pageSize: 1000 }; // 90 → 1 page
    default:
      return { maxDays: 90, pageSize: 1000 };
  }
}

/**
 * Fetch and cache historical candles for an epic over a window, bounded by
 * the resolution policy. Returns the merged (cached + fetched), time-ascending
 * candle array, plus a progress report.
 *
 * The window `days` is clamped to `policy.maxDays`; using 1H/4H/1D for ≥ weeks.
 */
export async function ensureBacktestCandles(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  pair: string,
  timeframe: string,
  days: number,
  opts?: { epic?: string; pageSize?: number; onPage?: (p: FetchProgress) => void }
): Promise<{ candles: BacktestCandle[]; progress: FetchProgress }> {
  const resolution = resolutionFromTimeframe(timeframe);
  const policy = resolutionPolicy(resolution);
  const cappedDays = Math.max(1, Math.min(days, policy.maxDays));
  const pageSize = opts?.pageSize || policy.pageSize;
  // Resolve the Capital.com EPIC. Fast, deterministic mapping is used for FX /
  // metals / crypto (no network). Anything else (named commodities like
  // "CRUDE OIL SPOT", equity indexes, etc.) is resolved via the same Capital
  // market lookup the live Price Engine uses — the naive "strip spaces/slash"
  // fallback returns a bogus epic (e.g. CRUDEOILSPOT) that 404s → 0 candles.
  const epic = await resolveBacktestEpic(strapi, userId, environment, pair, opts);

  const now = Date.now();
  const fromMs = now - cappedDays * 24 * 3600 * 1000;

  const cache = strapi.db.query('api::backtest-candle.backtest-candle');

  // 1. Read existing cache for this window.
  const cachedRows = await cache.findMany({
    where: {
      user: userId,
      epic,
      resolution,
      open_time: { $gte: new Date(fromMs).toISOString() },
    },
    sort: { open_time: 'asc' },
    limit: 50000,
  });
  const cachedMap = new Map<number, BacktestCandle>();
  const cached = cachedRows || [];
  for (const r of cached) {
    // `open_time` lives on the ROW, not inside `r.ohclv`. Re-attach it to each
    // cached candle so callers (engine simulation → entryTime → signature notes)
    // always have a real timestamp. Previously these rows leaked NO `open_time`,
    // so a repeat run served solely from this cache produced `open_time: undefined`
    // → `new Date(undefined).toISOString()` → RangeError "Invalid time value".
    const t = new Date(r.open_time).getTime();
    if (isNaN(t)) continue;
    cachedMap.set(t, { ...(r.ohclv as BacktestCandle), open_time: t });
  }

  const progress: FetchProgress = {
    epic,
    resolution,
    requested: Math.round(cappedDays * (3600_000 / msPerResolution(resolution))),
    cached: cachedMap.size,
    fetched: 0,
    apiRequests: 0,
  };

  // 2. If fully cached within the window, return immediately (ZERO requests).
  const mostRecentCached = cachedMap.size > 0 ? Math.max(...cachedMap.keys()) : 0;
  if (mostRecentCached >= fromMs && mostRecentCached >= lastBound(now - 3600_000)) {
    // Only trust cache if its most recent candle is recent enough (within ~1 res).
    if (opts?.onPage) opts.onPage(progress);
    const arr = Array.from(cachedMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v);
    return { candles: arr, progress };
  }

  // 3. Fetch the full window (or the unfetched tail) from Capital.com, paged.
  //    This is a deliberate, user-triggered operation → set the backtest gate
  //    so live auto-execution pauses while the bucket is draining.
  setBacktestGate(true, `Pre-fetching ${cappedDays}d ${resolution} for ${pair}`);

  const candles: BacktestCandle[] = [];
  const freshAdded: BacktestCandle[] = [];

  try {
    // Because `/prices/{epic}` with `max` returns the NEWEST candles up to
    // pageSize, a single call covers the requested window (capped to pageSize).
    // Paging with `from`/`to` is not supported for intraday resolutions (400),
    // so we issue ONE request per backtest fetch.
    const page = await fetchPage(strapi, userId, environment, epic, resolution, fromMs, Date.now(), pageSize);
    progress.apiRequests++;
    // Let the user's "Stop" interrupt right after the (possibly slow) download.
    if (checkBacktestAbort(userId)) {
      const err: any = new Error('Backtest aborted by user');
      err.name = 'BacktestAbortedError';
      throw err;
    }

    const toInsert: any[] = [];
    for (const c of page) {
      if (!cachedMap.has(c.open_time)) {
        candles.push(c);
        freshAdded.push(c);
        cachedMap.set(c.open_time, c);
        toInsert.push({ ...c, open_time: c.open_time });
      }
      }

    if (toInsert.length > 0) {
      await cacheServiceUpsert(strapi, userId, epic, resolution, toInsert);
      progress.fetched += toInsert.length;
    }

    if (opts?.onPage) opts.onPage(progress);
  } finally {
    setBacktestGate(false);
  }

  // 4. Merge cached + fresh, sort ascending, return.
  const merged = Array.from(cachedMap.values())
    .concat(freshAdded.filter((f) => !cachedMap.has(f.open_time)))
    .sort((a, b) => a.open_time - b.open_time);

  return { candles: merged, progress };
}

/** ms per candle in a resolution (used for budget estimation). */
function msPerResolution(res: Resolution): number {
  switch (res) {
    case 'MINUTE_5':  return 5 * 60_000;
    case 'MINUTE_15': return 15 * 60_000;
    case 'HOUR':      return 60 * 60_000;
    case 'HOUR_4':    return 4 * 60 * 60_000;
    case 'DAY':       return 24 * 60 * 60_000;
    default:          return 60 * 60_000;
  }
}

/** Latest allowed cached timestamp (allow ~1 resolution of staleness). */
function lastBound(now: number): number {
  return now;
}

/**
 * Fetch one page of candles from Capital.com via the global rate limiter.
 */
async function fetchPage(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  epic: string,
  resolution: Resolution,
  fromMs: number,
  toMs: number,
  pageSize: number
): Promise<BacktestCandle[]> {
  // Historical OHLCV is PUBLIC market data — identical for every user. The only
  // reason it's fetched through the requesting user's broker session is that
  // capital-auth's executeWithRetry() scopes auth per user. A non-owner / learning
  // user typically has NO Capital.com credentials configured (the whole live/price
  // feed authenticates as the OWNER), so fetching with `userId` fails → empty page
  // → <30 candles → 0 backtest trades ("nothing happens"). We fix that by falling
  // back to the OWNER's credentials (always a valid market-data source). The returned
  // candles are still cached under the requesting user's id elsewhere — public data —
  // so the per-user cache stays consistent.
  const maxCandles = Math.max(2, Math.round((toMs - fromMs) / msPerResolution(resolution)));
  const cappedMax = Math.min(maxCandles, pageSize);

  async function fetchRaw(authUserId: number, env: 'demo' | 'real'): Promise<BacktestCandle[]> {
    // Capital.com's /prices/{epic} supports `from`+`to` ONLY for daily (and higher)
    // resolutions. For intraday resolutions (MINUTE_*, HOUR, HOUR_4) it rejects
    // `from`/`to` with HTTP 400; the supported API is `max` + `pageSize` (returns the
    // NEWEST `max` candles), exactly as the live AI-Review / market data code uses it.
    const response = await executeWithRetry<any>(
      strapi,
      authUserId,
      env,
      `backtest/${epic}`,
      (client) =>
        client.get(`/prices/${epic}`, {
          params: {
            resolution,
            max: cappedMax,
            pageSize,
          },
        })
    );

    const prices = response.data?.prices || [];
    return prices
      .map((p: any) => ({
        open: p.openPrice?.bid ?? p.openPrice?.ask ?? 0,
        high: p.highPrice?.bid ?? 0,
        low: p.lowPrice?.bid ?? 0,
        close: p.closePrice?.bid ?? 0,
        volume: p.lastTradedVolume ?? 0,
        open_time: p.snapshotTime ? new Date(p.snapshotTime).getTime() : 0,
      }))
      .filter((c: BacktestCandle) => c.open_time > 0 && c.open > 0)
      .sort((a: BacktestCandle, b: BacktestCandle) => a.open_time - b.open_time);
  }

  try {
    return await fetchRaw(userId, environment);
  } catch (firstErr: any) {
    // Only fall back to the owner when the requesting user's own session can't serve
    // market data (missing creds / auth failure). If the caller already passed the
    // owner as `userId` there is nothing more to try.
    const owner = await resolveOwnerUser(strapi);
    const ownerId = owner?.id ?? null;
    if (ownerId === null || ownerId === userId) {
      strapi.log.warn(`[BacktestData] Failed to fetch ${resolution} ${epic} for user ${userId}: ${firstErr.message}`);
      return [];
    }

    strapi.log.warn(
      `[BacktestData] User ${userId} has no working Capital session (${firstErr.message}). ` +
      `Falling back to owner ${ownerId} for market data of ${epic} ${resolution}.`
    );

    const ownerEnv = (owner?.account_type === 'real') ? 'real' : 'demo';
    // Try the caller's requested environment first, then the owner's default.
    const envCandidates: Array<'demo' | 'real'> = [environment, ownerEnv];
    for (const env of envCandidates) {
      try {
        return await fetchRaw(ownerId, env);
      } catch (ownerErr: any) {
        strapi.log.warn(`[BacktestData] Owner fallback fetch (${env}) ${epic} failed too: ${ownerErr.message}`);
      }
    }

    return [];
  }
}

/** Resolve the app owner (the shared market-data/session holder) by email. */
async function resolveOwnerUser(strapi: any): Promise<any | null> {
  const ownerEmail = process.env.JOURNAL_USER_EMAIL;
  if (!ownerEmail) return null;
  try {
    return await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email: ownerEmail },
    });
  } catch (err: any) {
    strapi.log?.warn?.(`[BacktestData] Could not resolve owner user: ${err.message}`);
    return null;
  }
}

/**
 * Insert fetched candles into the cache table (handles the service helper).
 */
async function cacheServiceUpsert(
  strapi: any,
  userId: number,
  epic: string,
  resolution: string,
  candles: any[]
): Promise<void> {
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    // A backtest download can be pre-caching a LOT of candles. If the user hit
    // "Stop", honor it promptly (between DB awaits) instead of grinding through
    // every remaining insert. Throws with the exact marker the engine maps to a
    // clean `stopped` result.
    if (i % 25 === 0 && checkBacktestAbort(userId)) {
      const err: any = new Error('Backtest aborted by user');
      err.name = 'BacktestAbortedError';
      throw err;
    }
    try {
      const existing = await strapi.db.query('api::backtest-candle.backtest-candle').findOne({
        where: {
          user: userId,
          epic,
          resolution,
          open_time: new Date(c.open_time).toISOString(),
        },
      });
      if (existing) continue;
      await strapi.db.query('api::backtest-candle.backtest-candle').create({
        data: {
          user: userId,
          epic,
          resolution,
          open_time: new Date(c.open_time).toISOString(),
          ohclv: {
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume ?? 0,
          },
        },
      });
    } catch {
      // ignore duplicate-race
    }
  }
}

/**
 * READ-ONLY recent-window accessor for the live path (C5).
 *
 * Returns the last `n` cached candles for a pair/timeframe WITHOUT fetching from
 * Capital.com and WITHOUT toggling the backtest gate. If the cache has no recent
 * rows it returns what it has (possibly empty) so the caller can degrade. This
 * lets the live Playbook/signature scanner read a small pre-entry window at
 * zero request cost — the same candles the backtest engine caches.
 */
export async function readRecentCachedCandles(
  strapi: any,
  userId: number,
  pair: string,
  timeframe: string,
  n: number = 30
): Promise<BacktestCandle[]> {
  try {
    const resolution = resolutionFromTimeframe(timeframe);
    const epic = mapPairToEpic(pair);
    const cache = strapi.db.query('api::backtest-candle.backtest-candle');
    const now = Date.now();

    const rows = await cache.findMany({
      where: {
        user: userId,
        epic,
        resolution,
      },
      sort: { open_time: 'desc' },
      limit: Math.max(n, 1),
    });

    return (rows || [])
      .filter((r: any) => r && r.ohclv)
      .map((r: any) => ({
        open_time: new Date(r.open_time).getTime(),
        open: r.ohclv.open,
        high: r.ohclv.high,
        low: r.ohclv.low,
        close: r.ohclv.close,
        volume: r.ohclv.volume ?? 0,
      }))
      .reverse(); // oldest → newest
  } catch {
    return [];
  }
}

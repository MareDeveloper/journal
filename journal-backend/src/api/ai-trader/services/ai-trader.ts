/**
 * AI Trader Service
 * Handles trade execution via Capital.com API
 * Only usable by the app owner (JOURNAL_USER_EMAIL)
 */

import 'dotenv/config';

// Use shared Capital.com auth module — same cache/locks as market-data.ts
import {
  executeWithRetry,
  getAuthenticatedClient,
} from '../../agent/services/capital-auth';

// Use the shared EPIC resolution from market-data service.
// resolveEpic() dynamically resolves ANY pair name (e.g. "ETH/USD" → "ETHUSD")
// by checking a runtime cache first, then falling back to Capital.com's API.
// EPICs discovered at runtime are cached for the lifetime of the process.
import { resolveEpic } from '../../agent/services/market-data';

// In-memory cache for dealing rules per epic (survives the session lifetime)
const dealingRulesCache = new Map<string, { minDealSize: number; increment: number; pipValue: number; pip: number; minStopDistance: number; maxStopDistance: number }>();

/**
 * Check if the user is the app owner
 */
async function isOwner(strapi: any, userId: number): Promise<boolean> {
  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId },
  });
  if (!dbUser) return false;
  const ownerEmail = process.env.JOURNAL_USER_EMAIL;
  return ownerEmail ? dbUser.email === ownerEmail : false;
}

/**
 * Resolve a user's numeric ID from various ID formats
 */
async function resolveUserId(strapi: any, user: any): Promise<number> {
  if (typeof user.id === 'number') return user.id;
  if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
    return parseInt(user.id, 10);
  }
  const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { documentId: user.id },
  });
  if (!userByDocId) throw new Error('User not found');
  return userByDocId.id;
}

/**
 * Fetch dealing rules and pip value for a specific epic from Capital.com.
 *
 * Calls GET /markets/{epic} and extracts:
 *   - minDealSize: minimum position size for this instrument
 *   - increment:   the step size (e.g. 0.01 for most forex)
 *   - pipValue:    pip value per lot (heuristic, INFORMATIONAL ONLY — see note below)
 *
 * Results are cached in-memory so we only call the API once per epic per session.
 *
 * ⚠️ `pipValue` is NOT used for position sizing. Capital.com's deal `size` is in
 * units of the underlying, so the money at risk is `size × |entry − SL|` with a
 * factor of exactly 1.0. This was verified against real executed trades across
 * instrument classes (EUR/USD, XAU/USD, OIL_CRUDE, US500 — all implied factor
 * 1.0000). Sizing therefore uses `riskAmount / priceRisk` directly (see
 * price-engine.ts / auto-trader.ts). A previous pip/pipValue-based sizing attempt
 * produced wrong sizes (gold ≈10× too small) and was reverted — do NOT reintroduce it.
 */
export async function getDealingRules(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  epic: string
): Promise<{ minDealSize: number; increment: number; pipValue: number; pip: number; minStopDistance: number; maxStopDistance: number }> {
  const cacheKey = epic.toUpperCase();
  const cached = dealingRulesCache.get(cacheKey);
  if (cached) return cached;

  try {
    const client = await getAuthenticatedClient(strapi, userId, environment);
    const response = await client.get(`/markets/${epic}`);

    // Capital.com returns marketDetails array
    const data = response.data;
    const marketDetail = data.marketDetails?.[0] || data;
    const dealingRules = marketDetail.dealingRules || {};

    // minDealSize is the absolute minimum deal size for this instrument
    // Common values: 0.01 (forex), 0.1 (commodities/gold), 1 (indices)
    const minDealSize = dealingRules.minDealSize?.value ?? 0.01;

    // increment (step size) – not always present in dealingRules,
    // so default to 0.01 which covers most instruments
    const increment = dealingRules.increment?.value ?? 0.01;

    // Minimum / maximum STOP distance (in price units) the broker accepts.
    // Capital rejects an order with `error.invalid.stoploss.minvalue` when the
    // stop sits closer to the market than this. We read it so we can nudge the
    // SL (and, proportionally, the TP) to a level the broker will accept instead
    // of having the whole trade rejected. 0 = unknown → no correction applied.
    const minStopDistance = Number(dealingRules.minStopDistance?.value) || 0;
    const maxStopDistance = Number(dealingRules.maxStopDistance?.value) || 0;

    // pip — Capital.com API vraća pip vrednost instrumenta direktno
    // (npr. 0.0001 za EUR/USD, 0.01 za USD/JPY, 0.01 za XAU/USD)
    // Ovo je NAJTAČNIJI način da znamo pip size.
    const instrument = marketDetail.instrument || {};
    const pip = instrument.pip ?? 0;
    const instrumentType = marketDetail.instrumentType || marketDetail.type || '';
    
    // pipValue: vrednost 1 pipa u account currency (USD) po standardnom lotu
    // Capital.com API ne vraća pipValue direktno, računamo ga:
    //   Za forex: 1 pip na standardnom lotu = $10 za USD parove
    //   Za ostalo: koristimo snapshot cenu i pip da procenimo
    let pipValue = 0;
    const snapshot = data.snapshot || {};
    const bidPrice = snapshot?.bid || 0;
    const offerPrice = snapshot?.offer || 0;
    const midPrice = (bidPrice + offerPrice) / 2 || 0;

    if (pip > 0) {
      // Izračunaj pip value na osnovu pip-a i tipa instrumenta
      // Za forex: 1 lot = 100,000 jedinica base currency
      // pipValue = pip × 100,000 / (exchange_rate ako je USD quote)
      const instrumentName = (marketDetail.instrumentName || marketDetail.name || epic || '').toUpperCase();
      const isForex = instrumentType?.toLowerCase() === 'currencies' || 
                       instrumentType?.toLowerCase() === 'fx' ||
                       instrumentType?.toLowerCase() === 'forex' ||
                       (!instrumentType && /^[A-Z]{3}\/[A-Z]{3}$/.test(marketDetail.instrumentName || ''));
      
      if (isForex) {
        // Standard forex: pip value = pip × 100,000
        // Ako je quote currency USD (EUR/USD, GBP/USD): pipValue = pip × 100,000 / 1 = 10
        // Ako je base currency USD (USD/JPY): pipValue = pip × 100,000 / (bid ili 1)
        if (instrumentName.startsWith('USD/') || instrumentName.startsWith('USD')) {
          pipValue = (pip * 100000) / (midPrice || 1);
        } else {
          pipValue = pip * 100000;
        }
      } else if (instrumentType?.toLowerCase() === 'commodities' || 
                 instrumentType?.toLowerCase() === 'commodity' ||
                 instrumentName.includes('XAU') || instrumentName.includes('XAG') ||
                 instrumentName.includes('GOLD') || instrumentName.includes('SILVER')) {
        // Commodities: 1 lot = 100 oz (gold), pip value ≈ $10
        pipValue = pip * 1000; // Approximate
        if (pipValue < 1) pipValue = 10.0; // Minimum $10
      } else if (instrumentType?.toLowerCase() === 'indices' || 
                 instrumentType?.toLowerCase().includes('index')) {
        // Indices: pip = 1.0, pip value ≈ $5-10
        pipValue = pip * 10;
        if (pipValue < 1) pipValue = 5.0;
      } else {
        // Crypto, other: use pip × mid price
        pipValue = pip * 1000;
        if (pipValue < 0.1) pipValue = 1.0;
      }
    }

    // Fallback ako nismo mogli da izračunamo pip value
    if (pipValue <= 0) {
      const isCrypto = instrumentType?.toLowerCase() === 'cryptocurrencies' ||
                        instrumentType?.toLowerCase() === 'crypto';
      pipValue = isCrypto ? 1.0 : 10.0;
    }

    strapi.log.info(
      `[AITrader] Dealing rules for ${epic}: minDealSize=${minDealSize}, ` +
      `increment=${increment}, pip=${pip}, pipValue=${pipValue.toFixed(2)}, ` +
      `minStopDistance=${minStopDistance}, maxStopDistance=${maxStopDistance}, type=${instrumentType}`
    );

    const result = { minDealSize, increment, pipValue, pip, minStopDistance, maxStopDistance };
    dealingRulesCache.set(cacheKey, result);
    return result;
  } catch (error: any) {
    // Cannot reach Capital or market not found — use safe defaults
    strapi.log.warn(`[AITrader] Failed to fetch dealing rules for ${epic}: ${error.message}. Using safe defaults.`);
    const defaults = { minDealSize: 0.01, increment: 0.01, pipValue: 10.0, pip: 0.0001, minStopDistance: 0, maxStopDistance: 0 };
    dealingRulesCache.set(cacheKey, defaults);
    return defaults;
  }
}

/** Number of decimal places in a step value (handles exponent notation like 1e-5). */
function countDecimals(value: number): number {
  const s = String(value);
  const eIndex = s.toLowerCase().indexOf('e');
  if (eIndex >= 0) {
    const base = s.slice(0, eIndex);
    const exp = parseInt(s.slice(eIndex + 1), 10) || 0;
    const frac = (base.split('.')[1] || '').length;
    return Math.max(0, frac - exp);
  }
  return (s.split('.')[1] || '').length;
}

/**
 * Adjust a requested trade size so it complies with the instrument's dealing rules.
 *
 * 1. Rounds the size DOWN to the nearest valid increment (step) — NEVER up, so the
 *    dollars actually at risk can never exceed the user's configured risk %.
 * 2. Reports (via `belowMinimum`) when the rounded size is below the instrument's
 *    minimum deal size. The caller must then SKIP the trade — silently bumping the
 *    size up to the broker minimum would risk MORE than the user configured.
 */
export function adjustSizeForDealingRules(
  requestedSize: number,
  minDealSize: number,
  increment: number
): { adjustedSize: number; wasAdjusted: boolean; belowMinimum: boolean } {
  const step = increment > 0 ? increment : 0.01;

  // Round DOWN to the nearest valid increment. The tiny epsilon protects against
  // floating-point residue (e.g. 0.33 / 0.01 = 32.999999... would floor to 0.32).
  const steps = Math.floor(requestedSize / step + 1e-9);
  let adjustedSize = steps * step;

  // Strip floating-point noise (e.g. 0.30000000000000004) by snapping to the
  // increment's decimal precision.
  adjustedSize = Number(adjustedSize.toFixed(Math.min(countDecimals(step), 10)));

  const belowMinimum = adjustedSize < minDealSize;
  const wasAdjusted = Math.abs(adjustedSize - requestedSize) > 0.0000001;
  return { adjustedSize, wasAdjusted, belowMinimum };
}

// ================================================
// PUBLIC API
// ================================================

/**
 * Read the raw account snapshot from Capital.com /accounts.
 * Internal helper — callers should use getAccountInfo() for the guard.
 */
async function fetchAccountSnapshot(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<{
  balance: number;
  available: number;
  deposit: number;
  profitLoss: number;
  currency: string;
  accountId?: string;
}> {
  const response = await executeWithRetry<any>(
    strapi, userId, environment, 'accounts',
    (client) => client.get('/accounts')
  );

  // axios client.get() returns AxiosResponse — need to access .data for the actual payload
  const payload = response.data;

  const accounts = payload.accounts || payload;
  const accountList: any[] = Array.isArray(accounts) ? accounts : [accounts];

  // Pick the account the session actually trades on: Capital.com flags it
  // `preferred: true`. Falling back to the first ENABLED account (and only then
  // to whatever is in the list) avoids reporting a different account's balance.
  const account =
    accountList.find((a) => a?.preferred === true) ||
    accountList.find((a) => a?.status === 'ENABLED') ||
    accountList[0];

  if (!account) {
    throw new Error('No account data returned from Capital.com');
  }

  // A 200 whose body carries no `balance` object is a malformed/partial response,
  // NOT a zero balance. Reporting 0 here is what made a funded account look empty
  // (and made both engines refuse to trade), so fail loudly instead.
  if (!account.balance || typeof account.balance !== 'object') {
    throw new Error(
      `Capital.com returned an account without balance data (accountId ${account.accountId ?? 'unknown'})`
    );
  }

  // Capital.com returns balance fields nested under a "balance" object
  const bal = account.balance;

  return {
    balance: bal.balance || 0,
    available: bal.available || bal.balance || 0,
    deposit: bal.deposit || 0,
    profitLoss: bal.profitLoss || bal.pnl || 0,
    currency: account.currency || 'USD',
    accountId: account.accountId,
  };
}

/**
 * Pure classification of a sequence of balance reads (no I/O).
 *
 * Returns which snapshot to trust and whether a zero balance is CONFIRMED.
 * Exported separately so it can be unit-tested without touching Capital.com.
 *
 * Rules:
 *   • first read > 0                          → use it, not depleted.
 *   • first read <= 0 and deposit <= 0        → confirmed depleted.
 *   • first read <= 0 and deposit > 0 (glitch signature):
 *       – if ANY later read is > 0            → use that read, NOT depleted.
 *       – else                                → keep the zero, and mark depleted
 *                                               ONLY when every later read also
 *                                               returned <= 0 (no read errors).
 *   • a read error during the sequence        → cannot confirm depletion.
 */
export function classifyBalanceReads<T extends { balance: number; deposit: number }>(
  first: T,
  laterReads: Array<{ snap: T } | { error: string }>
): { chosen: T; depletedConfirmed: boolean } {
  if (first.balance > 0) {
    return { chosen: first, depletedConfirmed: false };
  }
  if (first.deposit <= 0) {
    // No deposit at all → a genuine zero; no need to re-read.
    return { chosen: first, depletedConfirmed: true };
  }

  // Suspect glitch signature: balance 0 with a positive deposit.
  let chosen = first;
  let zeroReads = 0;
  let sawError = false;
  for (const r of laterReads) {
    if ('error' in r) {
      sawError = true;
      continue;
    }
    if (r.snap.balance > 0) {
      return { chosen: r.snap, depletedConfirmed: false };
    }
    zeroReads++;
    chosen = r.snap;
  }

  // Confirmed only if every planned re-read succeeded AND agreed on a zero.
  const expectedReads = laterReads.length;
  const depletedConfirmed = !sawError && zeroReads === expectedReads && chosen.balance <= 0;
  return { chosen, depletedConfirmed };
}

/**
 * Pad a list of read outcomes with "not-attempted" error markers so its length
 * equals the number of reads we intended to make. This makes classifyBalanceReads
 * treat a SHORT list (we bailed early, or the schedule didn't finish) as
 * NOT confirmed — never as "every attempt agreed on zero".
 */
function padLaterReadsToExpected<T>(
  laterReads: Array<{ snap: T } | { error: string }>,
  expected: number
): Array<{ snap: T } | { error: string }> {
  if (laterReads.length >= expected) return laterReads;
  const padded = [...laterReads];
  while (padded.length < expected) padded.push({ error: 'not-attempted' });
  return padded;
}

/** Shape the public return object (drops internal fields like accountId). */
function publicAccount(
  snap: { balance: number; available: number; deposit: number; profitLoss: number; currency: string },
  environment: string
) {
  return {
    balance: snap.balance,
    available: snap.available,
    deposit: snap.deposit,
    profitLoss: snap.profitLoss,
    currency: snap.currency,
    environment,
  };
}

/**
 * Fetch account information (balance, available funds, currency)
 * Uses Capital.com GET /accounts endpoint.
 *
 * ⚠️ DOES NOT TRUST A SINGLE "balance: 0" READING.
 * Capital.com's /accounts intermittently returns a bogus "wiped out" snapshot —
 * `{ balance: 0, available: 0, profitLoss: -<deposit>, deposit: <deposit> }` —
 * for a FUNDED account, then corrects itself. Observed durations vary: usually
 * the next read is fine, but it has been seen wrong for 3+ consecutive reads
 * (~1.7s). Because both engines treat `balance <= 0` as a hard stop, a single bad
 * read silently blocked funded trades ("account balance is $0.00 (deposit …)").
 *
 * So when the snapshot looks depleted (balance <= 0 but deposit > 0) we RE-READ
 * with real backoff (several attempts over several seconds) and keep the first
 * non-zero reading. Only if EVERY attempt agrees on 0 do we declare the account
 * depleted (`depletedConfirmed: true`) — a genuinely empty account (deposit <= 0,
 * or a consistent 0) still reports 0 and still blocks trading.
 *
 * The returned `depletedConfirmed` lets callers tell:
 *   • depletedConfirmed: true   → the balance is REALLY 0 → hard-block trading.
 *   • depletedConfirmed: false  → could NOT be confirmed → treat as transient
 *                                 (skip this tick and retry next tick).
 */
export async function getAccountInfo(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<{
  balance: number;
  available: number;
  deposit: number;
  profitLoss: number;
  currency: string;
  environment: string;
  /**
   * True only when a zero balance was CONFIRMED (every read agreed on 0, or the
   * account shows no deposit at all). False whenever balance > 0, or when a zero
   * could not be confirmed (transient Capital.com snapshot glitch).
   */
  depletedConfirmed: boolean;
}> {
  try {
    const first = await fetchAccountSnapshot(strapi, userId, environment);

    // Fast path — a positive reading, or a genuine $0 with no deposit: no re-read.
    if (first.balance > 0 || first.deposit <= 0) {
      const { chosen, depletedConfirmed } = classifyBalanceReads(first, []);
      return { ...publicAccount(chosen, environment), depletedConfirmed };
    }

    // Suspect glitch signature (balance 0 with a positive deposit) — re-read.
    // Backoff spans ~6-7s so a longer glitch window (3+ bad reads) is still caught.
    // A little jitter keeps concurrent readers from re-colliding on the shared
    // rate limiter.
    const backoffMs = [600, 1200, 1800, 2200];
    strapi.log.warn(
      `[AITrader] /accounts returned balance 0 (deposit ${first.deposit}, ` +
      `profitLoss ${first.profitLoss}) — re-reading up to ${backoffMs.length}× with backoff to rule out the ` +
      `intermittent Capital.com snapshot glitch before blocking trades.`
    );

    const laterReads: Array<{ snap: any } | { error: string }> = [];
    for (let attempt = 0; attempt < backoffMs.length; attempt++) {
      const jitter = Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt] + jitter));
      try {
        const snap = await fetchAccountSnapshot(strapi, userId, environment);
        strapi.log.warn(
          `[AITrader] balance re-read #${attempt + 1}/${backoffMs.length}: ` +
          `balance=${snap.balance} deposit=${snap.deposit} profitLoss=${snap.profitLoss}`
        );
        laterReads.push({ snap });
        if (snap.balance > 0) {
          strapi.log.warn(
            `[AITrader] ✅ Confirmed real balance ${snap.balance} after re-read — the earlier 0 was the ` +
            `Capital.com glitch, NOT a depleted account.`
          );
          break;
        }
      } catch (retryErr: any) {
        const msg = retryErr?.message || String(retryErr);
        strapi.log.warn(`[AITrader] balance re-read #${attempt + 1} failed: ${msg}`);
        laterReads.push({ error: msg });
      }
    }

    // "Confirmed depleted" must mean EVERY scheduled read ran and agreed on 0.
    // When we stopped early (found a good read) the schedule is shorter ON PURPOSE
    // — but a good read already makes classify() return depletedConfirmed=false, so
    // padding to the full schedule there is harmless and only affects the
    // all-zero case (which must fill the whole schedule to be "confirmed").
    const { chosen, depletedConfirmed } = classifyBalanceReads(
      first,
      padLaterReadsToExpected(laterReads, backoffMs.length)
    );

    if (!depletedConfirmed && chosen.balance <= 0) {
      strapi.log.warn(
        `[AITrader] ⚠️ Could NOT confirm the zero balance for user ${userId}. ` +
        `Treating as TRANSIENT — callers should skip this tick and retry, not hard-block trading.`
      );
    }

    return { ...publicAccount(chosen, environment), depletedConfirmed };
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    strapi.log.error(`[AITrader] Failed to fetch account info: ${errorMsg}`);
    throw new Error(errorMsg);
  }
}

/**
 * Pure mapping of a Capital.com `/confirms/{dealReference}` response body into
 * the fields we need. Extracted so it can be unit-tested without I/O.
 *
 * A confirm body looks like:
 *   { dealStatus: 'ACCEPTED', status: 'OPEN', dealId: '…', level: 4174.34, size: 0.1, … }
 * A rejected one: { dealStatus: 'REJECTED', reason: '…' }
 */
export function mapDealConfirm(confirmBody: any): {
  positionId: string;
  fillLevel?: number;
  size?: number;
  rejected: boolean;
} {
  const c = confirmBody || {};
  const dealStatus = String(c.dealStatus || '').toUpperCase();
  if (dealStatus === 'REJECTED') {
    return { positionId: '', rejected: true };
  }
  return {
    positionId: c.dealId || '',
    fillLevel: typeof c.level === 'number' ? c.level : undefined,
    size: typeof c.size === 'number' ? c.size : undefined,
    rejected: false,
  };
}

/**
 * Pure: nudge SL (and, proportionally, TP) so the stop is at least
 * `minStopDistance` (× safety margin) away from the entry the broker will see.
 *
 * WHY: Capital.com rejects an order with `error.invalid.stoploss.minvalue` when the
 * stop sits closer to the market than the instrument's minimum stop distance — which
 * happens whenever the planned SL distance (from structure/ATR) is smaller than the
 * broker minimum, or when the market drifts between our calculation and the order.
 * Rather than let the whole trade fail, we widen BOTH levels so:
 *   - the SL is a valid distance from the ENTRY (still on the correct side), and
 *   - the TP keeps the SAME R:R (its distance is scaled by the same factor).
 *
 * Only ever WIDENS (never tightens) and only when a positive `minStopDistance` is
 * known. `safetyMargin` (default 1.10 = +10%) covers a little further drift.
 *
 * @returns the adjusted { stopLoss, takeProfit, adjusted } — `adjusted` is false
 *          when nothing changed (so callers can log/skip accordingly).
 */
export function adjustSltpForMinStopDistance(params: {
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss?: number;
  takeProfit?: number;
  minStopDistance: number;
  safetyMargin?: number;
}): { stopLoss?: number; takeProfit?: number; adjusted: boolean } {
  const { direction, entryPrice, minStopDistance } = params;
  const safetyMargin = params.safetyMargin ?? 1.10;

  if (!(entryPrice > 0) || !(minStopDistance > 0) || params.stopLoss === undefined) {
    return { stopLoss: params.stopLoss, takeProfit: params.takeProfit, adjusted: false };
  }

  const plannedRisk = Math.abs(entryPrice - params.stopLoss);
  if (!(plannedRisk > 0)) {
    return { stopLoss: params.stopLoss, takeProfit: params.takeProfit, adjusted: false };
  }

  const requiredRisk = minStopDistance * safetyMargin;
  if (plannedRisk >= requiredRisk) {
    return { stopLoss: params.stopLoss, takeProfit: params.takeProfit, adjusted: false };
  }

  // Scale factor ≥ 1 keeps the R:R identical while widening both legs.
  const scale = requiredRisk / plannedRisk;
  const isBuy = direction === 'BUY';
  const stopLoss = isBuy ? entryPrice - requiredRisk : entryPrice + requiredRisk;

  let takeProfit = params.takeProfit;
  if (params.takeProfit !== undefined) {
    const plannedReward = Math.abs(params.takeProfit - entryPrice);
    const requiredReward = plannedReward * scale;
    takeProfit = isBuy ? entryPrice + requiredReward : entryPrice - requiredReward;
  }

  const round = (v: number) => Math.round(v * 100000) / 100000;
  return { stopLoss: round(stopLoss), takeProfit: takeProfit !== undefined ? round(takeProfit) : undefined, adjusted: true };
}

/**
 * Parse the minimum allowed stop price out of Capital's
 * `error.invalid.stoploss.minvalue: <price>` error code (used for the one-shot
 * retry when the pre-send correction was not enough). Returns 0 when absent.
 */
export function parseMinStopPriceFromError(errorCode: string | undefined | null): number {
  const s = String(errorCode || '');
  const m = s.match(/error\.invalid\.stoploss\.minvalue:\s*([\d.]+)/i);
  return m ? Number(m[1]) || 0 : 0;
}


/**
 * Resolve a freshly-placed order's REAL position id (and actual fill level) via
 * Capital.com's async deal confirmation.
 *
 * WHY THIS EXISTS: `POST /positions` returns ONLY `{ dealReference }` — no
 * positionId. The real id only appears a moment later on
 * `GET /confirms/{dealReference}` as `dealId` (with `dealStatus: 'ACCEPTED'`).
 * Without this the engines saw an empty positionId and silently skipped Trade
 * Manager tracking, so partial-TP + break-even never ran for live trades.
 *
 * The confirm is async, so we poll briefly. Best-effort: on failure we return
 * `{ positionId: '' }` and the caller logs a warning — never throw here.
 */
async function confirmDeal(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  dealReference: string
): Promise<{ positionId: string; fillLevel?: number; size?: number }> {
  if (!dealReference) return { positionId: '' };

  const attempts = [400, 800, 1200]; // ~2.4s total — the confirm is usually ready <1s
  for (let i = 0; i < attempts.length; i++) {
    try {
      const res: any = await executeWithRetry<any>(
        strapi, userId, environment, `confirms/${dealReference}`,
        (client) => client.get(`/confirms/${dealReference}`)
      );
      const mapped = mapDealConfirm(res?.data);
      if (mapped.rejected) {
        strapi.log.warn(
          `[AITrader] Confirm for ${dealReference} = REJECTED (reason: ${res?.data?.reason || 'n/a'})`
        );
        return { positionId: '' };
      }
      if (mapped.positionId) {
        return { positionId: mapped.positionId, fillLevel: mapped.fillLevel, size: mapped.size };
      }
    } catch (err: any) {
      const code = err?.response?.data?.errorCode || err?.message;
      strapi.log.warn(`[AITrader] Confirm attempt ${i + 1} for ${dealReference} failed: ${code}`);
    }
    if (i < attempts.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, attempts[i]));
    }
  }
  return { positionId: '' };
}

/**
 * Place a market order (BUY or SELL) with optional SL and TP
 */
export async function executeTrade(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  params: {
    pair: string;
    direction: 'BUY' | 'SELL';
    size: number;
    stopLoss?: number;
    takeProfit?: number;
    /** Price the SL/TP were computed from — enables post-fill SL/TP re-anchoring. */
    expectedEntryPrice?: number;
    /**
     * Maximum money (account currency) this trade may risk, from the user's risk %.
     * Optional so manual/AI-trader callers keep working unchanged.
     *
     * Used for the POST-FILL RISK CHECK: the broker can fill far from the planned
     * price, and if the SL/TP re-anchor cannot resolve the fill, the position sits
     * with the PLANNED stop — which at the real fill risks more than planned.
     * e.g. planned risk 0.35 at entry 98.85 → fill 99.068 with SL 98.5 = 0.568/trade.
     */
    maxRiskAmount?: number;
  }
): Promise<{
  dealReference: string;
  positionId?: string;
  status: string;
  reason?: string;
  actualSize?: number;
  /** Actual fill price (when resolved). */
  fillPrice?: number;
  /** Re-anchored levels (when the fill drifted from expectedEntryPrice). */
  stopLoss?: number;
  takeProfit?: number;
  reanchored?: boolean;
  /** Post-fill measurement of the money actually at risk (see POST-FILL RISK CHECK). */
  riskCheck?: { riskAmount: number; maxRiskAmount: number; exceeded: boolean };
}> {
  // Resolve EPIC dynamically — supports ANY pair from Capital.com
  // Uses the shared runtime cache from market-data.ts, with API fallback
  const epic = await resolveEpic(strapi, userId, params.pair);
  if (!epic) {
    throw new Error(`Could not resolve EPIC for pair: ${params.pair}`);
  }

  // ---------------------------------------------------------------
  // 1. Fetch dealing rules for this instrument and validate/adjust size
  // ---------------------------------------------------------------
  const { minDealSize, increment, minStopDistance } = await getDealingRules(strapi, userId, environment, epic);
  const { adjustedSize: initialSize, wasAdjusted, belowMinimum } = adjustSizeForDealingRules(params.size, minDealSize, increment);
  // `let`: the minimum-stop-distance guard below can shrink it further (C2).
  let adjustedSize = initialSize;

  // 🔴 SAFETY: never upsize a trade to the broker minimum. Doing so would risk
  // MORE than the user's configured risk %. If the risk-based size is below the
  // instrument's minimum deal size, skip the trade instead of executing it.
  if (belowMinimum) {
    const reason =
      `Position size ${adjustedSize} is below the minimum deal size ${minDealSize} for ${epic}. ` +
      `Trade skipped to avoid exceeding the configured risk %.`;
    strapi.log.warn(`[AITrader] 🔴 ${reason}`);
    return { dealReference: '', status: 'REJECTED', reason };
  }

  if (wasAdjusted) {
    strapi.log.warn(`[AITrader] Adjusted size for ${epic}: ${params.size} → ${adjustedSize} (minDealSize=${minDealSize}, increment=${increment})`);
  }

  // ---------------------------------------------------------------
  // 1b. Pre-send guard: respect the broker's MINIMUM stop distance.
  // ---------------------------------------------------------------
  // If the planned SL sits closer to the entry than the instrument allows, Capital
  // rejects the whole order (`error.invalid.stoploss.minvalue`). Widen the SL (and,
  // proportionally, the TP to keep the same R:R) BEFORE sending, so a valid setup is
  // not lost. Uses the entry we expect the broker to see (the live price supplied by
  // the caller) as the anchor; no live call needed.
  let finalStopLoss = params.stopLoss;
  let finalTakeProfit = params.takeProfit;
  const entryAnchor = params.expectedEntryPrice;
  if (entryAnchor && entryAnchor > 0) {
    const fix = adjustSltpForMinStopDistance({
      direction: params.direction,
      entryPrice: entryAnchor,
      stopLoss: finalStopLoss,
      takeProfit: finalTakeProfit,
      minStopDistance,
    });
    if (fix.adjusted) {
      strapi.log.warn(
        `[AITrader] 🛡️ SL closer than the broker minimum stop distance (${minStopDistance}) — ` +
        `widened SL ${finalStopLoss}→${fix.stopLoss} and TP ${finalTakeProfit ?? '-'}→${fix.takeProfit ?? '-'} ` +
        `(same R:R) to avoid error.invalid.stoploss.minvalue.`
      );

      // ---------------------------------------------------------------
      // RISK INTEGRITY: a wider stop means MORE money at risk for the same size.
      // `adjustedSize` was computed from the ORIGINAL stop distance, so sending it
      // with the widened stop would risk more than the user's configured risk %.
      // Shrink the size by exactly the same factor. (Normally the engine already
      // widened the SL before sizing — this is the fail-safe for the retry path and
      // for callers that pass raw levels.)
      // ---------------------------------------------------------------
      const plannedRisk = entryAnchor !== undefined ? Math.abs(entryAnchor - finalStopLoss) : 0;
      const widenedRisk = entryAnchor !== undefined && fix.stopLoss !== undefined
        ? Math.abs(entryAnchor - fix.stopLoss)
        : 0;

      if (plannedRisk > 0 && widenedRisk > plannedRisk) {
        const sizeBefore = adjustedSize;
        const riskSafe = adjustedSize * (plannedRisk / widenedRisk);
        const shrunk = adjustSizeForDealingRules(riskSafe, minDealSize, increment);

        if (shrunk.belowMinimum) {
          // Can't keep the risk: the smallest tradable size would still over-risk.
          const reason =
            `Stop widened ${plannedRisk.toFixed(5)}→${widenedRisk.toFixed(5)} for the broker minimum. ` +
            `Risk-safe size ${riskSafe.toFixed(4)} is below minDealSize ${minDealSize} for ${epic} — ` +
            `trading it would exceed the configured risk %. Trade skipped.`;
          strapi.log.warn(`[AITrader] 🔴 ${reason}`);
          return { dealReference: '', status: 'REJECTED', reason };
        }

        adjustedSize = shrunk.adjustedSize;
        strapi.log.warn(
          `[AITrader] ⚖️ Stop widened ${plannedRisk.toFixed(5)}→${widenedRisk.toFixed(5)}; ` +
          `size cut ${sizeBefore}→${adjustedSize} (×${(plannedRisk / widenedRisk).toFixed(4)}) ` +
          `so the risk in dollars stays unchanged.`
        );
      }

      finalStopLoss = fix.stopLoss;
      finalTakeProfit = fix.takeProfit;
    }
  }

  // ---------------------------------------------------------------
  // 2. Build payload for POST /positions (Capital.com API)
  // ---------------------------------------------------------------
  const orderPayload: any = {
    epic,
    direction: params.direction,
    size: adjustedSize,
  };

  // SL/TP are set as stopLevel and profitLevel (price-level based), per Capital.com API spec
  if (finalStopLoss !== undefined) {
    orderPayload.stopLevel = finalStopLoss;
  }
  if (finalTakeProfit !== undefined) {
    orderPayload.profitLevel = finalTakeProfit;
  }

  try {
    strapi.log.info(`[AITrader] Sending order: epic=${epic}, dir=${params.direction}, size=${adjustedSize} (requested=${params.size}), SL=${finalStopLoss}, TP=${finalTakeProfit}`);
    strapi.log.info(`[AITrader] Order payload: ${JSON.stringify(orderPayload)}`);

    // POST the order. Kept in a closure so the min-stop retry below can re-send a
    // corrected payload without duplicating the executeWithRetry call.
    const postOrder = (payload: any) =>
      executeWithRetry<any>(
        strapi, userId, environment, `positions/${params.pair}`,
        (client) => {
          strapi.log.info(`[AITrader] POST ${client.defaults?.baseURL}/positions`);
          return client.post('/positions', payload);
        }
      );

    let response: any;
    try {
      response = await postOrder(orderPayload);
    } catch (firstErr: any) {
      const firstCode = firstErr?.response?.data?.errorCode || firstErr?.message;
      const minStopPrice = parseMinStopPriceFromError(firstCode);
      // One-shot retry: widen the stop to the exact price the broker demands
      // (+ a tiny buffer) and scale the TP to keep the same R:R. Only when the
      // broker told us the minimum AND the corrected level still leaves SL above
      // (BUY) / below (SELL) the entry on the correct side.
      if (minStopPrice > 0 && params.stopLoss !== undefined && entryAnchor && entryAnchor > 0) {
        const isBuy = params.direction === 'BUY';
        const buffer = Math.abs(entryAnchor) * 0.0002 || 0; // +0.02% drift guard
        const correctedSl = isBuy ? minStopPrice - buffer : minStopPrice + buffer;
        const plannedRisk = Math.abs(entryAnchor - params.stopLoss);
        if (plannedRisk > 0) {
          const scale = Math.abs(entryAnchor - correctedSl) / plannedRisk;
          let correctedTp = finalTakeProfit;
          if (finalTakeProfit !== undefined) {
            const reward = Math.abs(finalTakeProfit - entryAnchor) * scale;
            correctedTp = isBuy ? entryAnchor + reward : entryAnchor - reward;
          }
          const round = (v: number) => Math.round(v * 100000) / 100000;
          const retryPayload = { ...orderPayload, stopLevel: round(correctedSl) };
          if (correctedTp !== undefined) retryPayload.profitLevel = round(correctedTp);

          // RISK INTEGRITY: this stop is wider than the one `adjustedSize` was sized
          // from, so the same size would now risk more. Cut the size by the same factor
          // (or skip when the risk-safe size is below the broker minimum).
          const widenedRisk = Math.abs(entryAnchor - correctedSl);
          if (widenedRisk > plannedRisk) {
            const riskSafe = adjustedSize * (plannedRisk / widenedRisk);
            const shrunk = adjustSizeForDealingRules(riskSafe, minDealSize, increment);
            if (shrunk.belowMinimum) {
              const reason =
                `Broker requires a stop at ${round(correctedSl)} (wider than planned). ` +
                `Risk-safe size ${riskSafe.toFixed(4)} is below minDealSize ${minDealSize} for ${epic} — ` +
                `trading it would exceed the configured risk %. Trade skipped.`;
              strapi.log.warn(`[AITrader] 🔴 ${reason}`);
              return { dealReference: '', status: 'REJECTED', reason };
            }
            strapi.log.warn(
              `[AITrader] ⚖️ Retry widens the stop ${plannedRisk.toFixed(5)}→${widenedRisk.toFixed(5)}; ` +
              `size cut ${adjustedSize}→${shrunk.adjustedSize} so the risk in dollars stays unchanged.`
            );
            adjustedSize = shrunk.adjustedSize;
            retryPayload.size = adjustedSize;
          }

          strapi.log.warn(
            `[AITrader] 🛡️ ${firstCode} — retrying with SL ${orderPayload.stopLevel}→${retryPayload.stopLevel} ` +
            `and TP ${orderPayload.profitLevel ?? '-'}→${retryPayload.profitLevel ?? '-'} (same R:R).`
          );
          response = await postOrder(retryPayload);
          // Reflect the levels we actually sent for the re-anchor step below.
          finalStopLoss = retryPayload.stopLevel;
          finalTakeProfit = retryPayload.profitLevel;
        } else {
          throw firstErr;
        }
      } else {
        throw firstErr;
      }
    }

    // axios client.post() returns AxiosResponse — need to access .data
    const payload = response.data;
    const dealReference = payload.dealReference || '';

    strapi.log.info(`[AITrader] Trade executed: ${params.direction} ${adjustedSize} ${params.pair} (env: ${environment}) - dealRef: ${dealReference}`);

    // POST /positions returns ONLY dealReference — resolve the REAL positionId
    // (and the actual fill level) from the async deal confirmation. Without this
    // the engines got an empty positionId and skipped Trade Manager tracking.
    const confirmed = await confirmDeal(strapi, userId, environment, dealReference);
    const positionId = confirmed.positionId || payload.positionId || payload.dealId || '';
    if (positionId) {
      strapi.log.info(`[AITrader] Confirmed position ${positionId} for dealRef ${dealReference} (fill=${confirmed.fillLevel ?? 'n/a'})`);
    } else {
      strapi.log.warn(
        `[AITrader] ⚠️ Could not resolve a positionId for dealRef ${dealReference} — the trade is open but ` +
        `Trade Manager (partial TP + BE) will NOT track it.`
      );
    }

    // Prefer the CONFIRMED fill level as the re-anchor baseline when the caller
    // did not supply an expected entry (it is the broker's true fill).
    const expectedEntry = params.expectedEntryPrice ?? confirmed.fillLevel;

    // Re-anchor SL/TP to the ACTUAL fill so the realized risk and R:R match the plan
    // (the broker can fill away from the price the levels were derived from).
    let anchor: Awaited<ReturnType<typeof reanchorSltpToFill>> = null;
    if (expectedEntry) {
      anchor = await reanchorSltpToFill(strapi, userId, environment, {
        epic,
        direction: params.direction,
        expectedEntryPrice: expectedEntry,
        stopLoss: finalStopLoss,
        takeProfit: finalTakeProfit,
      });
    }

    // ---------------------------------------------------------------
    // POST-FILL RISK CHECK (D)
    // ---------------------------------------------------------------
    // Everything above sizes the position from the PLANNED entry. The broker can fill
    // far from it (a market order on a fast instrument), and when the SL/TP re-anchor
    // cannot resolve the fill — or the fill lands between the tolerance thresholds —
    // the position keeps the PLANNED stop while sitting at a different price:
    //
    //   planned: size 1.71 × stop distance 0.35063 = $0.60 risk
    //   filled:  size 1.71 × (99.068 − 98.5) = $0.97 risk  → 1.6% instead of 1%
    //
    // This check measures the risk that ACTUALLY exists right now and reports it to the
    // caller, which decides whether to keep, trim or close the position.
    const effectiveSize = adjustedSize;
    const effectiveStop = anchor?.stopLoss ?? finalStopLoss;
    const effectiveFill = anchor?.fillPrice ?? confirmed.fillLevel ?? params.expectedEntryPrice;
    let riskCheck: { riskAmount: number; maxRiskAmount: number; exceeded: boolean } | undefined;

    if (
      params.maxRiskAmount !== undefined &&
      params.maxRiskAmount > 0 &&
      effectiveFill !== undefined &&
      effectiveFill > 0 &&
      effectiveStop !== undefined
    ) {
      const stopDistance = Math.abs(effectiveFill - effectiveStop);
      const riskAmount = effectiveSize * stopDistance;
      const exceeded = riskAmount > params.maxRiskAmount * 1.001; // 0.1% tolerance for rounding

      riskCheck = { riskAmount, maxRiskAmount: params.maxRiskAmount, exceeded };

      if (exceeded) {
        strapi.log.warn(
          `[AITrader] ⚠️ POST-FILL RISK EXCEEDED: ${(riskAmount).toFixed(2)} at risk ` +
          `(size ${effectiveSize} × stop distance ${stopDistance.toFixed(5)}, fill ${effectiveFill}, ` +
          `SL ${effectiveStop}) — allowed ${params.maxRiskAmount.toFixed(2)}. ` +
          `Planned entry was ${params.expectedEntryPrice ?? 'n/a'}.`
        );
      } else {
        strapi.log.info(
          `[AITrader] ⚖️ Post-fill risk check OK: ${riskAmount.toFixed(2)} at risk ` +
          `(allowed ${params.maxRiskAmount.toFixed(2)}) at fill ${effectiveFill}.`
        );
      }
    }

    // Return actualSize so the caller (controller) can log the real executed size
    return {
      dealReference,
      positionId,
      status: 'ACCEPTED',
      actualSize: adjustedSize,
      ...(riskCheck ? { riskCheck } : {}),
      ...(anchor
        ? {
            fillPrice: anchor.fillPrice,
            stopLoss: anchor.stopLoss,
            takeProfit: anchor.takeProfit,
            reanchored: anchor.reanchored,
          }
        : {}),
    };
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    strapi.log.error(`[AITrader] Trade execution failed: ${errorMsg}`);
    if (error.response) {
      strapi.log.error(`[AITrader] Status: ${error.response.status}, data: ${JSON.stringify(error.response.data)}`);
    } else if (error.request) {
      strapi.log.error(`[AITrader] No response received from Capital.com`);
    }
    return { dealReference: '', status: 'REJECTED', reason: errorMsg };
  }
}

/**
 * Get currently open positions
 */
export async function getOpenPositions(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<any[]> {
  try {
    const response = await executeWithRetry<any>(
      strapi, userId, environment, 'positions',
      (client) => client.get('/positions')
    );

    // axios client.get() returns AxiosResponse — need to access .data for the actual payload
    const payload = response.data;
    const positions = payload.positions || [];

    return positions.map((p: any) => ({
      positionId: p.position?.dealId || p.position?.positionId,
      epic: p.position?.epic || p.market?.epic,  // Capital.com instrument epic (e.g. "XAUUSD", "EURUSD", "GOLD")
      pair: p.market?.instrumentName || p.position?.epic,
      direction: p.position?.direction,
      size: p.position?.size,
      entryLevel: p.position?.level,
      stopLoss: p.position?.stopLevel,      // Capital.com uses stopLevel not stopLoss
      takeProfit: p.position?.profitLevel,  // Capital.com uses profitLevel not takeProfit
      pnl: p.position?.upl || p.position?.pnl,
      pnlPercent: p.position?.pnlPcnt,
      currency: p.position?.currency,
      createdDate: p.position?.createdDate || p.position?.createdDateUTC,
    }));
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    strapi.log.error(`[AITrader] Failed to fetch positions: ${errorMsg}`);
    throw new Error(errorMsg);
  }
}

/**
 * Close an open position by its position ID
 *
 * Returns dealReference from the close, plus additional fields
 * (exitPrice, profitLoss, instrumentName, direction, closeDate)
 * parsed from the Capital.com API response so the caller can
 * update the journal entry with accurate data.
 */
export async function closePosition(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  positionId: string,
  size?: number
): Promise<{
  dealReference: string;
  status: string;
  reason?: string;
  exitPrice?: number;
  profitLoss?: number;
  instrumentName?: string;
  direction?: string;
  closeDate?: string;
  source?: string;
}> {
  try {
    const payload: any = {};
    if (size) payload.size = size;

    const response = await executeWithRetry<any>(
      strapi, userId, environment, `close/${positionId}`,
      (client) => client.delete(`/positions/${positionId}`, { data: Object.keys(payload).length > 0 ? payload : undefined })
    );

    // axios client.delete() returns AxiosResponse — need to access .data
    const closePayload = response.data;

    // Capital.com close response includes:
    //   dealReference - the deal ID for the close event (NOT same as open dealReference)
    //   level - the exit price
    //   size - the P&L amount
    //   instrumentName / epic
    //   direction
    //   date - when the close occurred
    //   source - how the position was closed: 'USER', 'SL', 'TP', 'CLOSE_OUT', 'SYSTEM'
    return {
      dealReference: closePayload.dealReference || '',
      status: 'CLOSED',
      exitPrice: closePayload.level !== undefined ? closePayload.level : undefined,
      profitLoss: closePayload.size !== undefined ? parseFloat(closePayload.size) : undefined,
      instrumentName: closePayload.instrumentName || closePayload.epic || undefined,
      direction: closePayload.direction || undefined,
      closeDate: closePayload.date || undefined,
      source: closePayload.source || undefined,
    };
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    return { dealReference: '', status: 'REJECTED', reason: errorMsg };
  }
}

/**
 * Modify stop loss and take profit on an existing position
 */
export async function modifyPosition(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  positionId: string,
  params: {
    stopLoss?: number;
    takeProfit?: number;
  }
): Promise<{
  status: string;
  reason?: string;
}> {
  const payload: any = {};
  if (params.stopLoss !== undefined) {
    payload.stopLevel = params.stopLoss;
  }
  if (params.takeProfit !== undefined) {
    payload.profitLevel = params.takeProfit;
  }

  if (Object.keys(payload).length === 0) {
    return { status: 'NO_CHANGE' };
  }

  try {
    await executeWithRetry<any>(
      strapi, userId, environment, `modify/${positionId}`,
      (client) => client.put(`/positions/${positionId}`, payload)
    );
    return { status: 'MODIFIED' };
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    return { status: 'REJECTED', reason: errorMsg };
  }
}

/**
 * Re-anchor SL/TP to the ACTUAL fill price right after an entry executes.
 *
 * Why: the SL/TP are derived from the price the engine saw when it placed the
 * order, but the broker can fill at a different price. When that happens the
 * realized risk and R:R drift — the stop can end up as far as (or further than)
 * the target (e.g. planned 1:2 becomes 1:1 or worse).
 *
 * This keeps the PLANNED risk distance (so the % risked — and the position size —
 * stay exactly as configured) but anchors both the stop and the target to the real
 * fill, so the realized R:R matches the strategy's target.
 *
 * Fully best-effort: never throws, returns null when there is nothing to do.
 */
export async function reanchorSltpToFill(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  params: {
    epic: string;
    direction: 'BUY' | 'SELL';
    /** Price the SL/TP were computed from (the engine's entry). */
    expectedEntryPrice?: number;
    stopLoss?: number;
    takeProfit?: number;
    /** Ignore sub-threshold drift (fraction of the planned risk distance). Default 0.02. */
    toleranceFraction?: number;
  }
): Promise<{
  fillPrice: number;
  stopLoss?: number;
  takeProfit?: number;
  reanchored: boolean;
  reason?: string;
} | null> {
  try {
    const { epic, direction, expectedEntryPrice, stopLoss, takeProfit } = params;
    if (!expectedEntryPrice || !stopLoss) return null;

    const plannedRisk = Math.abs(expectedEntryPrice - stopLoss);
    if (!(plannedRisk > 0)) return null;

    // R:R implied by the planned levels (never below 1:1).
    const plannedRR = takeProfit
      ? Math.max(Math.abs(takeProfit - expectedEntryPrice) / plannedRisk, 1.0)
      : 2.0;

    // Resolve the just-opened position (retry — the broker may lag a moment).
    const epicUpper = String(epic).toUpperCase();
    let fillPrice: number | null = null;
    let positionId: string | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const positions = await getOpenPositions(strapi, userId, environment);
      const match = (positions || [])
        .filter((p: any) =>
          String(p.epic || '').toUpperCase() === epicUpper &&
          String(p.direction || '').toUpperCase() === direction &&
          typeof p.entryLevel === 'number' && p.entryLevel > 0
        )
        .sort((a: any, b: any) =>
          new Date(b.createdDate || 0).getTime() - new Date(a.createdDate || 0).getTime()
        )[0];
      if (match) {
        fillPrice = match.entryLevel;
        positionId = match.positionId;
        break;
      }
      await new Promise((r) => setTimeout(r, 700));
    }

    if (fillPrice == null || !positionId) {
      strapi.log.warn(`[AITrader] SL/TP re-anchor: could not resolve the fill for ${epic} ${direction}`);
      return null;
    }

    const drift = Math.abs(fillPrice - expectedEntryPrice);
    if (drift < plannedRisk * (params.toleranceFraction ?? 0.02)) {
      return { fillPrice, reanchored: false };
    }

    const round = (v: number) => Math.round(v * 100000) / 100000;
    const newStopLoss = direction === 'BUY' ? fillPrice - plannedRisk : fillPrice + plannedRisk;
    const newTakeProfit = direction === 'BUY'
      ? fillPrice + plannedRisk * plannedRR
      : fillPrice - plannedRisk * plannedRR;

    const res = await modifyPosition(strapi, userId, environment, positionId, {
      stopLoss: round(newStopLoss),
      takeProfit: round(newTakeProfit),
    });

    if (res.status === 'MODIFIED') {
      strapi.log.info(
        `[AITrader] 🎯 SL/TP re-anchored to fill ${round(fillPrice)} (planned ${round(expectedEntryPrice)}, drift ${round(drift)}): ` +
        `SL ${stopLoss}→${round(newStopLoss)}, TP ${takeProfit ?? '-'}→${round(newTakeProfit)} | RR 1:${plannedRR.toFixed(2)}`
      );
      return { fillPrice, stopLoss: round(newStopLoss), takeProfit: round(newTakeProfit), reanchored: true };
    }

    strapi.log.warn(`[AITrader] SL/TP re-anchor not applied (${res.status}${res.reason ? `: ${res.reason}` : ''})`);
    return { fillPrice, reanchored: false, reason: res.reason };
  } catch (err: any) {
    strapi.log.warn(`[AITrader] SL/TP re-anchor skipped: ${err?.message}`);
    return null;
  }
}

export { isOwner, resolveUserId };



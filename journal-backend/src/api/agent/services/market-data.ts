/**
 * Market Data Service
 * Fetches real-time and historical market data from Capital.com API
 * Used by the AI Trading Mentor agent to provide live analysis
 */

import axios from 'axios';
import 'dotenv/config';

const CAPITAL_API_BASE_URL = process.env.CAPITAL_API_BASE_URL + 'api/v1';
const CAPITAL_API_DEMO_URL = process.env.CAPITAL_DEMO_URL + 'api/v1';
const AUTH_CACHE_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours cache (Capital sessions can expire early)

interface CapitalAuth {
  securityToken: string;
  cstToken: string;
}

interface MarketPrice {
  bid: number;
  ask: number;
  mid: number;
  change: number;
  changePercent: number;
  timestamp: string;
}

interface MarketSnapshot {
  epic: string;
  instrumentName: string;
  price: MarketPrice;
  status: 'open' | 'closed';
  updateTime: string;
}

interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timestamp: string;
}

interface MarketContext {
  epic: string;
  instrumentName: string;
  price: MarketPrice;
  candles: Candle[];
  ema20?: number;
  ema50?: number;
  vwap?: number;
  rsi14?: number;
  trend: 'bullish' | 'bearish' | 'neutral';
  supportLevels: number[];
  resistanceLevels: number[];
}

// ===== Instrument EPIC Mapping =====
// EPIC codes discovered via GET /markets?searchTerm=
// Capital.com uses short EPIC codes (not CS.D.* format for demo accounts)
const INSTRUMENT_EPICS: Record<string, string> = {
  'EUR/USD': 'EURUSD',
  'GBP/USD': 'GBPUSD',
  'XAU/USD': 'GOLD',
  'USD/JPY': 'USDJPY',
};

// Cache authenticated sessions per user
const authCache: Map<string, { auth: CapitalAuth; expiresAt: number }> = new Map();

/**
 * Decrypt credentials helper that handles both encrypted and plain text
 */
function safeDecrypt(decryptFn: (text: string) => string, value: string): string {
  try {
    const decrypted = decryptFn(value);
    return decrypted || value;
  } catch {
    // If decryption fails, return as-is (might be plain text)
    return value;
  }
}

/**
 * Internal: perform the actual authentication with Capital.com (no caching)
 */
async function authenticateWithCapital(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<{ auth: CapitalAuth; baseUrl: string }> {
  const { decrypt } = await import('../../../utils/encryption.js');

  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId }
  });

  if (!dbUser || !dbUser.api_key || !dbUser.api_identifier || !dbUser.api_password) {
    throw new Error('User has no Capital.com API credentials configured');
  }

  const credentials = {
    apiKey: safeDecrypt(decrypt, dbUser.api_key),
    identifier: safeDecrypt(decrypt, dbUser.api_identifier),
    password: safeDecrypt(decrypt, dbUser.api_password),
  };

  const baseUrl = environment === 'demo' ? CAPITAL_API_DEMO_URL : CAPITAL_API_BASE_URL;

  const response = await axios.post(`${baseUrl}/session`, {
    identifier: credentials.identifier,
    password: credentials.password,
  }, {
    headers: {
      'X-CAP-API-KEY': credentials.apiKey,
      'Content-Type': 'application/json',
    },
  });

  const auth: CapitalAuth = {
    securityToken: response.headers['x-security-token'],
    cstToken: response.headers['cst'],
  };

  return { auth, baseUrl };
}

/**
 * Re-authenticate and update the cache (used when a 401 is detected)
 */
async function refreshAuth(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<{ auth: CapitalAuth; baseUrl: string }> {
  const cacheKey = `${userId}:${environment}`;
  authCache.delete(cacheKey); // clear stale entry

  const result = await authenticateWithCapital(strapi, userId, environment);

  authCache.set(cacheKey, {
    auth: result.auth,
    expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
  });

  return result;
}

/**
 * Get authenticated Capital.com API client for a user
 */
async function getAuthenticatedClient(strapi: any, userId: number, environment: 'demo' | 'real' = 'demo') {
  const cacheKey = `${userId}:${environment}`;
  const cached = authCache.get(cacheKey);
  
  if (cached && cached.expiresAt > Date.now()) {
    return createClient(cached.auth, environment);
  }

  try {
    const result = await authenticateWithCapital(strapi, userId, environment);

    authCache.set(cacheKey, {
      auth: result.auth,
      expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
    });

    return createClient(result.auth, environment);
  } catch (error: any) {
    strapi.log.error(`Capital.com auth failed for user ${userId}:`, error.response?.data || error.message);
    throw new Error('Failed to authenticate with Capital.com');
  }
}

/**
 * Execute an API call with automatic retry on 401 (stale session).
 * On 401, it refreshes authentication and retries exactly once.
 */
async function executeWithRetry<T>(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  label: string,
  fn: (client: any) => Promise<T>,
  retried: boolean = false
): Promise<T> {
  const client = await getAuthenticatedClient(strapi, userId, environment);

  try {
    return await fn(client);
  } catch (error: any) {
    // If 401 and we haven't retried yet, refresh auth and retry once
    if (error?.response?.status === 401 && !retried) {
      strapi.log.warn(`[Capital] 401 on ${label} — refreshing auth and retrying...`);
      const result = await refreshAuth(strapi, userId, environment);
      const freshClient = createClient(result.auth, environment);
      return await fn(freshClient);
    }
    throw error;
  }
}

function createClient(auth: CapitalAuth, environment: 'demo' | 'real') {
  return axios.create({
    baseURL: environment === 'demo' ? CAPITAL_API_DEMO_URL : CAPITAL_API_BASE_URL,
    headers: {
      'X-SECURITY-TOKEN': auth.securityToken,
      'CST': auth.cstToken,
      'Content-Type': 'application/json',
    },
  });
}

/**
 * Fetch real-time price snapshot for a given instrument
 */
async function fetchPrice(client: any, epic: string): Promise<MarketPrice> {
  try {
    const response = await client.get(`/markets/${epic}`);
    const snapshot = response.data.snapshot;
    
    const bid = snapshot?.bid || 0;
    const ask = snapshot?.offer || 0; // Capital.com uses "offer" not "ask"
    const change = snapshot?.netChange || 0;
    const changePercent = snapshot?.percentageChange || 0;

    return {
      bid,
      ask,
      mid: (bid + ask) / 2,
      change,
      changePercent,
      timestamp: snapshot?.updateTime || new Date().toISOString(),
    };
  } catch (error: any) {
    throw new Error(`Failed to fetch price for ${epic}: ${error.message}`);
  }
}

/**
 * Fetch historical candles for technical analysis
 */
async function fetchCandles(
  client: any,
  epic: string,
  timeframe: string, // 'MINUTE_5' | 'HOUR' | 'DAY'
  maxCount: number = 200
): Promise<Candle[]> {
  try {
    const response = await client.get(`/prices/${epic}`, {
      params: {
        resolution: timeframe,
        max: maxCount,
        pageSize: maxCount,
      },
    });

    const prices = response.data.prices || [];
    return prices.map((p: any) => ({
      open: typeof p.openPrice === 'object' ? (p.openPrice?.bid || 0) : (p.openPrice || 0),
      high: typeof p.highPrice === 'object' ? (p.highPrice?.bid || 0) : (p.highPrice || 0),
      low: typeof p.lowPrice === 'object' ? (p.lowPrice?.bid || 0) : (p.lowPrice || 0),
      close: typeof p.closePrice === 'object' ? (p.closePrice?.bid || 0) : (p.closePrice || 0),
      volume: p.lastTradedVolume || 0,
      timestamp: p.snapshotTime || p.lastUpdated,
    }));
  } catch (error: any) {
    throw new Error(`Failed to fetch candles for ${epic}: ${error.message}`);
  }
}

/**
 * Calculate EMA (Exponential Moving Average)
 */
function calculateEMA(data: number[], period: number): number | undefined {
  if (data.length < period) return undefined;
  
  const k = 2 / (period + 1);
  let ema = data.slice(0, period).reduce((a, b) => a + b, 0) / period;
  
  for (let i = period; i < data.length; i++) {
    ema = data[i] * k + ema * (1 - k);
  }
  
  return ema;
}

/**
 * Calculate VWAP (Volume Weighted Average Price)
 */
function calculateVWAP(candles: Candle[]): number | undefined {
  const candleCount = candles.length;
  if (candleCount < 1) return undefined;
  
  // Use last 20 candles for VWAP or fewer if not available
  const lookback = Math.min(20, candleCount);
  const recent = candles.slice(-lookback);
  
  let sumPV = 0;
  let sumV = 0;
  
  for (const c of recent) {
    const typicalPrice = (c.high + c.low + c.close) / 3;
    sumPV += typicalPrice * c.volume;
    sumV += c.volume;
  }
  
  return sumV > 0 ? sumPV / sumV : undefined;
}

/**
 * Calculate RSI (Relative Strength Index) - 14 period
 */
function calculateRSI(data: number[], period: number = 14): number | undefined {
  if (data.length < period + 1) return undefined;
  
  let gains = 0;
  let losses = 0;
  
  for (let i = data.length - period; i < data.length; i++) {
    const diff = data[i] - data[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  
  const avgGain = gains / period;
  const avgLoss = losses / period;
  
  if (avgLoss === 0) return 100;
  
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

/**
 * Detect simple support and resistance levels
 */
function detectLevels(candles: Candle[]): { support: number[]; resistance: number[] } {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  
  if (closes.length < 20) return { support: [], resistance: [] };
  
  const lookback = Math.min(50, closes.length);
  const recentCloses = closes.slice(-lookback);
  const recentHighs = highs.slice(-lookback);
  const recentLows = lows.slice(-lookback);
  
  const avgPrice = recentCloses.reduce((a, b) => a + b, 0) / recentCloses.length;
  const stdDev = Math.sqrt(
    recentCloses.reduce((sq, n) => sq + Math.pow(n - avgPrice, 2), 0) / recentCloses.length
  );
  
  // Simple level detection: cluster around round numbers
  const currentPrice = recentCloses[recentCloses.length - 1];
  
  const support: number[] = [];
  const resistance: number[] = [];
  
  // Check local minima and maxima
  for (let i = 2; i < recentCloses.length - 2; i++) {
    // Local low
    if (recentLows[i] < recentLows[i - 1] && recentLows[i] < recentLows[i + 1] &&
        recentLows[i] < recentLows[i - 2] && recentLows[i] < recentLows[i + 2]) {
      if (recentLows[i] < currentPrice) {
        support.push(recentLows[i]);
      }
    }
    // Local high
    if (recentHighs[i] > recentHighs[i - 1] && recentHighs[i] > recentHighs[i + 1] &&
        recentHighs[i] > recentHighs[i - 2] && recentHighs[i] > recentHighs[i + 2]) {
      if (recentHighs[i] > currentPrice) {
        resistance.push(recentHighs[i]);
      }
    }
  }
  
  // Filter and sort
  const uniqueSorted = (arr: number[], tolerance: number = stdDev * 0.5): number[] => {
    if (arr.length === 0) return [];
    const sorted = arr.sort((a, b) => a - b);
    const result: number[] = [sorted[0]];
    
    for (let i = 1; i < sorted.length; i++) {
      if (Math.abs(sorted[i] - result[result.length - 1]) > tolerance) {
        result.push(sorted[i]);
      }
    }
    
    return result;
  };
  
  return {
    support: uniqueSorted(support).slice(0, 3),
    resistance: uniqueSorted(resistance).slice(0, 3),
  };
}

/**
 * Determine overall trend from moving averages and price action
 */
function determineTrend(closes: number[], ema20?: number, ema50?: number): 'bullish' | 'bearish' | 'neutral' {
  if (closes.length < 2) return 'neutral';
  
  const currentPrice = closes[closes.length - 1];
  const previousPrice = closes[closes.length - 2];
  
  let bullishSignals = 0;
  let bearishSignals = 0;
  
  // Price above EMA20 = bullish
  if (ema20 !== undefined) {
    if (currentPrice > ema20) bullishSignals++;
    else bearishSignals++;
  }
  
  // EMA20 above EMA50 = bullish
  if (ema20 !== undefined && ema50 !== undefined) {
    if (ema20 > ema50) bullishSignals++;
    else bearishSignals++;
  }
  
  // Recent price action
  if (currentPrice > previousPrice) bullishSignals++;
  else bearishSignals++;
  
  // Short-term momentum (last 5 candles)
  const shortTermCloses = closes.slice(-5);
  if (shortTermCloses.length >= 2) {
    const momentum = shortTermCloses[shortTermCloses.length - 1] - shortTermCloses[0];
    if (momentum > 0) bullishSignals++;
    else if (momentum < 0) bearishSignals++;
  }
  
  if (bullishSignals > bearishSignals) return 'bullish';
  if (bearishSignals > bullishSignals) return 'bearish';
  return 'neutral';
}

// ================================================
// PUBLIC API
// ================================================

/**
 * Get complete market context for a trading pair
 * This is the main function used by the AI agent
 */
export async function getMarketContext(
  strapi: any,
  userId: number,
  pair: string,
  timeframe: '5m' | '15m' | '1H' | '4H' | '1D' = '4H'
): Promise<MarketContext> {
  const epic = INSTRUMENT_EPICS[pair];
  if (!epic) {
    throw new Error(`Unsupported pair: ${pair}. Supported: ${Object.keys(INSTRUMENT_EPICS).join(', ')}`);
  }

  // Map our timeframe to Capital.com resolution
  const resolutionMap: Record<string, string> = {
    '5m': 'MINUTE_5',
    '15m': 'MINUTE_15',
    '1H': 'HOUR',
    '4H': 'HOUR',
    '1D': 'DAY',
  };

  const resolution = resolutionMap[timeframe] || 'HOUR';
  // Fetch fewer candles for intraday (recent data), more for higher timeframes
  let candleCount = 168;
  if (timeframe === '5m') candleCount = 96;    // ~8 hours of 5m data
  else if (timeframe === '15m') candleCount = 96; // ~24 hours of 15m data
  else if (timeframe === '1D') candleCount = 200;
  else candleCount = 168; // 7 days of hourly data

  // Fetch price and candles with 401 retry
  const [price, candles] = await Promise.all([
    executeWithRetry(strapi, userId, 'demo', `price/${epic}`, (client) => fetchPrice(client, epic)),
    executeWithRetry(strapi, userId, 'demo', `candles/${epic}`, (client) => fetchCandles(client, epic, resolution, candleCount)),
  ]);

  if (candles.length === 0) {
    throw new Error(`No candle data available for ${pair}`);
  }

  const closes = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume);

  // Calculate technical indicators
  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const vwap = calculateVWAP(candles);
  const rsi14 = calculateRSI(closes, 14);
  const { support, resistance } = detectLevels(candles);
  const trend = determineTrend(closes, ema20, ema50);

  return {
    epic,
    instrumentName: pair,
    price,
    candles: candles.slice(-20), // Last 20 candles for context (not all 168)
    ema20,
    ema50,
    vwap,
    rsi14,
    trend,
    supportLevels: support,
    resistanceLevels: resistance,
  };
}

/**
 * Get simplified market snapshots for the market overview strip
 */
export async function getMarketSnapshots(
  strapi: any,
  userId: number
): Promise<MarketSnapshot[]> {
  const pairs = Object.keys(INSTRUMENT_EPICS);
  const snapshots: MarketSnapshot[] = [];

  // try-catch at the top level so individual failures don't block all pairs
  for (const pair of pairs) {
    try {
      const epic = INSTRUMENT_EPICS[pair];

      const response = await executeWithRetry<any>(
        strapi, userId, 'demo', `markets/${epic}`,
        (client) => client.get(`/markets/${epic}`)
      );

      const snapshot = response.data.snapshot;
      const instrument = response.data.instrument;

      const bid = snapshot?.bid || 0;
      const ask = snapshot?.offer || 0;

      const price: MarketPrice = {
        bid,
        ask,
        mid: (bid + ask) / 2,
        change: snapshot?.netChange || 0,
        changePercent: snapshot?.percentageChange || 0,
        timestamp: snapshot?.updateTime || new Date().toISOString(),
      };

      const status = snapshot?.marketStatus === 'TRADEABLE' ? 'open' : 'closed';

      snapshots.push({
        epic,
        instrumentName: instrument?.name || pair,
        price,
        status,
        updateTime: price.timestamp,
      });
    } catch (err: any) {
      strapi.log.warn(`Failed to fetch snapshot for ${pair}: ${err.message}`);
    }
  }

  return snapshots;
}

/**
 * Clear auth cache (useful when user updates credentials)
 */
export function clearAuthCache(userId: number) {
  for (const key of authCache.keys()) {
    if (key.startsWith(`${userId}:`)) {
      authCache.delete(key);
    }
  }
}

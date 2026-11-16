/**
 * Market Data Service
 * Fetches real-time and historical market data from Capital.com API
 * Used by the AI Trading Mentor agent to provide live analysis
 */

// Use shared Capital.com auth module
import {
  executeWithRetry,
  getAuthenticatedClient,
  clearAuthCache as clearCapitalAuth,
} from './capital-auth';

import 'dotenv/config';

// ===== Crypto seeding TTL cache =====
// The full Capital.com markets list (size: 500) is heavy (~hundreds of KB) and is
// fetched solely to seed the crypto 24/7 identifier cache inside market-hours.js.
// That list barely changes, but getMarketSnapshots() used to re-download it on
// EVERY market-overview call (which the frontend polls as often as every 30s).
// Caching the seed result (in-process, TTL) eliminates that redundant download
// without affecting functionality or cache freshness for hours.
const CRYPTO_SEED_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
let lastCryptoSeedTime = 0;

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
  locked: boolean;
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

export interface MarketContext {
  epic: string;
  instrumentName: string;
  price: MarketPrice;
  candles: Candle[];
  ema20?: number;
  ema50?: number;
  vwap?: number;
  rsi14?: number;
  trend: 'bullish' | 'bearish' | 'neutral';
  /** Trend on the next higher timeframe (e.g., 1H if main is 15m) */
  higherTimeframeTrend?: {
    timeframe: string;
    trend: 'bullish' | 'bearish' | 'neutral';
    ema20?: number;
    ema50?: number;
    currentPrice?: number;
    /** Structural zones/S-R on the HIGHER timeframe (multi-day context the primary 96-candle fetch misses). */
    supplyZones?: { min: number; max: number; strength: 'strong' | 'moderate' }[];
    demandZones?: { min: number; max: number; strength: 'strong' | 'moderate' }[];
    supportLevels?: number[];
    resistanceLevels?: number[];
  };
  supportLevels: number[];
  resistanceLevels: number[];
  /** Supply zones (areas where big bearish volume occurred = resistance) */
  supplyZones: { min: number; max: number; strength: 'strong' | 'moderate' }[];
  /** Demand zones (areas where big bullish volume occurred = support) */
  demandZones: { min: number; max: number; strength: 'strong' | 'moderate' }[];
  /** Individual high-volume candles (institutional candles) */
  highVolumeCandles: { price: number; volume: number; direction: 'BULLISH' | 'BEARISH' }[];
}

// ===== Instrument EPIC Cache =====
// This is a runtime cache — NOT a hardcoded whitelist or filter.
// EPICs are discovered at runtime via resolveEpic() which searches Capital.com.
// When found, they are cached here to avoid redundant API lookups.
// The initial entries below are just commonly used pairs to skip the first lookup.
const INSTRUMENT_EPICS: Record<string, string> = {
  'EUR/USD': 'EURUSD',
  'GBP/USD': 'GBPUSD',
  'XAU/USD': 'GOLD',
  'USD/JPY': 'USDJPY',
};

/**
 * Get the EPIC for a given pair name.
 * Checks the static map first, then falls back to a Capital.com API lookup.
 */
// Mapa full names (npr. "BITCOIN/USD", "ETHEREUM/USD") u standardne ticker formate.
// Ovo pokriva slučaj kada korisnik u Settings ručno ukuca "Bitcoin/USD" umesto "BTC/USD".
const FULLNAME_TO_TICKER: Record<string, string> = {
  'BITCOIN/USD': 'BTC/USD',
  'BITCOIN/EUR': 'BTC/EUR',
  'BITCOIN/GBP': 'BTC/GBP',
  'ETHEREUM/USD': 'ETH/USD',
  'ETHEREUM/EUR': 'ETH/EUR',
  'ETHEREUM/GBP': 'ETH/GBP',
  'LITECOIN/USD': 'LTC/USD',
  'RIPPLE/USD': 'XRP/USD',
  'CARDANO/USD': 'ADA/USD',
  'SOLANA/USD': 'SOL/USD',
  'POLKADOT/USD': 'DOT/USD',
  'CHAINLINK/USD': 'LINK/USD',
  'DOGECOIN/USD': 'DOGE/USD',
  'AVALANCHE/USD': 'AVAX/USD',
  'POLYGON/USD': 'MATIC/USD',
  'STELLAR/USD': 'XLM/USD',
  'TRON/USD': 'TRX/USD',
  'MONERO/USD': 'XMR/USD',
  'EOS/USD': 'EOS/USD',
  'DASH/USD': 'DASH/USD',
  'TEZOS/USD': 'XTZ/USD',
  'NEO/USD': 'NEO/USD',
  'IOTA/USD': 'IOTA/USD',
  'VECHAIN/USD': 'VET/USD',
  'ALGORAND/USD': 'ALGO/USD',
  'UNISWAP/USD': 'UNI/USD',
  'PEPE/USD': 'PEPE/USD',
  'APT/USD': 'APT/USD',
  'SUI/USD': 'SUI/USD',
  'ARB/USD': 'ARB/USD',
  'OP/USD': 'OP/USD',
  'NEAR/USD': 'NEAR/USD',
  'ATOM/USD': 'ATOM/USD',
  'FIL/USD': 'FIL/USD',
  'AAVE/USD': 'AAVE/USD',
  'CRV/USD': 'CRV/USD',
  'SHIB/USD': 'SHIB/USD',
};

export async function resolveEpic(
  strapi: any,
  userId: number,
  pairName: string,
  environment: 'demo' | 'real' = 'demo'
): Promise<string> {
  // 1. Check static map
  if (INSTRUMENT_EPICS[pairName]) {
    return INSTRUMENT_EPICS[pairName];
  }

  // 1b. Check full name map (npr. "BITCOIN/USD" -> "BTC/USD")
  const upperPair = pairName.trim().toUpperCase();
  if (FULLNAME_TO_TICKER[upperPair]) {
    const tickerPair = FULLNAME_TO_TICKER[upperPair];
    
    // Guard against identity mapping (key === value) to prevent infinite recursion
    if (tickerPair.toUpperCase() === upperPair) {
      strapi.log.warn(`[MarketData] Full name map has identity entry: "${upperPair}" -> "${tickerPair}", skipping`);
    } else {
      strapi.log.info(`[MarketData] Resolved full name "${pairName}" to ticker "${tickerPair}"`);
      
      // Check if the ticker is already in the static map
      if (INSTRUMENT_EPICS[tickerPair]) {
        INSTRUMENT_EPICS[pairName] = INSTRUMENT_EPICS[tickerPair];
        return INSTRUMENT_EPICS[tickerPair];
      }
      
      // Recurse with the ticker version
      return resolveEpic(strapi, userId, tickerPair, environment);
    }
  }

  // 2. Try to look up via Capital.com markets API
  try {
    const { getAuthenticatedClient } = await import('./capital-auth.js');
    const client = await getAuthenticatedClient(strapi, userId, environment);

    // ---- 2a. Try direct epic format first (Capital.com's API accepts both) ----
    // Some Capital.com endpoints accept the raw epic without spaces
    const epicGuess = pairName.replace('/', '');
    try {
      const directCheck = await client.get(`/markets/${epicGuess}`);
      if (directCheck?.data?.snapshot) {
        // It worked! This is a valid epic
        INSTRUMENT_EPICS[pairName] = epicGuess;
        strapi.log.info(`[MarketData] Resolved EPIC for ${pairName} via direct check: ${epicGuess}`);
        return epicGuess;
      }
    } catch {
      // Direct epic didn't work, fall through to search
    }

    // ---- 2b. Search for the instrument ----
    // Capital.com stores instrument names like "Bitcoin / US Dollar" (with spaces around slash)
    // while our ticker format is "BTC/USD" (no spaces). To find a match, we need to:
    //   - Search by the base currency only (e.g., "Bitcoin" or "BTC")
    //   - Compare both the raw name and a normalized version (with/without spaces)
    const baseCurrency = pairName.split('/')[0] || pairName;
    const quoteCurrency = pairName.split('/')[1] || '';
    
    const response = await client.get('/markets', {
      params: { searchTerm: baseCurrency, size: 10 },
    });

    const markets = response.data.markets || response.data.instruments || [];
    
    // Helper: normalize Capital.com's display names for comparison
    // "Bitcoin / US Dollar" -> "BITCOIN/USD", "BTC/USD" -> "BTC/USD"
    const normalizeName = (name: string): string => {
      return name.toUpperCase()
        .replace(/\s*\/\s*/g, '/')   // "Bitcoin / USD" -> "BITCOIN/USD"
        .replace(/\s+/g, '');         // remove any remaining spaces
    };
    
    // Helper: normalize epic for comparison (remove CS.D. prefix etc.)
    const normalizeEpic = (epic: string): string => {
      return epic.toUpperCase().replace(/^CS\.D\./, '').replace(/\.(?:TODAY|SPOT|WEEKLY|MONTHLY)\..+$/, '');
    };

    // Try multiple matching strategies, in order of specificity
    const upperPair = pairName.trim().toUpperCase();
    const normalizedNoSlash = upperPair.replace('/', '');
    
    const match = markets.find((m: any) => {
      const rawName = (m.instrumentName || m.name || '').toLowerCase();
      const normName = normalizeName(m.instrumentName || m.name || '');
      const normEpic = normalizeEpic(m.epic || '');
      
      // Strategy A: Normalized name matches (handles "Bitcoin / US Dollar" vs "BTC/USD")
      // This checks if "BITCOIN/USD" === "BITCOIN/USD" OR if "BTC/USD" === "BTC/USD"
      if (normName === upperPair) return true;
      
      // Strategy B: Epic equals our ticker without slash (e.g., "BTCUSD" === "BTCUSD")
      if (normEpic === normalizedNoSlash) return true;
      
      // Strategy C: Name contains our base currency in a meaningful way
      // e.g., searching "BTC" finds "Bitcoin / US Dollar" because it contains "bitcoin"
      if (baseCurrency && quoteCurrency) {
        const nameContainsBase = normName.includes(baseCurrency) || rawName.includes(baseCurrency.toLowerCase());
        const nameContainsQuote = normName.includes(quoteCurrency) || rawName.includes(quoteCurrency.toLowerCase());
        if (nameContainsBase && nameContainsQuote) return true;
      }

      // Strategy C2: nema "/" (commodities, indeksi — "BRENT OIL SPOT", "US 500").
      // Ranije je ovaj slučaj PROPADAO: uslov je zahtevao i quote valutu, pa su
      // takvi instrumenti uvek padali na naive guess ("BRENTOILSPOT") → 404 i
      // prazan chart.
      //
      // Pravilo: svaka ZNAČAJNA reč našeg naziva mora postojati u Capital imenu.
      // SPOT/CASH/FUTURES/INDEX se ignorišu — Capital ih nedosledno dodaje.
      if (baseCurrency && !quoteCurrency) {
        const IGNORED = new Set(['SPOT', 'CASH', 'FUTURES', 'INDEX']);
        const words = baseCurrency
          .split(/\s+/)
          .map((w) => w.replace(/[^A-Z0-9]/gi, '').toUpperCase())
          .filter((w) => w.length > 1 && !IGNORED.has(w));
        if (words.length > 0) {
          const haystack = normName.replace(/[^A-Z0-9]/g, '');
          const epicHay = normEpic.replace(/[^A-Z0-9]/g, '');
          if (words.every((w) => haystack.includes(w) || epicHay.includes(w))) return true;
        }
      }
      
      // Strategy D: Raw name (with spaces) matches our normalized input
      // This handles edge cases where Capital uses different naming
      if (rawName === upperPair.toLowerCase()) return true;
      if (rawName === normalizedNoSlash.toLowerCase()) return true;
      
      return false;
    });

    if (match?.epic) {
      // Cache it for next time
      const resolvedEpic = normalizeEpic(match.epic);
      INSTRUMENT_EPICS[pairName] = resolvedEpic;
      strapi.log.info(`[MarketData] Resolved EPIC for ${pairName}: ${resolvedEpic} (Capital name: "${match.instrumentName || match.name}")`);
      return resolvedEpic;
    }

    // ---- 2c. If no match found with base currency, try searching by full pair name ----
    // Some Capital.com instruments use non-standard naming
    if (pairName.includes('/')) {
      try {
        const searchByFull = await client.get('/markets', {
          params: { searchTerm: pairName, size: 5 },
        });
        const fullResults = searchByFull.data.markets || searchByFull.data.instruments || [];
        
        const fullMatch = fullResults.find((m: any) => {
          const normName = normalizeName(m.instrumentName || m.name || '');
          const normEpic = normalizeEpic(m.epic || '');
          return normName === upperPair || normEpic === normalizedNoSlash;
        });
        
        if (fullMatch?.epic) {
          const resolvedEpic = normalizeEpic(fullMatch.epic);
          INSTRUMENT_EPICS[pairName] = resolvedEpic;
          strapi.log.info(`[MarketData] Resolved EPIC for ${pairName} (full search): ${resolvedEpic}`);
          return resolvedEpic;
        }
      } catch {
        // Ignore — fall through to guess
      }
    }

    // ---- 2d. Fallback: try a direct EPIC format (remove slash) ----
    strapi.log.warn(`[MarketData] Could not resolve EPIC for ${pairName} via Capital API, guessing: ${epicGuess}`);
    return epicGuess;
  } catch (err: any) {
    strapi.log.warn(`[MarketData] EPIC lookup failed for ${pairName}: ${err.message}`);
    // Fallback: try removing slash
    return pairName.replace('/', '');
  }
}

/**
 * Reverse lookup: given an EPIC (e.g. "EURUSD"), return the pair name (e.g. "EUR/USD").
 * Searches the runtime INSTRUMENT_EPICS cache — returns undefined if not found.
 * This cache grows dynamically as resolveEpic() discovers new pairs at runtime.
 */
export function resolveEpicByPairName(epic: string): string | undefined {
  for (const [pairName, cachedEpic] of Object.entries(INSTRUMENT_EPICS)) {
    if (cachedEpic.toUpperCase() === epic.toUpperCase()) {
      return pairName;
    }
  }
  return undefined;
}

/**
 * Get the ticker pair name for a given full name.
 * E.g., "BITCOIN/USD" -> "BTC/USD", "ETHEREUM/EUR" -> "ETH/EUR"
 */
export function resolveFullNameToTicker(pairName: string): string | undefined {
  const upper = pairName.trim().toUpperCase();
  return FULLNAME_TO_TICKER[upper];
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
    return prices.map((p: any) => {
      /**
       * Parse a Capital.com price value which can be:
       * 1. An object { bid, ask } — use midpoint (bid+ask)/2
       * 2. A plain number — use directly
       * 3. null/undefined — return 0
       */
      const parsePrice = (val: any): number => {
        if (val === null || val === undefined) return 0;
        if (typeof val === 'object') {
          const bid = typeof val.bid === 'number' ? val.bid : 0;
          const ask = typeof val.ask === 'number' ? val.ask : 0;
          if (bid > 0 && ask > 0) return (bid + ask) / 2;
          if (bid > 0) return bid;
          if (ask > 0) return ask;
          return 0;
        }
        return typeof val === 'number' ? val : parseFloat(val) || 0;
      };

      return {
        open: parsePrice(p.openPrice),
        high: parsePrice(p.highPrice),
        low: parsePrice(p.lowPrice),
        close: parsePrice(p.closePrice),
        volume: p.lastTradedVolume || 0,
        timestamp: p.snapshotTime || p.lastUpdated,
      };
    });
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
 * Detect massive/candle supply and demand zones from volume clusters.
 *
 * Supply Zone = area where a big red candle (bearish) with huge volume occurred.
 *   Price rejected here and dumped = future resistance.
 * Demand Zone = area where a big green candle (bullish) with huge volume occurred.
 *   Price was bought aggressively here = future support.
 *
 * We look at the last 200 candles (from Capital.com), find candles with volume
 * significantly above the average (>= 2x), and cluster them by price proximity.
 * Each cluster becomes a supply or demand zone.
 */
function detectSupplyDemandZones(
  candles: Candle[]
): {
  supplyZones: { min: number; max: number; strength: 'strong' | 'moderate' }[];
  demandZones: { min: number; max: number; strength: 'strong' | 'moderate' }[];
  highVolumeCandles: { price: number; volume: number; direction: 'BULLISH' | 'BEARISH' }[];
} {
  const supplyZones: { min: number; max: number; strength: 'strong' | 'moderate' }[] = [];
  const demandZones: { min: number; max: number; strength: 'strong' | 'moderate' }[] = [];
  const highVolumeCandles: { price: number; volume: number; direction: 'BULLISH' | 'BEARISH' }[] = [];

  if (candles.length < 10) return { supplyZones, demandZones, highVolumeCandles };

  // Compute average volume (median is more robust vs outlier candles)
  const volumes = candles.map(c => c.volume).filter(v => v > 0);
  if (volumes.length < 5) return { supplyZones, demandZones, highVolumeCandles };

  const sortedVolumes = [...volumes].sort((a, b) => a - b);
  const mid = Math.floor(sortedVolumes.length / 2);
  const medianVolume = sortedVolumes.length % 2 === 0
    ? (sortedVolumes[mid - 1] + sortedVolumes[mid]) / 2
    : sortedVolumes[mid];

  // Threshold: 2x median volume = institutional interest
  const volumeThreshold = medianVolume * 2;

  // Find high-volume candles
  const bigCandles = candles.filter(c => c.volume >= volumeThreshold);

  for (const c of bigCandles) {
    if (c.volume <= 0) continue;

    const isBearish = c.close < c.open;
    const bodyRange = Math.abs(c.close - c.open);
    const candleRange = c.high - c.low;
    const bodyMid = (c.close + c.open) / 2;

    // Determine strength based on how extreme the volume is
    const volumeRatio = c.volume / medianVolume;
    const strength: 'strong' | 'moderate' = volumeRatio >= 3 ? 'strong' : 'moderate';

    highVolumeCandles.push({
      price: bodyMid,
      volume: c.volume,
      direction: isBearish ? 'BEARISH' : 'BULLISH',
    });

    // Bearish high-volume candle = Supply zone (big sellers stepped in)
    // Zona je gornji deo sveće (od wick high do body high) — prodavci su tu aktivni
    if (isBearish) {
      const zoneMin = c.open; // body top (open je viši od close za bearish)
      const zoneMax = c.high; // wick high
      supplyZones.push({ min: Math.min(zoneMin, zoneMax), max: Math.max(zoneMin, zoneMax), strength });
    }
    // Bullish high-volume candle = Demand zone (big buyers stepped in)
    // Zona je donji deo sveće (od wick low do body low) — kupci su tu aktivni
    else {
      const zoneMin = c.low;  // wick low
      const zoneMax = c.close; // body bottom (close je viši od open za bullish)
      demandZones.push({ min: Math.min(zoneMin, zoneMax), max: Math.max(zoneMin, zoneMax), strength });
    }
  }

  // Cluster nearby zones and enforce max zone width.
  // Real S/D zones are tight price clusters where institutional orders sit,
  // NOT wide ranges from candle wick to wick.
  //
  // Max zone width: 0.15% of price for forex/index, 0.3% for gold/crypto.
  // E.g., at 4000 price → max zone width = 6 points (tight cluster).
  const avgPrice = candles.reduce((s, c) => s + c.close, 0) / candles.length;
  const isLowPrice = avgPrice < 100; // crypto like BTC/ETH
  const maxZoneWidth = isLowPrice ? avgPrice * 0.003 : avgPrice * 0.0015; // 0.3% for crypto, 0.15% for forex/index
  const tolerance = isLowPrice ? avgPrice * 0.003 : avgPrice * 0.0015; // same as max width

  const clusterZones = (
    zones: { min: number; max: number; strength: 'strong' | 'moderate' }[]
  ): { min: number; max: number; strength: 'strong' | 'moderate' }[] => {
    if (zones.length === 0) return [];
    const sorted = zones.sort((a, b) => a.min - b.min);
    const clustered: typeof zones = [];
    let current = { ...sorted[0] };
    let hasStrong = current.strength === 'strong';

    const finalizeZone = () => {
      // Enforce max zone width — if the cluster is too wide, use the strongest
      // candle's body as the zone center, not the min-max spread.
      const width = current.max - current.min;
      if (width > maxZoneWidth) {
        // Find the strongest candle in this cluster by strength first, then volume
        const clusterCandles = bigCandles.filter(c => {
          const cMin = c.close < c.open ? c.open : c.low;
          const cMax = c.close < c.open ? c.high : c.close;
          return cMin >= current.min && cMax <= current.max;
        });
        if (clusterCandles.length > 0) {
          // Use the strongest candle's body as the zone center
          const strongest = clusterCandles.sort((a, b) => b.volume - a.volume)[0];
          const bodyRange = Math.abs(strongest.close - strongest.open);
          const bodyMid = (strongest.close + strongest.open) / 2;
          // Zone is the body range ± small extension for wick
          const halfExtension = bodyRange * 0.5;
          current.min = bodyMid - halfExtension;
          current.max = bodyMid + halfExtension;
        } else {
          // Fallback: shrink to max width centered on current midpoint
          const mid = (current.min + current.max) / 2;
          current.min = mid - maxZoneWidth / 2;
          current.max = mid + maxZoneWidth / 2;
        }
      }
      clustered.push({ min: current.min, max: current.max, strength: hasStrong ? 'strong' : 'moderate' });
    };

    for (let i = 1; i < sorted.length; i++) {
      // Proširi opseg samo ako se zone preklapaju (ne samo blizu) i unutar tolerance
      if (sorted[i].min <= current.max + tolerance) {
        if (sorted[i].strength === 'strong') hasStrong = true;
        current.max = Math.max(current.max, sorted[i].max);
        current.min = Math.min(current.min, sorted[i].min);
      } else {
        finalizeZone();
        current = { ...sorted[i] };
        hasStrong = current.strength === 'strong';
      }
    }
    finalizeZone();
    return clustered.slice(0, 5); // Max 5 zones per side
  };

  return {
    supplyZones: clusterZones(supplyZones),
    demandZones: clusterZones(demandZones),
    highVolumeCandles: highVolumeCandles.slice(0, 10), // Max 10 individual candles
  };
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
  // Needs enough history for a STRUCTURAL trend read (EMA20/50 + a ~20-candle
  // momentum). Below that we refuse to guess and return 'neutral' — a single
  // candle is noise, not a trend.
  if (closes.length < 20) return 'neutral';

  const currentPrice = closes[closes.length - 1];

  let bullishSignals = 0;
  let bearishSignals = 0;

  // 1. Price above EMA20 = short-term structure.
  if (ema20 !== undefined) {
    if (currentPrice > ema20) bullishSignals++;
    else bearishSignals++;
  }

  // 2. Price above EMA50 = medium-term structure.
  if (ema50 !== undefined) {
    if (currentPrice > ema50) bullishSignals++;
    else bearishSignals++;
  }

  // 3. EMA20 above EMA50 = trend structure (golden/death cross).
  if (ema20 !== undefined && ema50 !== undefined) {
    if (ema20 > ema50) bullishSignals++;
    else bearishSignals++;
  }

  // 4. Momentum over ~20 candles — STRUCTURAL, not single-candle noise.
  //    (The old code compared the last close vs the previous close AND used a
  //    5-candle momentum, which made the trend flip on one candle. ~20 candles
  //    reflects the actual short-term swing.)
  const momentumWindow = Math.min(20, closes.length - 1);
  const past = closes[closes.length - 1 - momentumWindow];
  const momentum = currentPrice - past;
  if (momentum > 0) bullishSignals++;
  else if (momentum < 0) bearishSignals++;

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
 * Optionally fetches higher timeframe data for multi-timeframe trend analysis.
 */
export async function getMarketContext(
  strapi: any,
  userId: number,
  pair: string,
  timeframe: '5m' | '15m' | '1H' | '4H' | '1D' = '4H',
  environment: 'demo' | 'real' = 'demo',
  higherTimeframe?: '15m' | '1H' | '4H' | '1D',
  styleLookback?: number,
  contextCandleCount?: number
): Promise<MarketContext> {
  const epic = INSTRUMENT_EPICS[pair] || await resolveEpic(strapi, userId, pair);
  if (!epic) {
    throw new Error(`Could not resolve EPIC for pair: ${pair}`);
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
  // NOTE: Sequentially, not parallel — Capital.com invalidates session tokens
  // when too many concurrent REST API calls are made (>3 req/s), causing 401 errors.
  // Running them sequentially ensures we stay within the rate limit and protects
  // the WebSocket stream from being disconnected.
  const price = await executeWithRetry(strapi, userId, environment, `price/${epic}`, (client) => fetchPrice(client, epic));
  const candles = await executeWithRetry(strapi, userId, environment, `candles/${epic}`, (client) => fetchCandles(client, epic, resolution, candleCount));

  if (candles.length === 0) {
    throw new Error(`No candle data available for ${pair}`);
  }

  const closes = candles.map(c => c.close);

  // Calculate technical indicators
  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const vwap = calculateVWAP(candles);
  const rsi14 = calculateRSI(closes, 14);
  // Zone se grade isključivo iz stil-okvira (najnovijih sveća) — ne iz svih
  // dohvaćenih (96/168). Inače bi S/D zona iz "duboke" istorije (npr. pre 3h na
  // 5m chartu) formirala preveliku zonu i razvukla SL/TP ($0.97 SL na 5m).
  // Kada je styleLookback prosleđen, koristimo samo taj broj najnovijih sveća
  // za S/D zone i support/resistance. Težnju (EMA/VWAP/RSI/trend) i dalje
  // računamo iz svih sveća — one ne stvaraju "široke zone".
  const zoneCandles = (styleLookback && styleLookback > 0)
    ? candles.slice(-Math.min(styleLookback, candles.length))
    : candles;

  const { support, resistance } = detectLevels(zoneCandles);
  const trend = determineTrend(closes, ema20, ema50);
  const { supplyZones, demandZones, highVolumeCandles } = detectSupplyDemandZones(zoneCandles);

  // Fetch higher timeframe trend analysis if requested
  let higherTimeframeTrend: MarketContext['higherTimeframeTrend'] = undefined;
  if (higherTimeframe) {
    try {
      const higherResolution = resolutionMap[higherTimeframe] || 'HOUR';
      const higherCandleCount = higherTimeframe === '1D' ? 200 : 168;
      const higherCandles = await executeWithRetry(
        strapi, userId, environment, `candles/${epic}/higher`,
        (client) => fetchCandles(client, epic, higherResolution, higherCandleCount)
      );

      if (higherCandles.length > 0) {
        const higherCloses = higherCandles.map(c => c.close);
        const higherEma20 = calculateEMA(higherCloses, 20);
        const higherEma50 = calculateEMA(higherCloses, 50);
        const higherTrend = determineTrend(higherCloses, higherEma20, higherEma50);
        const higherCurrentPrice = higherCloses[higherCloses.length - 1];

        // Structural zones on the higher timeframe — this is the multi-day context
        // the primary 96-candle (15m) / 60-candle (zone) window can never see. A
        // supply/demand zone formed "a few days ago" lives here, not on the primary.
        const { support: higherSupport, resistance: higherResistance } = detectLevels(higherCandles);
        const { supplyZones: higherSupply, demandZones: higherDemand } = detectSupplyDemandZones(higherCandles);

        higherTimeframeTrend = {
          timeframe: higherTimeframe,
          trend: higherTrend,
          ema20: higherEma20,
          ema50: higherEma50,
          currentPrice: higherCurrentPrice,
          supplyZones: higherSupply,
          demandZones: higherDemand,
          supportLevels: higherSupport,
          resistanceLevels: higherResistance,
        };

        strapi.log.info(`[MarketData] Higher timeframe trend for ${pair}: ${higherTimeframe}=${higherTrend.toUpperCase()}`);
      }
    } catch (err: any) {
      strapi.log.warn(`[MarketData] Could not fetch higher timeframe (${higherTimeframe}) data: ${err.message}`);
      // Non-critical — continue without higher timeframe data
    }
  }

  return {
    epic,
    instrumentName: pair,
    price,
    // Broj sveća koje vratimo definiše "kontekst" koji i node i LLM koriste.
    // Kada je styleLookback prosleđen (iz trading style-a), vraćamo isti broj
    // najnovijih sveća kao što ga koriste S/D zone — da LLM vidi isti kontekst
    // na kojem su izgrađene zone. Inače (bez stila) ostajemo na 20 sveća.
    // `styleLookback` limits the ZONE / S-R window (fresh zones).
    // `contextCandleCount` limits the candles RETURNED as context, independently —
    // the LLM gets more history than the zone window. Falls back to styleLookback
    // (then 20) when not provided.
    candles: contextCandleCount
      ? candles.slice(-Math.min(contextCandleCount, candles.length))
      : styleLookback
        ? candles.slice(-Math.min(styleLookback, candles.length))
        : candles.slice(-20),
    ema20,
    ema50,
    vwap,
    rsi14,
    trend,
    higherTimeframeTrend,
    supportLevels: support,
    resistanceLevels: resistance,
    supplyZones,
    demandZones,
    highVolumeCandles,
  };
}

/**
 * Get simplified market snapshots for the market overview strip.
 * If optionalPairs is provided, fetches snapshots for those pairs;
 * otherwise falls back to the default INSTRUMENT_EPICS.
 */
export async function getMarketSnapshots(
  strapi: any,
  userId: number,
  optionalPairs?: string[],
  environment: 'demo' | 'real' = 'demo'
): Promise<MarketSnapshot[]> {
  const pairs = optionalPairs && optionalPairs.length > 0 ? optionalPairs : Object.keys(INSTRUMENT_EPICS);
  const snapshots: MarketSnapshot[] = [];

  // Try to seed the crypto cache from the full Capital.com markets list
  // This ensures crypto detection works even before individual pair lookups.
  // IMPORTANT (bandwidth optimisation): the full markets list is heavy and nearly
  // static, so we only re-download it once per CRYPTO_SEED_TTL_MS window instead of
  // on every (commonly ~30s) market-overview poll.
  const now = Date.now();
  if (now - lastCryptoSeedTime >= CRYPTO_SEED_TTL_MS) {
    try {
      lastCryptoSeedTime = now; // mark attempt even on failure to avoid retry storms
      const client = await getAuthenticatedClient(strapi, userId, environment);
      const marketsResponse = await client.get('/markets', { params: { size: 500 } });
      const allMarkets = marketsResponse.data.markets || marketsResponse.data.instruments || [];
      const cryptoNames = allMarkets
        .filter((m: any) => {
          const type = (m.instrumentType || m.marketType || '').toLowerCase();
          return type === 'cryptocurrencies' || type === 'crypto' || type === 'cryptocurrency';
        })
        .map((m: any) => m.instrumentName || m.name || m.epic || '')
        .filter(Boolean);

      if (cryptoNames.length > 0) {
        const { seedCryptoCache } = await import('./market-hours.js');
        seedCryptoCache(cryptoNames);
        strapi.log.info(`[MarketData] Seeded crypto cache with ${cryptoNames.length} instruments`);
      }
    } catch (err: any) {
      strapi.log.warn(`[MarketData] Could not seed crypto cache: ${err.message}`);
      // Non-critical — fallback pattern matching will be used
    }
  }

  // try-catch at the top level so individual failures don't block all pairs
  for (const pair of pairs) {
    let epic: string;
    try {
      epic = INSTRUMENT_EPICS[pair] || await resolveEpic(strapi, userId, pair);

      const response = await executeWithRetry<any>(
        strapi, userId, environment, `markets/${epic}`,
        (client) => client.get(`/markets/${epic}`)
      );

            const snapshot = response.data.snapshot;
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

      // Use market-hours service for status (more accurate than Capital's marketStatus)
      // Capital.com demo accounts may show TRADEABLE even on weekends
      // Check per-pair so crypto is correctly identified as always open (24/7)
      let pairStatus: 'open' | 'closed' = 'open';
      try {
        const { getMarketStatus } = await import('./market-hours.js');
        const mhStatus = getMarketStatus(pair);
        pairStatus = mhStatus.open ? 'open' : 'closed';
      } catch {
        // market-hours module not available, assume open
        pairStatus = 'open';
      }

      snapshots.push({
        epic,
        instrumentName: pair, // Use our standard pair identifier, not Capital.com's name
        price,
        status: pairStatus,
        locked: snapshot?.status && snapshot.status !== 'TRADEABLE' ? true : false,
        updateTime: price.timestamp,
      });
    } catch (err: any) {
      strapi.log.warn(`Failed to fetch snapshot for ${pair}: ${err.message}`);
      // Still add the pair with closed status and a zero price
      snapshots.push({
        epic: epic || pair.replace('/', ''),
        instrumentName: pair,
        price: {
          bid: 0,
          ask: 0,
          mid: 0,
          change: 0,
          changePercent: 0,
          timestamp: new Date().toISOString(),
        },
        status: 'closed',
        locked: false,
        updateTime: new Date().toISOString(),
      });
    }
  }

  return snapshots;
}

/**
 * Clear auth cache (useful when user updates credentials)
 */
export function clearAuthCache(userId: number) {
  clearCapitalAuth(userId);
}

/**
 * Fetch historical candle data for a specific date range
 * Used when markets are closed to provide last week's data
 */
export async function getHistoricalCandlesForPeriod(
  strapi: any,
  userId: number,
  pair: string,
  fromDate: string,
  toDate: string,
  environment: 'demo' | 'real' = 'demo'
): Promise<{ candles: Candle[]; price: MarketPrice | null }> {
  const epic = INSTRUMENT_EPICS[pair] || await resolveEpic(strapi, userId, pair);
  if (!epic) {
    throw new Error(`Could not resolve EPIC for pair: ${pair}`);
  }

  let candles: Candle[] = [];
  let price: MarketPrice | null = null;

  try {
    // Fetch 7 days of hourly data for detailed weekly context
    candles = await executeWithRetry(
      strapi, userId, environment, `history/${epic}`,
      (client) => fetchCandles(client, epic, 'HOUR', 168) // 7 days of hourly data
    );

    // Try to get the last known price (from the most recent candle)
    if (candles.length > 0) {
      const lastCandle = candles[candles.length - 1];
      price = {
        bid: lastCandle.close,
        ask: lastCandle.close,
        mid: lastCandle.close,
        change: candles.length > 1 ? lastCandle.close - candles[candles.length - 2].close : 0,
        changePercent: candles.length > 1 && candles[candles.length - 2].close > 0
          ? ((lastCandle.close - candles[candles.length - 2].close) / candles[candles.length - 2].close) * 100
          : 0,
        timestamp: lastCandle.timestamp,
      };
    }
  } catch (err: any) {
    strapi.log.warn(`Failed to fetch historical candles for ${pair}: ${err.message}`);
  }

  return { candles, price };
}

/**
 * Best-effort reconstruction of the candles around a MANUAL trade's entry.
 *
 * Manual trades have no engine context, but we can rebuild the market picture at
 * sync time: fetch the newest N candles at the requested resolution and slice the
 * window that ENDS at (or just after) `entryTime`. If the entry is older than the
 * fetched window we return the most recent window and mark it `estimated`.
 *
 * @param timeframe human label ('15m' | '1H' | '4H' | '1D'); unknown → '15m'
 * @returns bars oldest→newest, plus the resolution used
 */
export async function getEntryCandlesForTrade(
  strapi: any,
  userId: number,
  pair: string,
  timeframe: string,
  entryTime: Date | null,
  environment: 'demo' | 'real' = 'demo',
  maxBars = 60
): Promise<{ candles: Candle[]; timeframe: string; resolution: string } | null> {
  try {
    const epic = INSTRUMENT_EPICS[pair] || await resolveEpic(strapi, userId, pair);
    if (!epic) return null;

    const resolutionMap: Record<string, string> = {
      '5m': 'MINUTE_5',
      '15m': 'MINUTE_15',
      '1H': 'HOUR',
      '4H': 'HOUR',
      '1D': 'DAY',
    };
    const tf = ['5m', '15m', '1H', '4H', '1D'].includes(timeframe) ? timeframe : '15m';
    const resolution = resolutionMap[tf];

    // Fetch the newest bars for this resolution.
    const all = await executeWithRetry<Candle[]>(
      strapi, userId, environment, `entry-candles/${epic}`,
      (client) => fetchCandles(client, epic, resolution, Math.max(maxBars, 96))
    );
    if (!all || all.length === 0) return null;

    // Slice the window ending at the entry time when it falls INSIDE the fetch.
    // If the entry predates everything we can fetch (Capital's intraday history is
    // shallow), fall back to the most recent full window rather than collapsing to a
    // single bar — a 1-bar "window" tells the AI nothing.
    let window = all.slice(-maxBars);
    if (entryTime && Number.isFinite(entryTime.getTime())) {
      const entryMs = entryTime.getTime();
      const firstMs = all[0]?.timestamp ? new Date(all[0].timestamp).getTime() : NaN;
      const withinFetchedRange = Number.isFinite(firstMs) && entryMs >= firstMs;
      if (withinFetchedRange) {
        let idx = all.findIndex((c) => {
          const t = c.timestamp ? new Date(c.timestamp).getTime() : NaN;
          return Number.isFinite(t) && t >= entryMs;
        });
        if (idx === -1) idx = all.length - 1;
        const start = Math.max(0, idx - maxBars + 1);
        // Only take the entry-centered slice when it is actually a meaningful window.
        if (idx + 1 - start >= Math.min(10, maxBars)) {
          window = all.slice(start, idx + 1);
        }
      }
    }

    return { candles: window, timeframe: tf, resolution };
  } catch (err: any) {
    strapi.log.warn(`[MarketData] Could not reconstruct entry candles for ${pair}: ${err.message}`);
    return null;
  }
}

/**
 * Format historical candle data into a concise text summary for the AI prompt
 * Used when markets are closed to provide context for the LLM
 */
export function formatHistoricalSummary(
  pair: string,
  candles: Candle[],
  price: MarketPrice | null
): string {
  if (!candles || candles.length === 0) {
    return `No historical data available for ${pair}.`;
  }

  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);

  const weeklyHigh = Math.max(...highs);
  const weeklyLow = Math.min(...lows);
  const lastClose = price?.mid || closes[closes.length - 1];
  const weekOpen = candles[0].open;
  const weekChange = lastClose - weekOpen;
  const weekChangePercent = weekOpen > 0 ? (weekChange / weekOpen) * 100 : 0;

  let summary = `--- HISTORICAL DATA: ${pair} (Last 7 Trading Days) ---\n`;
  summary += `Week Open: ${weekOpen.toFixed(4)}\n`;
  summary += `Week Close: ${lastClose.toFixed(4)}\n`;
  summary += `Weekly High: ${weeklyHigh.toFixed(4)}\n`;
  summary += `Weekly Low: ${weeklyLow.toFixed(4)}\n`;
  summary += `Weekly Change: ${weekChange >= 0 ? '+' : ''}${weekChange.toFixed(4)} (${weekChangePercent >= 0 ? '+' : ''}${weekChangePercent.toFixed(2)}%)\n\n`;

  // Daily breakdown (last 7 days)
  summary += `Daily Price Action:\n`;
  const dailyGroups: { [key: string]: Candle[] } = {};
  for (const c of candles) {
    const day = c.timestamp ? c.timestamp.substring(0, 10) : 'unknown';
    if (!dailyGroups[day]) dailyGroups[day] = [];
    dailyGroups[day].push(c);
  }

  const dayKeys = Object.keys(dailyGroups).sort().slice(-7);
  for (const day of dayKeys) {
    const dayCandles = dailyGroups[day];
    const dayHigh = Math.max(...dayCandles.map(c => c.high));
    const dayLow = Math.min(...dayCandles.map(c => c.low));
    const dayClose = dayCandles[dayCandles.length - 1].close;
    const dayOpenVal = dayCandles[0].open;
    const dayChange = dayClose - dayOpenVal;
    summary += `  ${day}: O=${dayOpenVal.toFixed(4)} H=${dayHigh.toFixed(4)} L=${dayLow.toFixed(4)} C=${dayClose.toFixed(4)} (${dayChange >= 0 ? '+' : ''}${dayChange.toFixed(4)})\n`;
  }

  // Key levels
  summary += `\nKey Levels (from last week's data):\n`;
  summary += `  Resistance: ${weeklyHigh.toFixed(4)}\n`;
  summary += `  Support: ${weeklyLow.toFixed(4)}\n`;
  summary += `  Pivot (Close): ${lastClose.toFixed(4)}\n`;

  // Last 5 hourly candles for recent context
  const recentCandles = candles.slice(-5);
  if (recentCandles.length > 0) {
    summary += `\nLast 5 candles (most recent first):\n`;
    for (let i = recentCandles.length - 1; i >= 0; i--) {
      const c = recentCandles[i];
      const time = c.timestamp ? new Date(c.timestamp).toUTCString() : 'N/A';
      summary += `  [${time}] O: ${c.open.toFixed(4)} H: ${c.high.toFixed(4)} L: ${c.low.toFixed(4)} C: ${c.close.toFixed(4)}\n`;
    }
  }

  return summary;
}

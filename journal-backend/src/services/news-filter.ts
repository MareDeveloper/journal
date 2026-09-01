/**
 * News Filter
 *
 * High-impact news guard around trade entries. Uses Finnhub's economic-calendar
 * endpoint (free tier) to detect high-impact events close to a candidate entry.
 *
 * DESIGN:
 *   - Provider-agnostic wrapper: `getEventsAround(pair, from, to)` is the contract.
 *   - Finnhub is the default provider; a different provider can be swapped in by
 *     implementing the same function signature.
 *   - Polled ON-DEMAND only (right before a live entry / at backtest news-window
 *     check), so it never drains an ongoing budget. Finnhub free tier = 60 req/min.
 *   - Pair-to-event mapping is coarse (event timezone TZ); signals are country/
 *     event-type level.
 */

import 'dotenv/config';

export interface NewsEvent {
  time: number;          // ms epoch (start)
  timeUTC: string;       // ISO string
  country: string;
  event: string;
  importance: 'high' | 'medium' | 'low';
}

export interface NewsVerdict {
  hasHighImpact: boolean;
  blockingEvents: NewsEvent[];
  windowMs: number;         // block window before/after an event (default 30 min)
}

const FINNHUB_BASE = (process.env.FINNHUB_BASE_URL || 'https://finnhub.io') + '/api/v1';
const FINNHUB_KEY = process.env.FINNHUB_API_KEY || process.env.FINTECHGLOBAL_API_KEY || '';

// High-impact economic event keywords (Finnhub event names vary).
const HIGH_IMPACT_KEYWORDS: string[] = [
  'FOMC',
  'interest rate',
  'fed funds',
  'nonfarm payroll',
  'NFP',
  'CPI',
  'core CPI',
  'GDP',
  'unemployment rate',
  'central bank',
  'ECB',
  'BOE',
  'rate decision',
  'PCE',
];

// Events within this many ms around the entry are considered blocking.
const DEFAULT_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Fetch economic events from Finnhub for a country (optional) within a window.
 * Returns normalized NewsEvent objects with importance ratings.
 */
export async function fetchFinnhubEconomicCalendar(
  fromIso: string,
  toIso: string,
  country?: string
): Promise<NewsEvent[]> {
  if (!FINNHUB_KEY) {
    // No key configured (user hasn't registered for a free Finnhub key yet).
    return [];
  }

  const params: Record<string, string> = {
    from: fromIso.slice(0, 10),
    to: toIso.slice(0, 10),
  };
  if (country) params.country = country;

  try {
    const res: any = await fetch(`${FINNHUB_BASE}/calendar/economic?from=${params.from}&to=${params.to}${country ? `&country=${country}` : ''}`, {
      headers: { 'X-Finnhub-Token': FINNHUB_KEY },
    });
    if (!res.ok) {
      // 429 = rate limited → return empty (soft degrade, proceed without guard).
      return [];
    }
    const data = await res.json();
    const list = data?.economicCalendar || [];
    return list
      .map((e: any) => ({
        time: e.time ? new Date(e.time).getTime() : 0,
        timeUTC: e.time || '',
        country: e.country || '',
        event: e.event || '',
        importance: 'high', // Finnhub doesn't rate importance directly; see importanceOverrides
      }))
      .filter((e: NewsEvent) => e.time > 0);
  } catch {
    return [];
  }
}

/**
 * Classify importance of an event name. Defaults to 'high' for matching
 * keywords, 'medium' for known market-movers, else 'low'.
 */
export function classifyImportance(eventName: string): 'high' | 'medium' | 'low' {
  const n = (eventName || '').toLowerCase();
  if (HIGH_IMPACT_KEYWORDS.some((k) => n.includes(k))) return 'high';
  // Medium movers (broad, but lower than the top-tier).
  if (/(flash|preliminary|final) (gdp|ppi)|manufacturing(?: pm)?i|services (?:pm)?i/.test(n)) return 'medium';
  return 'low';
}

/**
 * Core guard: given a candidate entry time + pair, determine if a high-impact
 * event falls within the block window. If key/region not resolvable, degrades
 * to a non-blocking verdict.
 *
 * @param provider provider function (default Finnhub). Swappable for tests / other providers.
 */
export async function getNewsVerdict(
  entryTimeMs: number,
  pair: string,
  opts: {
    provider?: (fromIso: string, toIso: string, country?: string) => Promise<NewsEvent[]>;
    windowMs?: number;
  } = {}
): Promise<NewsVerdict> {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const provider = opts.provider || fetchFinnhubEconomicCalendar;

  const from = new Date(entryTimeMs - windowMs).toISOString();
  const to = new Date(entryTimeMs + windowMs).toISOString();

  // Coarse country mapping from the quote currency.
  const country = pairToCountry(pair);

  const events = await provider(from, to, country);
  const blockingEvents = events
    .map((e) => ({ ...e, importance: classifyImportance(e.event) }))
    .filter((e) => e.importance === 'high')
    .filter((e) => Math.abs(e.time - entryTimeMs) <= windowMs);

  return {
    hasHighImpact: blockingEvents.length > 0,
    blockingEvents,
    windowMs,
  };
}

/**
 * News Guard wrapper used by the live decision path.
 *
 * Gates the raw `getNewsVerdict` on the user's `news_guard_enabled` setting and
 * honors the optional `news_guard_events` allow-list (e.g. ['FOMC','CPI']).
 * If news guard is not enabled (or the user row / event filter is unavailable),
 * it degrades to a non-blocking verdict and adds `enabled:false` so callers can
 * skip the network call entirely.
 */
export async function getNewsGuardVerdict(
  strapi: any,
  userId: number,
  pair: string,
  opts: { windowMs?: number } = {}
): Promise<NewsVerdict & { enabled: boolean; skipped?: string }> {
  const baseline: NewsVerdict & { enabled: boolean } = {
    hasHighImpact: false,
    blockingEvents: [],
    windowMs: opts.windowMs ?? DEFAULT_WINDOW_MS,
    enabled: false,
  };

  if (!strapi) return baseline;
  if (!userId) return baseline;

  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
      select: ['news_guard_enabled', 'news_guard_events'],
    });

    if (!user || user.news_guard_enabled !== true) {
      return { ...baseline, skipped: 'news_guard not enabled' };
    }

    const rawEvents = user.news_guard_events;
    // JSON polja mogu doci kao string (neparsirani JSON) iz baze.
    let eventFilter: string[] = [];
    if (Array.isArray(rawEvents)) {
      eventFilter = rawEvents.map((e: any) => String(e).toUpperCase());
    } else if (typeof rawEvents === 'string' && rawEvents.trim()) {
      try {
        const parsed = JSON.parse(rawEvents);
        if (Array.isArray(parsed)) eventFilter = parsed.map((e: any) => String(e).toUpperCase());
      } catch {
        eventFilter = [];
      }
    }

    const verdict = await getNewsVerdict(Date.now(), pair, { windowMs: opts.windowMs });
    if (!verdict.hasHighImpact) {
      return { ...verdict, enabled: true };
    }

    // Ako je korisnik specificirao listu, filtriraj na nju. Prazna = svi high-impact.
    let blockingEvents = verdict.blockingEvents;
    if (eventFilter.length > 0) {
      blockingEvents = blockingEvents.filter((e) =>
        eventFilter.some((ev) => String(e.event).toUpperCase().includes(ev))
      );
    }

    return {
      enabled: true,
      hasHighImpact: blockingEvents.length > 0,
      blockingEvents,
      windowMs: verdict.windowMs,
    };
  } catch {
    // Ako ne možemo procitati korisničke postavke — soft-degrade, ne blokiraj.
    return { ...baseline, skipped: 'could not load user news guard settings' };
  }
}

/** Coarse quote-currency → event country mapping (events are country-level). */
function pairToCountry(pair: string): string | undefined {
  const upper = (pair || '').toUpperCase().replace(/\s+/g, '');
  const quote = upper.includes('/') ? upper.split('/')[1] : upper.slice(-3);
  const map: Record<string, string> = {
    USD: 'US',
    EUR: 'EU',
    GBP: 'GB',
    JPY: 'JP',
    CAD: 'CA',
    AUD: 'AU',
    NZD: 'NZ',
    CHF: 'CH',
    CNY: 'CN',
  };
  return map[quote];
}

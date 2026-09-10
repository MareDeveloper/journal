/**
 * News Filter
 *
 * High-impact news guard around trade entries. Fetches an economic calendar and
 * detects high-impact events close to a candidate entry.
 *
 * DESIGN:
 *   - Provider-agnostic wrapper: a `provider(fromIso, toIso, country?)` function is
 *     the contract. Two providers ship out of the box:
 *       • finnhub        — GET /calendar/economic (⚠️ PREMIUM Finnhub plan required)
 *       • forexfactory   — free weekly JSON feed (unofficial mirror; no key)
 *     Select with the NEWS_PROVIDER env var (default: finnhub).
 *   - Polled ON-DEMAND only (right before a live entry), so it never drains an
 *     ongoing budget. The Forex Factory feed is additionally cached for a while.
 *   - Pair-to-event mapping is coarse (country/currency level).
 */

import 'dotenv/config';

export interface NewsEvent {
  time: number;          // ms epoch (start)
  timeUTC: string;       // ISO string
  country: string;
  event: string;
  importance: 'high' | 'medium' | 'low';
  /** Provider's own impact rating, when supplied ('low'|'medium'|'high'). */
  impact?: string;
}

export interface NewsVerdict {
  hasHighImpact: boolean;
  blockingEvents: NewsEvent[];
  windowMs: number;         // block window before/after an event (default 30 min)
}

const FINNHUB_BASE = (process.env.FINNHUB_BASE_URL || 'https://finnhub.io') + '/api/v1';
const FINNHUB_KEY = process.env.FINNHUB_API_KEY || process.env.FINTECHGLOBAL_API_KEY || '';

// Forex Factory weekly calendar feed (unofficial community mirror, no API key).
const FF_BASE = process.env.FOREXFACTORY_BASE_URL || 'https://nfs.faireconomy.media';
const FF_CALENDAR_URL = `${FF_BASE}/ff_calendar_thisweek.json`;
const FF_CACHE_TTL_MS = 30 * 60 * 1000; // the feed is the whole week → cache 30 min

export type NewsProviderName = 'finnhub' | 'forexfactory';

/** Which provider to use, from NEWS_PROVIDER (default 'finnhub'). */
export function getNewsProviderName(): NewsProviderName {
  const v = (process.env.NEWS_PROVIDER || 'finnhub').trim().toLowerCase();
  return (v === 'forexfactory' || v === 'ff') ? 'forexfactory' : 'finnhub';
}

/**
 * True when the guard has everything it needs to fetch events.
 * Forex Factory needs no key; Finnhub needs FINNHUB_API_KEY.
 */
export function isNewsProviderConfigured(): boolean {
  return getNewsProviderName() === 'forexfactory' ? true : !!FINNHUB_KEY;
}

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

  const url = `${FINNHUB_BASE}/calendar/economic?from=${params.from}&to=${params.to}${country ? `&country=${country}` : ''}`;
  const res: any = await fetch(url, { headers: { 'X-Finnhub-Token': FINNHUB_KEY } });

  if (!res.ok) {
    // Surface the reason instead of returning [] (which would look like "no news"
    // and silently disable the guard). A 403 here means the Finnhub plan does not
    // include the economic calendar — it is a PREMIUM endpoint.
    let detail = '';
    try {
      const body = await res.json();
      detail = body?.error ? ` — ${body.error}` : '';
    } catch {
      /* body not JSON — ignore */
    }
    const err: any = new Error(`Finnhub /calendar/economic failed: HTTP ${res.status}${detail}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const list = data?.economicCalendar || [];
  return list
    .map((e: any) => ({
      time: e.time ? new Date(e.time).getTime() : 0,
      timeUTC: e.time || '',
      country: e.country || '',
      event: e.event || '',
      // Prefer Finnhub's own impact rating; fall back to keyword classification.
      importance: normalizeImpact(e.impact) ?? classifyImportance(e.event),
      impact: e.impact,
    }))
    .filter((e: NewsEvent) => e.time > 0);
}

// ---------------------------------------------------------------------------
// Forex Factory provider (free, unofficial community mirror — no API key)
// ---------------------------------------------------------------------------

/** Currency code → our internal country code (inverse of pairToCountries' map). */
const CURRENCY_TO_COUNTRY: Record<string, string> = {
  USD: 'US', EUR: 'EU', GBP: 'GB', JPY: 'JP', CAD: 'CA',
  AUD: 'AU', NZD: 'NZ', CHF: 'CH', CNY: 'CN',
};

/** In-memory cache of the whole-week Forex Factory feed. */
let ffCache: { at: number; events: NewsEvent[] } | null = null;

/** Forex Factory impact → our union ('Holiday' and anything unknown = non-blocking). */
function ffImpact(raw: any): 'high' | 'medium' | 'low' {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'high') return 'high';
  if (v === 'medium') return 'medium';
  return 'low';
}

/**
 * Fetch (and cache) the whole Forex Factory week, normalized to NewsEvent[].
 * The feed is one weekly payload, so we fetch once and filter locally.
 */
async function getForexFactoryWeek(): Promise<NewsEvent[]> {
  const now = Date.now();
  if (ffCache && now - ffCache.at < FF_CACHE_TTL_MS) return ffCache.events;

  const res: any = await fetch(FF_CALENDAR_URL, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    const err: any = new Error(`Forex Factory calendar failed: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const list: any = await res.json();
  const events: NewsEvent[] = (Array.isArray(list) ? list : [])
    .map((e: any) => {
      const impact = ffImpact(e?.impact);
      return {
        time: e?.date ? new Date(e.date).getTime() : 0,
        timeUTC: e?.date || '',
        country: String(e?.country || '').toUpperCase(),
        event: e?.title || '',
        importance: impact,
        // Store the normalized impact so getNewsVerdict re-derives it consistently.
        impact,
      } as NewsEvent;
    })
    .filter((e) => e.time > 0 && !!e.event);

  ffCache = { at: now, events };
  return events;
}

/**
 * Provider adapter: Forex Factory weekly feed → NewsEvent[] for a country + window.
 *
 * `country` here is our internal country code (e.g. 'US'), but the feed uses
 * CURRENCY codes (e.g. 'USD'), so we translate. Events tagged 'All' (global) are
 * always included.
 */
export async function fetchForexFactoryCalendar(
  fromIso: string,
  toIso: string,
  country?: string
): Promise<NewsEvent[]> {
  const all = await getForexFactoryWeek();

  const wantedCurrency = country
    ? Object.keys(CURRENCY_TO_COUNTRY).find((c) => CURRENCY_TO_COUNTRY[c] === country.toUpperCase())
    : undefined;

  const relevant = wantedCurrency
    ? all.filter((e) => e.country === wantedCurrency || e.country === 'ALL')
    : all;

  const from = new Date(fromIso).getTime();
  const to = new Date(toIso).getTime();
  return relevant.filter((e) => e.time >= from && e.time <= to);
}

/**
 * Normalize a provider impact rating to our union, or `null` when unknown/absent.
 */
export function normalizeImpact(raw: any): 'high' | 'medium' | 'low' | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'high' || v === 'medium' || v === 'low') return v;
  return null;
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
    /** Called when the provider call fails (e.g. 403 = plan lacks the calendar). */
    onProviderError?: (err: any) => void;
  } = {}
): Promise<NewsVerdict> {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const provider = opts.provider || (
    getNewsProviderName() === 'forexfactory' ? fetchForexFactoryCalendar : fetchFinnhubEconomicCalendar
  );

  const from = new Date(entryTimeMs - windowMs).toISOString();
  const to = new Date(entryTimeMs + windowMs).toISOString();

  // Coarse country mapping — a forex pair is affected by BOTH currencies'
  // economies (e.g. EUR/USD → EU + US), so query each relevant country and merge.
  // An empty list (e.g. an index/commodity ticker) means "no country filter".
  const countries = pairToCountries(pair);

  const collected: NewsEvent[] = [];
  const fetchFor = async (country?: string) => {
    try {
      collected.push(...(await provider(from, to, country)));
    } catch (err: any) {
      // A provider failure must NOT be mistaken for "no news". Report it so the
      // caller can log it instead of silently disabling the guard.
      opts.onProviderError?.(err);
    }
  };

  if (countries.length === 0) {
    await fetchFor(undefined);
  } else {
    for (const c of countries) {
      await fetchFor(c);
    }
  }

  // De-duplicate (the same event can surface when multiple countries are queried).
  const seen = new Set<string>();
  const events = collected.filter((e) => {
    const key = `${e.time}|${e.country}|${e.event}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const blockingEvents = events
    .map((e) => ({ ...e, importance: normalizeImpact(e.impact) ?? classifyImportance(e.event) }))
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

    if (!isNewsProviderConfigured()) {
      // Guard enabled, but no news provider key → it can never block anything.
      // Surface this loudly so the misconfiguration is visible in the logs.
      try {
        strapi.log?.warn?.(
          `[News Guard] enabled for user ${userId} but the news provider is not configured ` +
          `(provider=${getNewsProviderName()}). No economic events will be fetched, so no ` +
          `entries will be blocked. Set FINNHUB_API_KEY, or NEWS_PROVIDER=forexfactory for a free feed.`
        );
      } catch {
        // logging is best-effort
      }
      return { ...baseline, enabled: true, skipped: 'news provider key not configured' };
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

    // Capture any provider failure so we can report it instead of silently
    // letting the guard look like it ran and found nothing.
    let providerError: string | undefined;
    const verdict = await getNewsVerdict(Date.now(), pair, {
      windowMs: opts.windowMs,
      onProviderError: (err: any) => {
        providerError = err?.message || String(err);
        try {
          strapi.log?.warn?.(`[News Guard] provider error for user ${userId} (${pair}): ${providerError}`);
        } catch {
          /* logging is best-effort */
        }
      },
    });

    if (providerError) {
      // No data → the guard cannot block. Report why so it isn't a silent no-op.
      return { ...verdict, enabled: true, skipped: `news provider error: ${providerError}` };
    }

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

/**
 * Coarse currency → country mapping. Returns EVERY country whose economy affects
 * the instrument (both base and quote for a forex pair), because e.g. EUR/USD is
 * moved by both EU and US news. Empty array = no filter (query all countries).
 */
function pairToCountries(pair: string): string[] {
  const upper = (pair || '').toUpperCase().replace(/[\s/_-]/g, '');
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
  const found = new Set<string>();
  for (const code of Object.keys(map)) {
    if (upper.includes(code)) found.add(map[code]);
  }
  return [...found];
}

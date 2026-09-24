/**
 * AI ZONE SCOUT — "Daily Setup Draft"
 *
 * ŠTA RADI
 * --------
 * Za jedan par predlaže NACRT strategije: zone + smer + timeframe + RRR +
 * trade-quality gate-ovi + objašnjenje + invalidacija.
 *
 * ŠTA NE RADI
 * -----------
 * Ne izmišlja proces (PA → confirmation → ulaz) — to ostaje traderov opis (nasleđuje se),
 * i NIKADA ne aktivira strategiju, ne uključuje auto-trade, ne dira risk % ni dnevni limit.
 * Nacrt se samo predlaže; trader ga prihvata ili odbacuje.
 *
 * ARHITEKTURA (ista filozofija kao node funnel):
 *   1. node prikupi DETERMINISTIČKE činjenice o tržištu (trend, EMA, ATR, S/D zone, nivoi),
 *   2. LLM sme samo da MAPIRA te činjenice u konfiguraciju (nikad da izmisli nivo),
 *   3. node VALIDIRA nacrt pre nego što uopšte stigne traderu (zone unutar vidljivih nivoa,
 *      širina u ATR okviru, smer vs tip zone, RRR granice) — nevalidan nacrt se odbacuje.
 *
 * Ovo je shadow-safe: generator vraća JSON koji se koristi za prikaz i merenje.
 */

import { calculateATRFromCandles } from './sl-tp-calculator';

// ================================================
// TIPOVI
// ================================================

export interface ScoutZone {
  /** Donja granica zone */
  min: number;
  /** Gornja granica zone */
  max: number;
  /** Smer ulaza koji zona implicira */
  direction: 'BUY' | 'SELL';
  /** Zašto baš ova zona (mora referencirati VIDLJIV nivo iz market data) */
  why: string;
}

/** Nacrt strategije koji LLM predlaže (pre node validacije). */
export interface StrategyDraftRaw {
  bias: 'BUY' | 'SELL' | 'NO_SETUP';
  /** Naslov strategije (npr. "SILVER 15m — supply rejection") */
  title: string;
  /** Opis PROCESA. Ako je trader dao postojeći opis, ovo ostaje njegov tekst. */
  description: string;
  style?: string;
  timeframe?: string;
  zones?: ScoutZone[];
  riskRewardRatio?: number | null;
  trendMode?: 'strict' | 'soft' | 'off';
  avoidRangingMarket?: boolean;
  requireConfirmationCandle?: boolean;
  inactiveSessions?: string[];
  /** Kratko objašnjenje ZAŠTO (za tradera) */
  summary: string;
  /** Uslovi pod kojima nacrt prestaje da važi */
  invalidations?: string[];
  /** LLM-ova samo-procena pouzdanosti (0-100) */
  confidence?: number;
  /** Da li je LLM nasledio traderov opis (A) ili predložio novi (B) */
  descriptionSource?: 'inherited' | 'generated';
}

/** Rezultat node validacije nacrta. */
export interface DraftValidation {
  valid: boolean;
  /** Razlozi zbog kojih je nacrt odbačen ili korigovan */
  problems: string[];
  /** Normalizovan nacrt — prisutan kad je valid */
  normalized?: StrategyDraftRaw;
}

/** Sve determinističke činjenice o tržištu koje node daje LLM-u. */
export interface ScoutMarketFacts {
  pair: string;
  timeframe: string;
  price: number;
  trend: string;
  higherTrend?: string;
  higherTimeframe?: string;
  ema20?: number;
  ema50?: number;
  vwap?: number;
  rsi14?: number;
  /** ATR(14) primarnog timeframe-a */
  atr: number;
  atrPercent: number;
  supplyZones: { min: number; max: number; strength?: string }[];
  demandZones: { min: number; max: number; strength?: string }[];
  supportLevels: number[];
  resistanceLevels: number[];
  /** Volatilnost u odnosu na tipičnu za taj ATR prozor */
  volatility: 'low' | 'normal' | 'high';
  detectedStyle: string;
}

// ================================================
// KONSTANTE VALIDACIJE
// ================================================

/** Zona ne sme biti uža od ovoliko × ATR (inače je "linija", ne zona). */
export const MIN_ZONE_ATR = 0.15;
/** Zona ne sme biti šira od ovoliko × ATR (inače je "ceo dan", ne zona). */
export const MAX_ZONE_ATR = 2.0;
/** Dozvoljeni RRR opseg (parity sa engine-om). */
export const MIN_RRR = 1.5;
export const MAX_RRR = 4.0;
/** Maksimalan broj zona u jednom nacrtu. */
export const MAX_DRAFT_ZONES = 3;
/** Zona mora biti u okviru ovoliko × ATR od nivoa da bi bila "na nivou". */
const NEAR_LEVEL_TOLERANCE_ATR = 0.6;

const VALID_STYLES = ['swing', 'day_trading', 'scalping', 's_and_r', 's_and_d', 'combined'];
const VALID_SESSIONS = ['asia', 'australia', 'london', 'newyork'];
const VALID_TREND_MODES = ['strict', 'soft', 'off'];

// ================================================
// NODE VALIDACIJA NACRTA
/**
 * Validira LLM nacrt protiv DETERMINISTIČKIH činjenica o tržištu.
 *
 * Ovo je jedina barijera između LLM-a i traderovog trading plan-a:
 *   - smer mora biti u skladu sa tipom zone (demand → BUY, supply → SELL),
 *   - zona mora biti NAD VIDLJIVIM nivoom (ne sme da izmisli nivo),
 *   - širina zone mora biti razumna (0.15–2.0 × ATR),
 *   - RRR u granicama (1.5–4.0), sesije i stil iz dozvoljenih vrednosti,
 *   - ako je bias NO_SETUP, zona uopšte ne sme biti (i to je validan ishod).
 *
 * Nevalidan nacrt se ODBACUJE — traderu nikad ne stiže nacrt sa izmišljenim nivoima.
 */
export function validateDraft(raw: any, facts: ScoutMarketFacts): DraftValidation {
  const problems: string[] = [];

  if (!raw || typeof raw !== 'object') {
    return { valid: false, problems: ['Draft is not an object.'] };
  }

  const bias = String(raw.bias || '').toUpperCase();
  if (!['BUY', 'SELL', 'NO_SETUP'].includes(bias)) {
    return { valid: false, problems: [`Invalid bias "${raw.bias}" (expected BUY | SELL | NO_SETUP).`] };
  }

  const title = String(raw.title || '').trim();
  const description = String(raw.description || '').trim();
  const summary = String(raw.summary || '').trim();

  // ── NO_SETUP: legitiman i čest ishod — ne sme imati zone ────────────────
  if (bias === 'NO_SETUP') {
    const zones = Array.isArray(raw.zones) ? raw.zones : [];
    if (zones.length > 0) {
      problems.push(`NO_SETUP draft carried ${zones.length} zone(s) — zones removed.`);
    }
    return {
      valid: true,
      problems,
      normalized: {
        bias: 'NO_SETUP',
        title: title || `${facts.pair} ${facts.timeframe} — no setup today`,
        description,
        style: pickStyle(raw.style, facts.detectedStyle),
        timeframe: pickTimeframe(raw.timeframe, facts.timeframe),
        zones: [],
        riskRewardRatio: null,
        summary: summary || 'No valid setup found for today.',
        invalidations: [],
        confidence: clampNumber(raw.confidence, 0, 100, 50),
        descriptionSource: raw.descriptionSource === 'generated' ? 'generated' : 'inherited',
      },
    };
  }

  // ── BUY / SELL: zahtevamo barem jednu validnu zonu ──────────────────────
  if (!title) problems.push('Missing title.');
  if (!description) problems.push('Missing description.');

// ================================================

  if (!title) problems.push('Missing title.');
  if (!description) problems.push('Missing description.');

  const rawZones: any[] = Array.isArray(raw.zones) ? raw.zones : [];
  if (rawZones.length === 0) {
    problems.push('Draft has a directional bias but no zones.');
    return { valid: false, problems };
  }
  if (rawZones.length > MAX_DRAFT_ZONES) {
    problems.push(`Too many zones (${rawZones.length} > ${MAX_DRAFT_ZONES}).`);
  }

  // Svi vidljivi nivoi na kojima zona SME da bude (S/D zone + S/R + EMA/VWAP)
  const levelCandidates: { min: number; max: number; label: string; kind: 'supply' | 'demand' | 'sr' | 'ema' }[] = [
    ...facts.supplyZones.map(z => ({ min: Math.min(z.min, z.max), max: Math.max(z.min, z.max), label: 'supply', kind: 'supply' as const })),
    ...facts.demandZones.map(z => ({ min: Math.min(z.min, z.max), max: Math.max(z.min, z.max), label: 'demand', kind: 'demand' as const })),
    ...facts.supportLevels.map(l => ({ min: l, max: l, label: 'support', kind: 'sr' as const })),
    ...facts.resistanceLevels.map(l => ({ min: l, max: l, label: 'resistance', kind: 'sr' as const })),
  ];
  if (typeof facts.ema20 === 'number') levelCandidates.push({ min: facts.ema20, max: facts.ema20, label: 'EMA20', kind: 'ema' });
  if (typeof facts.ema50 === 'number') levelCandidates.push({ min: facts.ema50, max: facts.ema50, label: 'EMA50', kind: 'ema' });
  if (typeof facts.vwap === 'number') levelCandidates.push({ min: facts.vwap, max: facts.vwap, label: 'VWAP', kind: 'ema' });

  const tolerance = Math.max(facts.atr * NEAR_LEVEL_TOLERANCE_ATR, facts.price * 0.0008);


  const accepted: ScoutZone[] = [];
  for (const [index, zone] of rawZones.slice(0, MAX_DRAFT_ZONES).entries()) {
    const min = Number(zone?.min);
    const max = Number(zone?.max);
    const label = `zone ${index + 1}`;

    if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0) {
      problems.push(`${label}: min/max are not valid numbers.`);
      continue;
    }
    if (Math.abs(max - min) < 1e-9) {
      problems.push(`${label}: min equals max (a zone needs a range).`);
      continue;
    }

    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    const width = hi - lo;

    const minWidth = facts.atr * MIN_ZONE_ATR;
    const maxWidth = facts.atr * MAX_ZONE_ATR;
    if (width < minWidth) {
      problems.push(`${label}: too narrow (${width.toFixed(5)} < ${minWidth.toFixed(5)} = ${MIN_ZONE_ATR}xATR).`);
      continue;
    }
    if (width > maxWidth) {
      problems.push(`${label}: too wide (${width.toFixed(5)} > ${maxWidth.toFixed(5)} = ${MAX_ZONE_ATR}xATR).`);
      continue;
    }

    // Zona mora biti NAD vidljivim nivoom (ne sme da izmisli nivo)
    const nearLevel = levelCandidates.find(candidate =>
      (candidate.min >= lo - tolerance && candidate.min <= hi + tolerance) ||
      (candidate.max >= lo - tolerance && candidate.max <= hi + tolerance) ||
      (candidate.min <= lo && candidate.max >= hi)
    );
    if (!nearLevel) {
      problems.push(`${label} (${lo}-${hi}): not aligned with ANY visible market level — refusing to use an invented level.`);
      continue;
    }

    const direction = String(zone?.direction || '').toUpperCase();
    if (direction !== 'BUY' && direction !== 'SELL') {
      problems.push(`${label}: invalid direction "${zone?.direction}".`);
      continue;
    }
    if (direction !== bias) {
      problems.push(`${label}: direction ${direction} contradicts the draft bias ${bias}.`);
      continue;
    }

    // Smer mora odgovarati tipu nivoa: demand/support → BUY, supply/resistance → SELL.
    if (nearLevel.kind === 'demand' && direction !== 'BUY') {
      problems.push(`${label}: demand zone implies BUY, draft says ${direction}.`);
      continue;
    }
    if (nearLevel.kind === 'supply' && direction !== 'SELL') {
      problems.push(`${label}: supply zone implies SELL, draft says ${direction}.`);
      continue;
    }
    if (nearLevel.kind === 'sr') {
      const isSupport = nearLevel.label === 'support';
      if (isSupport && direction !== 'BUY') {
        problems.push(`${label}: support implies BUY, draft says ${direction}.`);
        continue;
      }
      if (!isSupport && direction !== 'SELL') {
        problems.push(`${label}: resistance implies SELL, draft says ${direction}.`);
        continue;
      }
    }

    const why = String(zone?.why || '').trim();
    if (!why) {
      problems.push(`${label}: missing "why" — every zone must be justified.`);
      continue;
    }

    accepted.push({ min: lo, max: hi, direction: direction as 'BUY' | 'SELL', why });
  }

  if (accepted.length === 0) {
    problems.push('No zone passed validation — draft rejected.');
    return { valid: false, problems };
  }


  // ── Normalizacija RRR-a (parity sa engine-om) ───────────────────────────
  let rrr = Number(raw.riskRewardRatio);
  if (!Number.isFinite(rrr) || rrr <= 0) {
    problems.push('Missing/invalid riskRewardRatio — defaulting to 2.0.');
    rrr = 2.0;
  } else if (rrr < MIN_RRR) {
    problems.push(`riskRewardRatio ${rrr} below minimum ${MIN_RRR} — clamped.`);
    rrr = MIN_RRR;
  } else if (rrr > MAX_RRR) {
    problems.push(`riskRewardRatio ${rrr} above maximum ${MAX_RRR} — clamped.`);
    rrr = MAX_RRR;
  }

  const normalized: StrategyDraftRaw = {
    bias: bias as 'BUY' | 'SELL',
    title,
    description,
    style: pickStyle(raw.style, facts.detectedStyle),
    timeframe: pickTimeframe(raw.timeframe, facts.timeframe),
    zones: accepted,
    riskRewardRatio: Math.round(rrr * 100) / 100,
    trendMode: VALID_TREND_MODES.includes(String(raw.trendMode)) ? raw.trendMode : 'soft',
    avoidRangingMarket: raw.avoidRangingMarket === true,
    requireConfirmationCandle: raw.requireConfirmationCandle !== false,
    inactiveSessions: Array.isArray(raw.inactiveSessions)
      ? raw.inactiveSessions.map((s: any) => String(s).toLowerCase()).filter((s: string) => VALID_SESSIONS.includes(s))
      : [],
    summary: summary || 'No summary provided.',
    invalidations: Array.isArray(raw.invalidations)
      ? raw.invalidations.map((i: any) => String(i).trim()).filter(Boolean).slice(0, 5)
      : [],
    confidence: clampNumber(raw.confidence, 0, 100, 50),
    descriptionSource: raw.descriptionSource === 'generated' ? 'generated' : 'inherited',
  };

  return { valid: true, problems, normalized };
}

// ================================================
// POMOĆNE
// ================================================

function pickStyle(value: any, fallback: string): string {
  const v = String(value || '').toLowerCase();
  return VALID_STYLES.includes(v) ? v : (VALID_STYLES.includes(fallback) ? fallback : 'day_trading');
}

function pickTimeframe(value: any, fallback: string): string {
  const v = String(value || '').trim();
  return ['5m', '15m', '1H', '4H', '1D'].includes(v) ? v : fallback;
}

function clampNumber(value: any, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// ================================================
// EXPIRY + DNEVNI UNLOCK (odluke: 6h nacrt, 07:00 UTC dugme)
// ================================================

/** Nacrt važi 6h od trenutka generisanja (odluka #2). */
export const DRAFT_TTL_MS = 6 * 60 * 60 * 1000;

/** Dugme se otključava u 07:00 UTC — pre London open-a (odluka #3). */
export const DAILY_UNLOCK_HOUR_UTC = 7;

/** Da li je nacrt istekao (stale zone se ne smeju prihvatiti kasnije). */
export function isDraftExpired(generatedAt: string | Date | null | undefined, now: Date = new Date()): boolean {
  if (!generatedAt) return true;
  const ts = new Date(generatedAt).getTime();
  if (!Number.isFinite(ts)) return true;
  return now.getTime() - ts > DRAFT_TTL_MS;
}

/**
 * "Trading day" ključ — dan počinje u 07:00 UTC.
 * Nacrt generisan u 07:05 i onaj u 23:50 pripadaju ISTOM danu; onaj u 06:00
 * pripada prethodnom trading danu, pa se pre 07:00 ne može tražiti novi nacrt.
 */
export function tradingDayKey(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() - DAILY_UNLOCK_HOUR_UTC * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

/** Trenutak sledećeg otključavanja dugmeta (07:00 UTC narednog trading dana). */
export function nextUnlockAt(now: Date = new Date()): string {
  const next = new Date(now);
  next.setUTCHours(DAILY_UNLOCK_HOUR_UTC, 0, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.toISOString();
}

/** Koliko je ostalo do isteka nacrta (ms), 0 ako je istekao. */
export function msUntilExpiry(generatedAt: string | Date, now: Date = new Date()): number {
  const ts = new Date(generatedAt).getTime();
  if (!Number.isFinite(ts)) return 0;
  return Math.max(0, ts + DRAFT_TTL_MS - now.getTime());
}



// ================================================
// SKUPLJANJE ČINJENICA (node → LLM)
// ================================================

/**
 * Pretvara deterministički market context u "facts" objekat za LLM.
 * Ovde se NE donosi nijedna odluka — samo se brojevi pakuju da LLM ne mora
 * (i ne sme) sam da izmišlja cene, ATR ili nivoe.
 */
export function buildScoutFacts(
  context: any,
  pair: string,
  timeframe: string,
  styleLookback?: number,
): ScoutMarketFacts {
  const candles: any[] = Array.isArray(context?.candles) ? context.candles : [];
  const zoneCandles = (styleLookback && styleLookback > 0)
    ? candles.slice(-Math.min(styleLookback, candles.length))
    : candles;

  const atr = calculateATRFromCandles(zoneCandles.length >= 2 ? zoneCandles : candles, 14);
  const price = Number(context?.price?.bid ?? context?.price?.ask ?? candles[candles.length - 1]?.close ?? 0);
  const atrPercent = price > 0 ? (atr / price) * 100 : 0;

  // Volatilnost: ATR% u odnosu na grube, determinističke pragove.
  // Nije prognoza — samo opis trenutnog stanja.
  let volatility: 'low' | 'normal' | 'high' = 'normal';
  if (atrPercent > 0) {
    if (atrPercent < 0.15) volatility = 'low';
    else if (atrPercent > 0.6) volatility = 'high';
  }

  return {
    pair,
    timeframe,
    price,
    trend: String(context?.trend || 'neutral'),
    higherTrend: context?.higherTimeframeTrend?.trend,
    higherTimeframe: context?.higherTimeframeTrend?.timeframe,
    ema20: context?.ema20,
    ema50: context?.ema50,
    vwap: context?.vwap,
    rsi14: context?.rsi14,
    atr,
    atrPercent,
    supplyZones: Array.isArray(context?.supplyZones) ? context.supplyZones : [],
    demandZones: Array.isArray(context?.demandZones) ? context.demandZones : [],
    supportLevels: Array.isArray(context?.supportLevels) ? context.supportLevels : [],
    resistanceLevels: Array.isArray(context?.resistanceLevels) ? context.resistanceLevels : [],
    volatility,
    detectedStyle: String(context?.detectedStyle || 'day_trading'),
  };
}

/** Kompaktan, deterministički tekst činjenica koji ide u prompt (bez candles niza). */
export function formatFactsForPrompt(facts: ScoutMarketFacts): string {
  const fmt = (n?: number, digits = 5) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(digits) : 'n/a');
  const fmtZones = (zones: { min: number; max: number; strength?: string }[]) =>
    zones.length === 0
      ? '  (none detected)'
      : zones.map(z => `  - ${z.min.toFixed(5)} .. ${z.max.toFixed(5)} (${z.strength || 'n/a'})`).join('\n');

  return [
    `PAIR: ${facts.pair}`,
    `PRIMARY TIMEFRAME: ${facts.timeframe}`,
    `CURRENT PRICE: ${fmt(facts.price)}`,
    `TREND (primary): ${facts.trend}`,
    facts.higherTimeframe
      ? `TREND (${facts.higherTimeframe}, higher TF): ${facts.higherTrend}`
      : 'TREND (higher TF): n/a',
    `EMA20: ${fmt(facts.ema20)} | EMA50: ${fmt(facts.ema50)} | VWAP: ${fmt(facts.vwap)}`,
    `RSI(14): ${typeof facts.rsi14 === 'number' ? facts.rsi14.toFixed(1) : 'n/a'}`,
    `ATR(14): ${fmt(facts.atr)} (${facts.atrPercent.toFixed(3)}% of price) | volatility: ${facts.volatility}`,
    `DETECTED STYLE: ${facts.detectedStyle}`,
    'SUPPLY ZONES (resistance — SELL side):',
    fmtZones(facts.supplyZones),
    'DEMAND ZONES (support — BUY side):',
    fmtZones(facts.demandZones),
    `SUPPORT LEVELS: ${facts.supportLevels.length ? facts.supportLevels.map(l => l.toFixed(5)).join(', ') : 'n/a'}`,
    `RESISTANCE LEVELS: ${facts.resistanceLevels.length ? facts.resistanceLevels.map(l => l.toFixed(5)).join(', ') : 'n/a'}`,
    `ZONE WIDTH RULES: min ${(facts.atr * MIN_ZONE_ATR).toFixed(5)} (${MIN_ZONE_ATR}xATR), max ${(facts.atr * MAX_ZONE_ATR).toFixed(5)} (${MAX_ZONE_ATR}xATR)`,
    `ALLOWED RRR: ${MIN_RRR} .. ${MAX_RRR}`,
  ].join('\n');
}


// ================================================
// PROMPT
// ================================================

/**
 * Sistemski prompt. Ključno: LLM je MAPIRALAC, ne prorok.
 * Eksplicitno mu se zabranjuje da izmišlja nivoe i da prognozira tržište.
 */
export const ZONE_SCOUT_SYSTEM_PROMPT = `You are a disciplined trading-plan ASSISTANT inside a personal trading journal.
You do NOT predict the market and you do NOT invent price levels.

Your only job: given DETERMINISTIC market facts, propose ONE strategy draft for today —
where it is worth WAITING for a setup (zone + direction), a realistic RRR, and the
trade-quality gates that should be active.

HARD RULES (a draft that breaks any of these is rejected by the server):
1. Every zone MUST be aligned with a level that literally appears in the facts (supply/demand
   zone, support/resistance level, or EMA/VWAP). Never invent a level.
2. Zone width must be between the stated min and max width (derived from ATR).
3. Direction must match the zone type: demand/support -> BUY, supply/resistance -> SELL.
   The single "bias" field must equal the direction of every zone.
4. riskRewardRatio must be within the allowed RRR range.
5. If the facts show no level worth waiting at, return bias "NO_SETUP" with an empty zones array.
   NO_SETUP is a perfectly good answer — do NOT force a trade.
6. Never mention the trader's risk %, position size, account balance, or auto-trade setting.
7. Do not claim what the market "will" do. Describe what you would WAIT for, conditionally.

The PROCESS (how to enter: price action candle, confirmation, patience) is owned by the trader.
If a trader-provided process description is given below, you MUST return it VERBATIM in the
"description" field and set descriptionSource to "inherited".
Only if NO description is provided may you write a short generic process yourself, and then
you must set descriptionSource to "generated".

Answer in English. Be concise. Return ONLY valid JSON matching the requested schema.`;


/**
 * User prompt: šema + činjenice + (opciono) traderov opis procesa i postojeća strategija.
 */
export function buildZoneScoutUserPrompt(
  facts: ScoutMarketFacts,
  options: {
    /** Traderov opis procesa (režim A). Ako postoji, LLM ga MORA vratiti verbatim. */
    existingDescription?: string;
    /** Postojeća strategija za taj par — kontekst, da se nacrt ne duplira bez razloga. */
    existingStrategy?: { title?: string; timeframe?: string; zones?: number; riskRewardRatio?: number } | null;
    /** Smer koji je trader označio kao poželjan (opciono). */
    preferredDirection?: 'BUY' | 'SELL' | null;
  } = {},
): string {
  const sections: string[] = [];

  sections.push('=== DETERMINISTIC MARKET FACTS (authoritative — do not invent values) ===');
  sections.push(formatFactsForPrompt(facts));

  if (options.existingStrategy) {
    sections.push('');
    sections.push('=== EXISTING STRATEGY FOR THIS PAIR (context only, do not blindly copy) ===');
    sections.push([
      `title: ${options.existingStrategy.title || 'n/a'}`,
      `timeframe: ${options.existingStrategy.timeframe || 'n/a'}`,
      `zones: ${options.existingStrategy.zones ?? 0}`,
      `riskRewardRatio: ${options.existingStrategy.riskRewardRatio ?? 'n/a'}`,
    ].join('\n'));
  }

  if (options.preferredDirection) {
    sections.push('');
    sections.push(`=== TRADER PREFERENCE: only propose ${options.preferredDirection} setups ===`);
  }

  if (options.existingDescription && options.existingDescription.trim()) {
    sections.push('');
    sections.push('=== TRADER-PROVIDED PROCESS DESCRIPTION (return VERBATIM in "description") ===');
    sections.push(options.existingDescription.trim());
  } else {
    sections.push('');
    sections.push('=== NO TRADER DESCRIPTION EXISTS ===');
    sections.push('Write a short, generic process description yourself (price action entry + confirmation candle)');
    sections.push('and set "descriptionSource": "generated".');
  }

  sections.push('');
  sections.push('=== RETURN EXACTLY THIS JSON SHAPE ===');
  sections.push(JSON.stringify({
    bias: 'BUY | SELL | NO_SETUP',
    title: 'short strategy title, e.g. "SILVER 15m — supply rejection"',
    description: 'the process description (verbatim if provided above, otherwise your own)',
    descriptionSource: 'inherited | generated',
    style: facts.detectedStyle,
    timeframe: facts.timeframe,
    zones: [{ min: 0, max: 0, direction: 'BUY | SELL', why: 'which visible level this sits on' }],
    riskRewardRatio: 2.0,
    trendMode: 'strict | soft | off',
    avoidRangingMarket: true,
    requireConfirmationCandle: true,
    inactiveSessions: ['asia'],
    summary: 'one or two sentences: why here, and what you are waiting for',
    invalidations: ['condition under which this draft no longer applies'],
    confidence: 60,
  }, null, 2));

  return sections.join('\n');
}

// ================================================
// GENERATOR NACRTA (LLM poziv → validacija)
// ================================================

/** Izvlači JSON iz LLM odgovora (isti pattern kao agent.ts — modeli ume da umotaju u ```). */
export function extractJSON(rawText: string): any | null {
  if (!rawText || typeof rawText !== 'string') return null;
  let jsonStr = rawText.trim();
  const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (jsonMatch) jsonStr = jsonMatch[1].trim();
  const firstBrace = jsonStr.indexOf('{');
  const lastBrace = jsonStr.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1) {
    jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
  }
  try {
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

export interface ScoutGenerationResult {
  ok: boolean;
  /** Validiran i normalizovan nacrt — samo kad je ok=true */
  draft?: StrategyDraftRaw & { generatedAt: string; expiresAt: string; pair: string };
  /** Razlozi odbijanja (za engine log — trader ih vidi kao "nema nacrta danas") */
  problems: string[];
  /** Sirov LLM odgovor (skraćen) — za dijagnostiku */
  raw?: string;
  /** Trajanje poziva u ms */
  durationMs: number;
}

/**
 * Poziva LLM za JEDAN par, validira nacrt i vraća ga spremnog za prikaz.
 *
 * NIKAD ne baca grešku prema gore — svaki problem se vraća kao `ok: false` + `problems`,
 * tako da generisanje za ostale parove može da nastavi nezavisno.
 */
export async function generateStrategyDraft(
  apiKey: string,
  facts: ScoutMarketFacts,
  options: {
    existingDescription?: string;
    existingStrategy?: { title?: string; timeframe?: string; zones?: number; riskRewardRatio?: number } | null;
    preferredDirection?: 'BUY' | 'SELL' | null;
    callLLM?: (systemPrompt: string, userPrompt: string) => Promise<string>;
  } = {},
): Promise<ScoutGenerationResult> {
  const startedAt = Date.now();
  const userPrompt = buildZoneScoutUserPrompt(facts, {
    existingDescription: options.existingDescription,
    existingStrategy: options.existingStrategy,
    preferredDirection: options.preferredDirection,
  });

  let rawText: string;
  try {
    const call = options.callLLM || ((system: string, user: string) => callDeepSeekForScout(apiKey, system, user));
    rawText = await call(ZONE_SCOUT_SYSTEM_PROMPT, userPrompt);
  } catch (error: any) {
    return { ok: false, problems: [`LLM call failed: ${error?.message || 'unknown error'}`], durationMs: Date.now() - startedAt };
  }

  const parsed = extractJSON(rawText);
  if (!parsed) {
    return {
      ok: false,
      problems: ['LLM returned unparseable JSON.'],
      raw: String(rawText).slice(0, 500),
      durationMs: Date.now() - startedAt,
    };
  }

  const validation = validateDraft(parsed, facts);
  if (!validation.valid || !validation.normalized) {
    return {
      ok: false,
      problems: validation.problems,
      raw: JSON.stringify(parsed).slice(0, 500),
      durationMs: Date.now() - startedAt,
    };
  }

  const generatedAt = new Date();
  return {
    ok: true,
    problems: validation.problems,
    draft: {
      ...validation.normalized,
      pair: facts.pair,
      generatedAt: generatedAt.toISOString(),
      expiresAt: new Date(generatedAt.getTime() + DRAFT_TTL_MS).toISOString(),
    },
    raw: JSON.stringify(parsed).slice(0, 500),
    durationMs: Date.now() - startedAt,
  };
}

/**
 * DeepSeek poziv za Scout. Isti model/thinking config kao Engine (llm-model.ts),
 * bez `response_format` (JSON mode ume da vrati prazan content) — JSON se vadi iz teksta.
 */
async function callDeepSeekForScout(apiKey: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const axios = (await import('axios')).default;
  const { deepSeekModelParams } = await import('./llm-model.js');

  const response = await axios.post(
    'https://api.deepseek.com/chat/completions',
    {
      ...deepSeekModelParams(),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      stream: false,
    },
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      timeout: 120000,
    },
  );

  const text = response.data?.choices?.[0]?.message?.content;
  if (!text) throw new Error('Empty response from DeepSeek');
  return text;
}

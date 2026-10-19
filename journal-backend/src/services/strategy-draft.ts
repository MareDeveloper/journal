/**
 * AI STRATEGY DRAFT — opis strategije napisan IZ NASLOVA koji korisnik unese.
 *
 * WHY THIS EXISTS
 * ---------------
 * Opis strategije NIJE dekoracija: engine ga šalje LLM-u kao HARD REJECTION CRITERIA
 * (vidi auto-trader prompt: „Go through EVERY requirement in the strategy description …
 * one failed item = REJECT"). Iz toga slede dva pravila koja su ovde presudna:
 *
 * 1) OPIS MORA BITI SETUP, NE SETTINGS.
 *    Stara verzija je tražila od LLM-a da „opise sistem" i davala mu profil stila
 *    (1.5×ATR, 25% troška, RR 1:1.4). Rezultat je bio prepis konfiguracije — tekst koji
 *    ne kaže KOji je trigger, pa strategija nije imala edge.
 *    Novo: naslov je ulaz. LLM piše konkretan setup (context → trigger → ulaz → stop).
 *
 * 2) MANJE USLOVA = VIŠE ULAZA.
 *    Svaka dodatna rečenica u opisu je još jedan veto. Zato je forma minimalna
 *    (CONTEXT / TRIGGER / ENTRY / STOP) i „ONLY TRADE IF" je opcion i ograničen na 2
 *    stavke. Brojevi koje engine već sprovodi (RR, ATR cap, spread floor, cost) se
 *    NAMERNO ne prepisuju u prozu — oni nisu kriterijum koji LLM treba da tumači.
 *
 * Naslov korisnik zadaje i AI ga NE menja — menjao bi nameru koju je korisnik uneo.
 */

import { getStyleProfile, getStylePreset, normalizeStyle, TradingStyle } from './style-profile';
import { TRADING_SESSIONS } from './trading-sessions';

export interface StrategyDraft {
  /** Naslov strategije — uvek onaj koji je korisnik uneo. */
  title: string;
  /** Setup koji engine koristi kao APPROVE/REJECT kriterijume. */
  description: string;
}

export interface StrategyDraftInput {
  /** Naslov koji je korisnik uneo. AI iz njega piše opis (i ne menja ga). */
  title?: string;
  style: string;
  timeframe?: string;
  pairs?: string[];
  riskRewardRatio?: number | null;
}

/**
 * Provеra NASLOVA pre generisanja.
 *
 * Zašto: naslov je izvor strategije, pa prekratak naslov (npr. "Breakout") ne nosi
 * nameru — LLM tada spoji dva suprotna setup-a u jedan (compression PRE proboja i retest
 * POSLE proboja) i opis postaje kontradiktoran:
 *   WATCH:   "no close beyond the level yet"
 *   TRIGGER: "a candle closes beyond the level"
 * Takav opis AI filter NIKAD ne može da zadovolji → sve odbija.
 *
 * Zato tražimo: bar 3 reči, bar jedan konkretan pojam (nivo/zona/pattern) i bar jedan
 * kontekst (timeframe ili pravac/akcija). Poruka uvek kaže ŠTA da se doda.
 */
export interface TitleCheck {
  ok: boolean;
  /** Kratko objašnjenje za korisnika (samo kada `ok` nije true). */
  message?: string;
}

/** Najmanji broj reči u upotrebljivom naslovu. */
const MIN_TITLE_WORDS = 3;

/** Šta trejduje — bez ovoga naslov ne kaže GDE se setup odigrava. */
const TITLE_SUBJECT =
  /\b(zone|zones|level|levels|support|resistance|supply|demand|ema|vwap|trend|range|breakout|break|pullback|retest|rejection|engulfing|pin\s?bar|hammer|doji|structure|swing|high|low)\b/i;

/** Kontekst: timeframe ili eksplicitna akcija/smer. */
const TITLE_CONTEXT =
  /\b(\d+\s*(m|h|min|d|hour|day|minute)s?|[1-4]h|daily|weekly|\d{1,2}\s*:\s*\d{1,2}|long|short|buy|sell|continuation|reversal|close|confirm\w*|reject\w*)\b/i;

export function validateStrategyTitle(title: string): TitleCheck {
  const text = String(title || '').trim();

  if (!text) {
    return { ok: false, message: 'Enter a strategy title — the setup is written from it.' };
  }

  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < MIN_TITLE_WORDS) {
    return {
      ok: false,
      message:
        `The title is too short (${words.length} word${words.length === 1 ? '' : 's'}). ` +
        'A one-word title does not say what to trade, so the setup ends up contradictory. ' +
        'Add context, e.g. "15m Support Breakout and Close" instead of "Breakout".',
    };
  }

  if (!TITLE_SUBJECT.test(text)) {
    return {
      ok: false,
      message:
        'The title does not name what the setup trades. Mention the level or pattern, e.g. ' +
        '"5m Trend Pullback to Zone", "15m Support Breakout and Close".',
    };
  }

  if (!TITLE_CONTEXT.test(text)) {
    return {
      ok: false,
      message:
        'The title has no context. Add a timeframe or the action, e.g. ' +
        '"15m Support Breakout and Close", "5m Zone Rejection".',
    };
  }

  return { ok: true };
}

/** Naslovi po stilu — deterministički fallback ako LLM nije dostupan. */
const FALLBACK_TITLES: Record<TradingStyle, string> = {
  scalping: 'Scalping — fast rejection entries',
  day_trading: 'Day Trading — confirmed PA setups',
  s_and_r: 'Support & Resistance — level rejections',
  s_and_d: 'Supply & Demand — zone reactions',
  combined: 'Combined — multi-level confluence',
  swing: 'Swing — trend-aligned continuations',
};

/** Ljudski naziv stila za prompt. */
const STYLE_LABEL: Record<TradingStyle, string> = {
  scalping: 'SCALPING',
  day_trading: 'DAY TRADING',
  s_and_r: 'SUPPORT & RESISTANCE (mean-reversion)',
  s_and_d: 'SUPPLY & DEMAND (mean-reversion)',
  combined: 'COMBINED (all levels equally)',
  swing: 'SWING',
};

/** Procenat troška u R za čitanje u tekstu (0.25 → "25%"). */
function costPercent(maxCostR: number): string {
  return `${Math.round(maxCostR * 100)}%`;
}

/**
 * Setup šablon izveden iz KLJUČNIH REČI naslova.
 *
 * Bez LLM-a korisnik i dalje mora da dobije upotrebljivu strategiju, ne settings-summary.
 * Zato naslov ("5m Trend Pullback to Zone") bira jedan od gotovih setup-a, a parametri
 * (trend, izlaz, sesije) dolaze iz profila stila.
 */
interface SetupTemplate {
  context: string;
  watch: string;
  trigger: string;
  entry: string;
  stop: string;
  onlyIf?: string[];
}

/** Prepoznaj tip setup-a iz naslova (redosled je bitan — specifičnije prvo). */
function detectSetupKind(title: string): 'pullback' | 'breakout' | 'reversal' | 'range' | 'continuation' | 'zone' {
  const t = title.toLowerCase();
  if (/\b(pull\s?back|retrace|dip)\b/.test(t)) return 'pullback';
  if (/\b(break\s?out|breakout|break of structure|bos)\b/.test(t)) return 'breakout';
  if (/\b(reversal|revers|turn(ing)?|exhaustion)\b/.test(t)) return 'reversal';
  if (/\b(range|ranging|channel|sideways|mean.?reversion)\b/.test(t)) return 'range';
  if (/\b(continuation|continuation move|trend)\b/.test(t)) return 'continuation';
  if (/\b(zone|supply|demand|support|resistance|level|s\/r)\b/.test(t)) return 'zone';
  return 'continuation';
}

/** Setup-i u formi CONTEXT / WATCH / TRIGGER / ENTRY / STOP (+ opcioni ONLY TRade IF). */
const SETUPS: Record<ReturnType<typeof detectSetupKind>, SetupTemplate> = {
  pullback: {
    context: 'a clear trend (price above EMA20 and EMA50 for longs, below for shorts)',
    watch: 'price pulls back against the trend into a zone or the EMA20 area',
    trigger:
      'a rejection candle at that area that closes back in the trend direction — bullish/bearish engulfing, hammer, pin bar or doji with rejection wick',
    entry: 'the next candle opens and holds in the trend direction (confirmed rejection)',
    stop: 'just beyond the trigger candle low (buy) or high (sell)',
  },
  breakout: {
    context: 'price consolidating under a clear resistance (or above a clear support)',
    watch: 'price compresses against the level and a full candle closes beyond it',
    trigger: 'a candle that CLOSES beyond the level — not just a wick through it',
    entry: 'the next candle opens back towards the level and holds beyond it (retest of the broken level)',
    stop: 'back inside the broken level, beyond the broken candle wick',
    onlyIf: ['the level was not already broken and rejected earlier in the session'],
  },
  reversal: {
    context: 'price has run into a supply/demand zone or a major support/resistance level',
    watch: 'the move into the level slows down and the prior candle shows exhaustion (long wick into the level)',
    trigger: 'a reversal candle that closes away from the level — engulfing, pin bar or hammer',
    entry: 'the next candle opens and holds away from the level',
    stop: 'beyond the rejection wick (below for buys, above for sells)',
  },
  range: {
    context: 'price is clearly ranging between a support and a resistance (flat EMA20/EMA50)',
    watch: 'price reaches the outer edge of the range',
    trigger: 'a rejection candle at the range edge that closes back inside the range',
    entry: 'the next candle opens back towards the middle of the range',
    stop: 'beyond the range edge wick',
  },
  continuation: {
    context: 'an established trend with price on the trend side of EMA20 and EMA50',
    watch: 'price keeps making higher lows (uptrend) or lower highs (downtrend)',
    trigger:
      'a trend candle that makes a new trend extreme and closes strongly in the trend direction — full-body close, or an engulfing of the previous candle',
    entry: 'the next candle opens in the trend direction',
    stop: 'beyond the last swing low (uptrend) or swing high (downtrend)',
  },
  zone: {
    context: 'price is in a demand or supply zone that has NOT been retested before',
    watch: 'price reacts at the zone edge',
    trigger:
      'a price-action candle from the zone that shows rejection — bullish/bearish engulfing, hammer, pin bar or doji with the wick into the zone',
    entry: 'after that candle closes, the next candle opens and confirms the rejection (holds away from the zone)',
    stop: 'below the price-action candle (buy) or above it (sell)',
    onlyIf: ['the zone is still unmitigated (price has not already traded through it)'],
  },
};

/**
 * Deterministički setup iz naslova — koristi se kada LLM nije dostupan ili vrati
 * neupotrebljiv odgovor. Nikad prazno, nikad settings-summary.
 */
export function buildFallbackDescriptionFromTitle(title: string, style?: string): string {
  const p = getStyleProfile(style || 'combined');
  const safeTitle = String(title || '').trim() || 'Price action setup';
  const setup = SETUPS[detectSetupKind(safeTitle)];

  const lines = [
    safeTitle,
    '',
    `CONTEXT: ${setup.context}.`,
    `WATCH: ${setup.watch}.`,
    `TRIGGER: ${setup.trigger}.`,
    `ENTRY: ${setup.entry}.`,
    `STOP: ${setup.stop}.`,
    `TARGET: 1R to the next opposing level (the engine enforces the exact R:R).`,
  ];

  if (setup.onlyIf && setup.onlyIf.length > 0) {
    lines.push(`ONLY TRADE IF: ${setup.onlyIf.join('; ')}.`);
  }

  // Izlaz i sesije iz profila stila — jedine stvari koje dolaze iz konfiguracije, i to
  // kao kratka rečenica (ne kao lista pravila koja množe uslove).
  const exit =
    p.exitMode === 'full_1r'
      ? 'Close 100% at 1R.'
      : 'At 1R take 50% and move the stop to breakeven.';
  const sessions =
    p.sessions.length > 0
      ? ` Trade only in ${p.sessions.map((id) => TRADING_SESSIONS.find((s) => s.id === id)?.label || id).join(' + ')}.`
      : '';
  lines.push(`${exit}${sessions}`);

  return lines.join('\n');
}

/**
 * Deterministički opis iz STILA (kompatibilnost za pozivaoce koji nemaju naslov).
 * @deprecated Koristi `buildFallbackDescriptionFromTitle` — opis zavisi od naslova.
 */
export function buildFallbackDescription(style: string, timeframe?: string): string {
  return buildFallbackDescriptionFromTitle(FALLBACK_TITLES[normalizeStyle(style)], style);
}

/**
 * System prompt za LLM.
 *
 * Uloga je promenjena: LLM više NE prepisuje konfiguraciju sistema, nego piše SETUP za
 * naslov koji je korisnik uneo. Dva ograničenja su presudna:
 *  - samo ono što engine vidi (sveće, EMA, RSI, trend, S/R, zone) — bez volume/news;
 *  - minimalan broj uslova, jer svaki uslov je veto i smanjuje broj ulaza.
 */
export function buildDraftSystemPrompt(): string {
  return `You are a price-action trading strategist. You write ONE concrete trade setup.

The user gives a strategy TITLE. You write the DESCRIPTION: the exact setup that title
names — what to watch, the trigger candle, where to enter, where the stop goes.

## HARD RULES
- Describe a SETUP, not settings. NEVER write about risk %, R:R values, ATR multiples,
  spread limits or cost limits — the engine already enforces those and repeating them
  adds nothing a reviewer can check on the chart.
- KEEP IT SIMPLE. The description is read as APPROVE/REJECT criteria, and EVERY condition
  is a veto that kills trades. Use AT MOST 3 conditions in total. Fewer is better.
- Do NOT chain extra confluence (no "also wait for...", "additionally...", "only if the
  higher timeframe also...").
- Do NOT add indicators that are not visible to the engine: no volume, no news, no
  order-flow, no funding, no custom oscillators.
- Name the trigger CANDLE precisely (bullish/bearish engulfing, hammer, pin bar, doji,
  rejection wick, close above/below a level). "Clear signal" is not acceptable.
- Never promise profit, win rate or direction of the market.

## OUTPUT FORMAT (plain text, one item per line, no markdown)
CONTEXT: <which trend / regime or level this setup needs>
WATCH: <what price must do first>
TRIGGER: <the exact candle/close that starts the trade>
ENTRY: <where the order goes>
STOP: <where the stop goes — structure, relative to the trigger candle>
TARGET: <where the target comes from>
ONLY TRADE IF: <0-2 short conditions, optional>

Respond with JSON only: {"description": string}`;
}

/**
 * User prompt: NASLOV je izvor strategije.
 *
 * Šta engine vidi se navodi eksplicitno, da LLM ne piše pravila koja niko ne proverava.
 * Brojevi iz profila stila idu samo kao "vec je obezbedjeno" — nikad kao sadržaj opisa.
 */
export function buildDraftUserPrompt(input: StrategyDraftInput, pairs: string[]): string {
  const style = normalizeStyle(input.style);
  const p = getStyleProfile(style);
  const preset = getStylePreset(style);
  const tf = input.timeframe || preset.timeframe;
  const rr = input.riskRewardRatio && input.riskRewardRatio > 0 ? input.riskRewardRatio : p.baseRR;
  const sessions =
    p.sessions.length > 0
      ? p.sessions.map((id) => TRADING_SESSIONS.find((s) => s.id === id)?.label || id).join(' + ')
      : 'all sessions';

  const trendHint = p.allowCounterTrend
    ? 'counter-trend entries from a level are allowed for this style'
    : p.trendMode === 'strict'
      ? 'this style requires the trend to be confirmed in the trade direction'
      : 'the trend must not be against the trade';

  return `## STRATEGY TITLE (the strategy to write)
"${String(input.title || '').trim()}"

Read the title as the trader's intent. Write the setup it describes — not a generic
strategy and not a summary of the engine settings.

## WHAT THE ENGINE CAN SEE (never refer to anything else)
- The last closed candles (open, high, low, close)
- EMA20 and EMA50
- RSI14
- Trend on the trading timeframe
- Support and resistance levels
- Supply and demand zones, and the strategy's own entry zones
- ATR, current spread

## FACTS ABOUT THIS STRATEGY (context only — do NOT describe these as rules)
- Timeframe: ${tf}
- Style: ${STYLE_LABEL[style]} — ${trendHint}
- Sessions: ${sessions}
- Instruments: ${pairs.length > 0 ? pairs.join(', ') : 'not specified'}
- The engine already enforces: R:R 1:${rr}, stop capped at ${p.slCapAtr}×ATR, stop at least
  ${p.minSlSpreadMult}× the spread, cost under ${costPercent(p.maxCostR)} of the risk.

## REMEMBER
Few conditions, one clear trigger. The reviewer must be able to look at the last candles
and answer "is this the setup or not" in one glance.

Return JSON: {"description": "..."}`;
}


/**
 * Minimalna dužina upotrebljivog setup-a (kratko je cilj, ne nedostatak).
 */
const MIN_DESCRIPTION_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 2000;

/** Sekcije koje dokazuju da je tekst SETUP, a ne settings-summary. */
const REQUIRED_SECTIONS = ['TRIGGER', 'ENTRY', 'STOP'];

/**
 * Konkretan trigger mora da imenuje sveću/pattern ili close nivo.
 * „Clear signal"/„strong momentum" nije proverljivo na grafiku.
 */
const CONCRETE_TRIGGER =
  /\b(engulfing|hammer|pin\s?bar|doji|rejection|close[sd]?\s+(above|below|beyond|back)|wick|inside\s?bar)\b/i;

/**
 * Fraze koje LANČAJU uslove. Svaka dodatna je veto i smanjuje broj ulaza — cilj je
 * prost setup, ne „sve mora da se poklopi".
 */
const CONDITION_STACKING = /\b(additionally|in addition to|also wait|must also|and also)\b/i;

/**
 * Settings-summary marker: brojevi koje engine već sprovodi. Ako dominiraju, LLM je
 * opet prepisao konfiguraciju umesto da napiše setup.
 */
const SETTINGS_NUMBERS = /(\d+(\.\d+)?\s*[×x]\s*(atr|spread)|\b\d{1,2}\s*%\s*(of\s*)?(the\s*)?risk|R:R\s*1:|\b1\s*:\s*\d+(\.\d+)?)/gi;

/** Odbij opise koji su u suštini prepis profila stila. */
function looksLikeSettingsSummary(description: string): boolean {
  const matches = description.match(SETTINGS_NUMBERS) || [];
  if (matches.length === 0) return false;
  // Ako ima 2+ takva broja a nema ozbiljnog setup-a, to je settings summary.
  const hasSetupShape = countSections(description) >= 3;
  return matches.length >= 2 && !hasSetupShape;
}

function countSections(description: string): number {
  const upper = description.toUpperCase();
  return REQUIRED_SECTIONS.filter((s) => new RegExp(`(^|\\n)\\s*${s}\\s*:`, 'i').test(upper)).length;
}

/**
 * Parse and validate the LLM answer.
 *
 * Opis je HARD REJECTION CRITERIA, pa mora biti konkretan setup: imenovan trigger,
 * ulaz, stop. Vraća `{ ok: false, reason }` da bi pozivalac mogao da loguje ZAŠTO je
 * pao na fallback (nema više ćutanja).
 */
export function validateDraftDescription(description: string): { ok: boolean; reason?: string } {
  const text = String(description || '').trim();
  if (text.length < MIN_DESCRIPTION_LENGTH) {
    return { ok: false, reason: `description too short (${text.length} chars)` };
  }

  const sections = countSections(text);
  if (sections < 3) {
    return { ok: false, reason: `setup sections missing (found ${sections}/3: ${REQUIRED_SECTIONS.join(', ')})` };
  }

  if (!CONCRETE_TRIGGER.test(text)) {
    return { ok: false, reason: 'trigger is not a concrete candle/close pattern' };
  }

  if (CONDITION_STACKING.test(text)) {
    return { ok: false, reason: 'conditions are stacked (too many vets limit entries)' };
  }

  if (looksLikeSettingsSummary(text)) {
    return { ok: false, reason: 'looks like a settings summary, not a setup' };
  }

  return { ok: true };
}

export function parseDraftResponse(
  raw: string,
  input: StrategyDraftInput,
  pairs: string[]
): StrategyDraft {
  const title = String(input.title || '').trim() || FALLBACK_TITLES[normalizeStyle(input.style)];
  const fallback: StrategyDraft = {
    // Naslov korisnika se NIKAD ne menja — menjao bi nameru koju je uneo.
    title,
    description: buildFallbackDescriptionFromTitle(title, input.style),
  };

  try {
    let json = String(raw || '').trim();
    const fenced = json.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (fenced) json = fenced[1].trim();
    const start = json.indexOf('{');
    const end = json.lastIndexOf('}');
    if (start === -1 || end === -1) return fallback;
    const parsed = JSON.parse(json.slice(start, end + 1));

    const description = typeof parsed?.description === 'string' ? parsed.description.trim() : '';
    const check = validateDraftDescription(description);
    if (!check.ok) return fallback;

    return {
      title,
      description: description.slice(0, MAX_DESCRIPTION_LENGTH),
    };
  } catch {
    return fallback;
  }
}

/**
 * Napravi draft: LLM ako je konfigurisan, inače deterministički setup iz naslova.
 *
 * Nikad ne baca — strategija se može kreirati i bez AI ključa. `fallbackReason` se vraća
 * pozivaocu da se vidi ZAŠTO je AI odbijen (ranije je pad validacije bio nevidljiv).
 */
export async function generateStrategyDraft(
  strapi: any,
  userId: number,
  input: StrategyDraftInput,
  pairs: string[],
  callLLM: (config: { provider: string; apiKey: string }, system: string, user: string) => Promise<string>
): Promise<StrategyDraft & { source: 'ai' | 'fallback'; fallbackReason?: string }> {
  const style = normalizeStyle(input.style);
  const title = String(input.title || '').trim() || FALLBACK_TITLES[style];

  // Prekratak/nepotpun naslov ne sme ni da stigne do LLM-a: bez namere u naslovu LLM
  // spoji dva suprotna setup-a i opis postane kontradiktoran (vidi validateStrategyTitle).
  const titleCheck = validateStrategyTitle(title);
  if (!titleCheck.ok) {
    return {
      title,
      description: buildFallbackDescriptionFromTitle(title, style),
      source: 'fallback',
      fallbackReason: titleCheck.message,
    };
  }

  const fallback: StrategyDraft = {
    title,
    description: buildFallbackDescriptionFromTitle(title, style),
  };

  try {
    const { getUserAiConfig } = await import('../api/agent/services/agent.js');
    const aiConfig = await getUserAiConfig(strapi, userId);
    if (!aiConfig?.apiKey) {
      return { ...fallback, source: 'fallback', fallbackReason: 'no AI key configured' };
    }

    const raw = await callLLM(aiConfig, buildDraftSystemPrompt(), buildDraftUserPrompt(input, pairs));

    // Validacija sa razlogom — da se u logu vidi zašto je LLM tekst odbijen.
    let description = '';
    try {
      let json = String(raw || '').trim();
      const fenced = json.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (fenced) json = fenced[1].trim();
      const start = json.indexOf('{');
      const end = json.lastIndexOf('}');
      if (start !== -1 && end !== -1) {
        const parsed = JSON.parse(json.slice(start, end + 1));
        if (typeof parsed?.description === 'string') description = parsed.description.trim();
      }
    } catch {
      /* handled below as an empty description */
    }

    const check = validateDraftDescription(description);
    if (!check.ok) {
      strapi?.log?.warn?.(
        `[StrategyDraft] LLM draft rejected for "${title}": ${check.reason} — using title-based setup.`,
      );
      return { ...fallback, source: 'fallback', fallbackReason: check.reason };
    }

    return { title, description: description.slice(0, MAX_DESCRIPTION_LENGTH), source: 'ai' };
  } catch (err: any) {
    strapi?.log?.warn?.(`[StrategyDraft] LLM unavailable, using title-based setup: ${err?.message}`);
    return { ...fallback, source: 'fallback', fallbackReason: err?.message || 'LLM error' };
  }
}

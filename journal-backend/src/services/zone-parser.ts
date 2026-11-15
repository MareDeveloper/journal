/**
 * Zone Parser Service
 *
 * Parsira aktivne zone (entry/exit cene) iz korisnikovog trading plana.
 * Ove zone se koriste u Price Engine-u za Fazu 1 filtriranja:
 * "Da li je cena u aktivnoj zoni?"
 *
 * Podržani formati zone u strategiji:
 *   - Strukturirana polja: entry_zone_min, entry_zone_max, pairs, timeframe
 *   - Slobodan tekst u opisu: "entry: 1.1050-1.1060", "entry zone: 1.1045 - 1.1055"
 *
 * Ovo je čista TypeScript logika — nema spoljnih zavisnosti.
 *
 * IZUZETAK: `style-profile` (normalizacija stila). Taj modul je takođe bez
 * spoljnih zavisnosti i jedini je izvor istine za `TradingStyle`, pa se stil
 * normalizuje pri KREIRANJU zone umesto da engine kasnije tiho padne na default.
 */

import { normalizeStyle, describeStyleResolution } from './style-profile';

// ================================================
// TIPOVI
// ================================================

/**
 * Koliko strogo se primenjuje trend-following (per-strategy).
 * Namerno lokalno definisan (identičan `TrendMode`-u iz node-decision.ts) da
 * zone-parser ostane bez zavisnosti na engine module.
 */
export type TrendMode = 'strict' | 'soft' | 'off';

/**
 * Jedna aktivna zona za pracenje.
 * Ovo je "rasparsirana" strategija — jedna strategija može generisati više zona
 * (ako ima više pair-ova ili više entry zona u opisu).
 */
export interface ActiveZone {
  /** ID korisnika kome zona pripada */
  userId: number;
  /** ID strategije (iz trading plana) */
  strategyId: string;
  /** Naziv strategije */
  strategyName: string;
  /** Opis strategije (korisnikove instrukcije, candle patterns, pravila) */
  strategyDescription?: string;
  /** Trading stil strategije (korisnik bira, LLM ne pogađa) */
  style?: 'swing' | 'day_trading' | 'scalping' | 's_and_r' | 's_and_d' | 'combined';
  /** Trading par (npr. "EUR/USD") */
  pair: string;
  /** Capital.com epic (npr. "EURUSD") */
  epic: string;
  /** Donja granica entry zone (cena) — uvek support */
  entryZoneMin: number;
  /** Gornja granica entry zone (cena) — uvek resistance */
  entryZoneMax: number;
  /** Smer zone: BUY ako je korisnik uneo from < to (rastući), SELL ako je from > to (silazni) */
  zoneDirection: 'BUY' | 'SELL';
  /** Vremenski okvir (npr. "15m", "1H", "4H") */
  timeframe: string;
  /** Okruženje — demo ili real */
  environment: 'demo' | 'real';
  /** Da li se trade automatski izvršava kada LLM potvrdi */
  autoExecute: boolean;
  /** Procenat rizika za ovu strategiju (1.0 = 1%) */
  riskPercent: number;
  /** Da li je zona aktivna */
  active: boolean;
  /**
   * Ručno postavljen Risk:Reward ratio od strane korisnika u strategiji.
   * Ako je 0 ili undefined → Price Engine će dinamički izračunati RR
   * na osnovu LLM analize (confidence, candle wick, ATR).
   * Ako je postavljen (npr. 3.0 = 1:3) → koristi se bez AI kalkulacije.
   */
  riskRewardRatio?: number;
  /**
   * Izvor RR vrednosti — za audit/debug svrhe.
   * 'manual' = korisnik postavio u strategiji
   * 'ai_dynamic' = PE izračunao iz LLM podataka
   * 'default' = fallback na 1:2
   */
  rrSource?: 'manual' | 'ai_dynamic' | 'default';
  /**
   * Rezultat AI zone validacije (Phase 0).
   * Postavlja se nakon LLM analize zone.
   */
  aiRating?: 'A' | 'B' | 'C';
  /** Vreme (ms) kada je zona poslednji put analizirana od strane LLM-a */
  aiLastAnalyzed?: number;
  /** Pouzdanost zone (0-100) od strane LLM-a */
  confidenceScore?: number;
  /** Da li je auto-trade uključen za ovu strategiju (samo jedna može biti aktivna) */
  autoTradeEnabled?: boolean;
  /** Da li je partial TP + SL-to-breakeven uključen za ovu strategiju (default true) */
  partialTpEnabled?: boolean;
  /** Da li je korisnik EKSPLICITNO postavio partial TP u formi (vidi TradeManager). */
  partialTpExplicit?: boolean;
  /** Per-strategy: odbij ako actualRR < riskRewardRatio (strogi minimum RR). */
  enforceTargetRR?: boolean;
  /**
   * Per-strategy: koliko strogo se primenjuje trend-following.
   * 'strict' | 'soft' | 'off' — vidi `TrendMode` u node-decision.ts.
   * Viši timeframe NIKADA ne odbija (kontekst je za zone) — samo snizava confidence.
   */
  trendMode?: TrendMode;
  /**
   * @deprecated Koristi `trendMode`. Zadržano radi kompatibilnosti sa postojećim
   * strategijama: `true` (bez `trendMode`) se tumači kao 'soft'.
   */
  trendFollowingOnly?: boolean;
  /** Per-strategy: zahtevaj confirmation candle pre ulaska. */
  requireConfirmationCandle?: boolean;
  /** Per-strategy: odbij ulaz kada tržište rangira / je choppy. */
  avoidRangingMarket?: boolean;
  /** Trading sessioni (UTC) tokom kojih je strategija NEAKTIVNA (soft gate). */
  inactiveSessions?: string[];
}

/**
 * Strategija iz trading plana (onako kako dolazi iz baze).
 */
export interface StrategyRaw {
  id: string;
  title: string;
  description?: string;
  tagIds?: string[];
  active?: boolean;
  /** Trading style — korisnik bira, LLM ne pogađa */
  style?: 'swing' | 'day_trading' | 'scalping' | 's_and_r' | 's_and_d' | 'combined';

  // Nova strukturirana polja (opciona — može biti u opisu ili strukturirano)
  pairs?: string[];
  entryZoneMin?: number;
  entryZoneMax?: number;
  timeframe?: string;
  environment?: 'demo' | 'real';
  autoExecute?: boolean;
  riskPercent?: number;
  /**
   * Opcioni Risk:Reward ratio koji korisnik može postaviti u strategiji.
   * Ako je 0 ili undefined → Price Engine dinamički računa RR.
   * Ako je postavljen (npr. 2.5) → koristi se fiksno.
   * Primeri: 2.0 = 1:2, 3.0 = 1:3, 1.5 = 1:1.5
   */
  riskRewardRatio?: number;
  /**
   * Višestruke zone — zamena za entryZoneMin/entryZoneMax.
   * Svaka zona ima min i max (redosled određuje smer: min<max = BUY, min>max = SELL).
   */
  zones?: { min: number; max: number }[];
  /**
   * Da li AI može automatski da ažurira zone kada pronađe bolje nivoe.
   * Korisnik mora eksplicitno da uključi (opt-in).
   */
  autoUpdateZones?: boolean;
  /**
   * Da li je auto-trade uključen za ovu strategiju.
   * Samo jedna strategija može imati ovo uključeno istovremeno.
   */
  autoTradeEnabled?: boolean;
  /**
   * Da li je partial TP + SL-to-breakeven uključen za ovu strategiju.
   * Kada je `true` (default): pri prvom targetu (1R) zatvara se 50% pozicije
   * i SL se pomera na entry (breakeven). Preostalih 50% ide ka glavnom TP-u.
   * Korisnik samo uključi/isključi; backend koristi fiksne vrednosti (50% @ 1R, SL→BE).
   */
  partialTpEnabled?: boolean;
  /** Da li je korisnik EKSPLICITNO postavio partial TP u formi (vidi TradeManager). */
  partialTpExplicit?: boolean;
  /**
   * Per-strategy opt-in: ako je true, trejd se odbija ukoliko actual RR padne
   * ispod `riskRewardRatio` (strogi "no exceptions" minimum RR).
   */
  enforceTargetRR?: boolean;
  /**
   * Per-strategy: koliko strogo se primenjuje trend-following (trading timeframe).
   * 'strict' | 'soft' | 'off'. Viši timeframe ne odbija ulaz — samo snizava confidence.
   */
  trendMode?: TrendMode;
  /**
   * @deprecated Koristi `trendMode`. `true` bez `trendMode` = 'soft'.
   */
  trendFollowingOnly?: boolean;
  /**
   * Per-strategy opt-in: zahtevaj confirmation candle. Ulaz se dozvoljava samo
   * ako se poslednja sveća zatvorila u smeru trejda i iznad/ispod prethodne.
   */
  requireConfirmationCandle?: boolean;
  /**
   * Per-strategy opt-in: odbij ulaz kada tržište rangira / je choppy
   * (EMA20/50 blizu = flat, ili česte promene smera = whipsaw).
   */
  avoidRangingMarket?: boolean;
  /** Trading sessioni (UTC) tokom kojih je strategija NEAKTIVNA (soft gate). */
  inactiveSessions?: string[];
  /**
   * Rezultat AI analize zona (Phase 0) — keširan da ne pozivamo LLM opet.
   * Popunjava se nakon što LLM validira zone.
   */
  aiZoneAnalysis?: {
    /** Timestamp (ms) kada je analiza urađena */
    lastAnalyzed: number;
    /** Ukupna ocena svih zona (0-100) */
    overallScore: number;
    /** Analiza pojedinačnih zona */
    zones: {
      min: number;
      max: number;
      /** Ocena: A = savršeno, B = blizu, C = loše */
      rating: 'A' | 'B' | 'C';
      /** Da li je zona usklađena sa stvarnim tržišnim nivoima */
      aligned: boolean;
      /** Predlog nove donje granice (opciono) */
      suggestedMin?: number;
      /** Predlog nove gornje granice (opciono) */
      suggestedMax?: number;
      /** Objašnjenje zašto je zona dobra/loša */
      reasoning: string;
    }[];
    /** Detektovani stil trgovanja iz opisa strategije */
    styleDetected: 'swing' | 'day_trading' | 'scalping' | 's_and_r' | 's_and_d' | 'combined' | 'unknown';
    /** Kratak sažetak analize */
    summary: string;
  };
}

/**
 * Trading plan (onako kako dolazi iz baze).
 */
export interface TradingPlanRaw {
  strategies?: StrategyRaw[];
}

/**
 * Rezultat parsiranja — sve zone za jednog korisnika.
 */
/**
 * Rezultat parsiranja trading plana.
 *
 * `warnings` su NETERMINALNE informacije za dijagnostiku konfiguracije — najvažnije:
 *   - strategija bez eksplicitnih zona (Price Engine je NE prati; samo Auto-Trader radi
 *     na dinamičkim zonama), i
 *   - strategija bez zona kod koje je zona ipak izvučena iz TEKSTA opisa (fantomska zona).
 */
export interface ZoneParseResult {
  zones: ActiveZone[];
  errors: string[];
  warnings: string[];
}

/**
 * Mapa epica — konvertuje pair name u Capital.com epic.
 */
// Mapa za posebne slucajeve gde se epic NE dobija prostim uklanjanjem slash-a
// (npr. XAU/USD -> GOLD, XAG/USD -> SILVER)
const SPECIAL_PAIR_TO_EPIC: Record<string, string> = {
  'XAU/USD': 'GOLD',
  'XAG/USD': 'SILVER',
  'GOLD': 'GOLD',
  'SILVER': 'SILVER',
};

// Mapa full names (npr. "BITCOIN/USD", "ETHEREUM/USD") u standardne ticker formate.
// Ovo pokriva slučaj kada korisnik u Settings ručno ukuca "Bitcoin/USD" umesto "BTC/USD".
// Samo standardni ticker formati (BTC/USD, ETH/USD, itd.) se prosleđuju dalje;
// Capital.com API i WebSocket prepoznaju samo ticker formate, ne full names.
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

// ================================================
// GLAVNI PARSER
// ================================================

/**
 * Parsira trading plan i vraća sve aktivne zone za jednog korisnika.
 *
 * @param userOrId — User objekat ili ID korisnika (ako je objekat, povlači globalna podešavanja)
 * @param tradingPlan — TradingPlanRaw objekat iz baze
 * @param defaultEnvironment — podrazumevano okruženje ("demo" ili "real")
 * @returns ZoneParseResult sa zonama i greškama
 */
export function parseTradingPlan(
  userOrId: any,
  tradingPlan: TradingPlanRaw | null | undefined,
  defaultEnvironment: 'demo' | 'real' = 'demo'
): ZoneParseResult {
  const result: ZoneParseResult = {
    zones: [],
    errors: [],
    warnings: [],
  };

  // Odredi userId — može biti broj ili user objekat
  const userId = typeof userOrId === 'number' ? userOrId : (userOrId?.id || 0);
  const userObj = typeof userOrId === 'object' ? userOrId : null;

  // Globalna podešavanja sa user profila (važe za SVE strategije)
  // Ovo su vrednosti koje korisnik podešava u Settings strani
  const globalPairs: string[] = userObj?.ai_monitor_pairs || [];
  const globalTimeframe: string = userObj?.ai_monitor_timeframe || '15m';
  // Risk % iz Trading Settings. Polje se zove `ai_trader_risk_percent` (vidi
  // user schema + user-settings controller). Ranije je ovde čitano `risk_percent`,
  // polje koje NE postoji — pa je globalRiskPercent uvek padao na 1.0 i gasio
  // korisnički podešen rizik (npr. 0.5% se izvršavalo kao 1%).
  const globalRiskPercent: number =
    typeof userObj?.ai_trader_risk_percent === 'number' && userObj.ai_trader_risk_percent > 0
      ? userObj.ai_trader_risk_percent
      : 1.0;
  // autoExecute se sada kontroliše preko posebnog toggle-a u Trading Settings:
  // userObj?.ai_monitor_auto_execute — ako true, PE izvršava odmah bez čekanja
  // ako false, PE samo šalje notifikaciju, korisnik mora ručno da izvrši
  const globalAutoExecute: boolean = userObj?.ai_monitor_auto_execute !== false;

  if (!tradingPlan || !tradingPlan.strategies || tradingPlan.strategies.length === 0) {
    // User has no strategies — no zones to monitor.
    // Global pairs alone (without a strategy with an entry zone) are not sufficient.
    return result;
  }

  for (const strategy of tradingPlan.strategies) {
    if (!strategy) continue;
    if (strategy.active === false) continue;
    if (!strategy.title && !strategy.description) continue;

    try {
      const strategyZones = parseStrategy(strategy, userId, defaultEnvironment, {
        globalPairs,
        globalTimeframe,
        globalRiskPercent,
        globalAutoExecute,
      }, result.warnings);
      result.zones.push(...strategyZones);
    } catch (err: any) {
      result.errors.push(`Strategija "${strategy.title || strategy.id}": ${err.message}`);
    }
  }

  return result;
}

/**
 * Globalna podešavanja koja se povlače sa user profila.
 * Ovo su vrednosti koje korisnik podešava u Settings strani:
 *   - ai_monitor_pairs (parovi za monitoring)
 *   - ai_monitor_timeframe (vremenski okvir)
 *   - ai_trader_risk_percent (procenat rizika)
 *   - ai_monitor_auto_execute (auto execute toggle)
 */
interface GlobalSettings {
  globalPairs: string[];
  globalTimeframe: string;
  globalRiskPercent: number;
  globalAutoExecute: boolean;
}

/**
 * Parsira jednu strategiju u jednu ili više zona.
 *
 * Jedna strategija može imati više pair-ova (npr. ["EUR/USD", "GBP/USD"]),
 * što znači da kreiramo jednu zonu po paru.
 *
 * Ako strategija nema eksplicitno definisane pair-ove, timeframe ili risk,
 * koriste se globalne vrednosti sa user Settings profila.
 */
function parseStrategy(
  strategy: StrategyRaw,
  userId: number,
  defaultEnvironment: 'demo' | 'real',
  globalSettings?: GlobalSettings,
  warnings?: string[]
): ActiveZone[] {
  const zones: ActiveZone[] = [];
  const strategyId = strategy.id || '';
  const strategyName = strategy.title || 'Untitled Strategy';
  const strategyDescriptionRaw = strategy.description || '';

  // ====================================
  // 0. STIL — normalizuj JEDNOM, pri kreiranju zone
  // ====================================
  // Zone nose stil koji engine kasnije koristi za SVA pravilo po stilu (SL cap,
  // maxCostR, RR enforcement, sesijski prozor). Ako u strategiji stoji nešto što
  // nije poznat stil (npr. "scalp", "scalping ", sa navodnicima, ili prazno),
  // `normalizeStyle` tiho padne na `day_trading` — i korisnik koji je izabrao
  // scalping dobija day_trading pravila (maxCostR 15% umesto 25%, SL cap 2.5×
  // umesto 2.0×) a log prikazuje "day_trading".
  //
  // Zato: normalizujemo vrednost OVDE (zona više nikad ne nosi nestandardan string)
  // i prijavljujemo warning da pogrešan stil bude VIDLJIV u dijagnostici.
  const styleIssue = describeStyleResolution(strategy.style, `Strategy "${strategyName}"`);
  if (styleIssue) warnings?.push(styleIssue);
  const resolvedStyle = strategy.style ? normalizeStyle(strategy.style) : undefined;

  // ====================================
  // 1. Izvuci entry zone (strukturirana polja IMU prioritet)
  // ====================================
  // Prioritet: zones[] (novi format) > entryZoneMin/entryZoneMax (stari format) > opis
  // Podržava višestruke zone u nizu — svaka će kreirati poseban ActiveZone

  interface RawZone { min: number; max: number }
  let rawZones: RawZone[] = [];

  if (strategy.zones && strategy.zones.length > 0) {
    // Novi format: strategy.zones = [{ min, max }, ...]
    // Filtriraj samo validne zone (min i max su brojevi i različiti)
    rawZones = strategy.zones.filter((z): z is RawZone =>
      typeof z.min === 'number' && typeof z.max === 'number' &&
      !isNaN(z.min) && !isNaN(z.max) && z.min !== z.max
    );
  } else if (strategy.entryZoneMin !== undefined && strategy.entryZoneMax !== undefined) {
    // Stari format: entryZoneMin/entryZoneMax — tretiraj kao jednu zonu
    rawZones = [{ min: strategy.entryZoneMin, max: strategy.entryZoneMax }];
  } else {
    // Probaj iz opisa
    const parsedFromDesc = parseZoneFromDescription(strategyDescriptionRaw);
    if (parsedFromDesc) {
      rawZones = [{ min: parsedFromDesc.rawMin, max: parsedFromDesc.rawMax }];
      warnings?.push(
        `Strategy "${strategyName}": no explicit entry zones — the Price Engine will use the zone parsed from the DESCRIPTION ` +
        `(${parsedFromDesc.rawMin}-${parsedFromDesc.rawMax}). Add entry zones in Plan & Rules to control this explicitly.`
      );
    }
  }

  // Ako ni posle svega nemamo zone, preskoči strategiju
  if (rawZones.length === 0) {
    warnings?.push(
      `Strategy "${strategyName}": no entry zones → the Price Engine does NOT monitor it. ` +
      `(Auto-Trade builds its own zones from the live market, so it can still trade this strategy.)`
    );
    return zones;
  }

  // ====================================
  // 2. Izvuci pair-ove
  // ====================================
  // Prioritet: strategija.pairs > globalSettings.globalPairs > opis
  let pairs: string[] = [];

  if (strategy.pairs && strategy.pairs.length > 0) {
    pairs = strategy.pairs;
  } else if (globalSettings?.globalPairs && globalSettings.globalPairs.length > 0) {
    // Fallback na globalne parove sa Settings strane
    pairs = globalSettings.globalPairs;
  } else {
    // Probaj da izvučeš par iz opisa
    const pairFromDesc = parsePairFromDescription(strategyDescriptionRaw);
    if (pairFromDesc) {
      pairs = [pairFromDesc];
    }
  }

  // Ako nema ni jednog para, preskoči
  if (pairs.length === 0) {
    warnings?.push(`Strategy "${strategyName}": no pairs could be resolved → skipped (no zones created).`);
    return zones;
  }

  // ====================================
  // 3. Izvuci timeframe
  // ====================================
  // Prioritet: strategija.timeframe > globalSettings.globalTimeframe > opis > default
  let timeframe = strategy.timeframe || globalSettings?.globalTimeframe || '15m';

  if (!strategy.timeframe && !globalSettings?.globalTimeframe) {
    const tfFromDesc = parseTimeframeFromDescription(strategyDescriptionRaw);
    if (tfFromDesc) {
      timeframe = tfFromDesc;
    }
  }

  // Validiraj timeframe
  try {
    const { CandleBuilder } = require('./candle-builder');
    CandleBuilder.parseTimeframe(timeframe);
  } catch {
    timeframe = '15m';
  }

  // ====================================
  // 4. Izvuci ostala polja
  // ====================================
  const environment = strategy.environment || defaultEnvironment;
  const autoExecute = strategy.autoExecute !== undefined ? strategy.autoExecute : (globalSettings?.globalAutoExecute ?? true);
  const riskPercent = strategy.riskPercent || globalSettings?.globalRiskPercent || 1.0;

  // Opcioni Risk:Reward ratio — ako je postavljen, PE ga koristi direktno
  // Ako je 0 ili undefined → PE dinamički računa
  const riskRewardRatio = strategy.riskRewardRatio && strategy.riskRewardRatio > 0
    ? strategy.riskRewardRatio
    : undefined;
  const rrSource: 'manual' | 'ai_dynamic' | 'default' = riskRewardRatio ? 'manual' : undefined;

  // ====================================
  // 5. Kreiraj zonu za svaki pair × svaku entry zonu
  // ====================================
  for (const pair of pairs) {
    const epic = resolveEpic(pair);
    if (!epic) {
      // Nepoznat pair — dodaj u greške ali nastavi sa sledećim
      continue;
    }

    for (const rawZone of rawZones) {
      // Odredi smer zone na osnovu redosleda koji je korisnik uneo
      const zoneDirection: 'BUY' | 'SELL' = rawZone.min < rawZone.max ? 'BUY' : 'SELL';

      // entryZoneMin uvek sadrzi donju vrednost (support), entryZoneMax gornju (resistance)
      const entryZoneMin = Math.min(rawZone.min, rawZone.max);
      const entryZoneMax = Math.max(rawZone.min, rawZone.max);

      zones.push({
        userId,
        strategyId,
        strategyName,
        strategyDescription: strategyDescriptionRaw || undefined,
        // Normalizovano pri kreiranju (vidi korak 0) — zona nikad ne nosi
        // nestandardan string koji bi engine tiho preveo u `day_trading`.
        style: resolvedStyle,
        pair: normalizePairName(pair),
        epic,
        entryZoneMin,
        entryZoneMax,
        zoneDirection,
        timeframe,
        environment,
        autoExecute,
        riskPercent,
        active: true,
        autoTradeEnabled: strategy.autoTradeEnabled === true,
        // NEDEFINISANO ostaje undefined (profil stila odlučuje), a samo eksplicitno
        // `false` ga isključuje. Ranije je `!== false` pretvaralo 'nije postavljeno'
        // u `true`, pa je partial TP + BE radio i kad ga strategija nije tražila.
        partialTpEnabled: strategy.partialTpEnabled === false ? false : undefined,
        partialTpExplicit: strategy.partialTpExplicit === true,
        // Per-strategy trade-quality gates (opt-in)
        enforceTargetRR: strategy.enforceTargetRR === true,
        trendMode: strategy.trendMode,
        trendFollowingOnly: strategy.trendFollowingOnly === true,
        requireConfirmationCandle: strategy.requireConfirmationCandle === true,
        avoidRangingMarket: strategy.avoidRangingMarket === true,
        inactiveSessions: strategy.inactiveSessions,
        // Ako je korisnik postavio RR u strategiji, prosledi ga u zonu
        ...(riskRewardRatio !== undefined ? { riskRewardRatio, rrSource } : {}),
      });
    }
  }

  return zones;
}

// ================================================
// PARSERI IZ SLOBODNOG TEKSTA (fallback)
// ================================================

/**
 * Parsira entry zonu iz opisa strategije.
 * Podržani formati:
 *   "entry: 1.1050-1.1060"
 *   "entry zone: 1.1045 - 1.1055"
 *   "zone: 1.1050-1.1060"
 *   "entry: 1.1050 – 1.1060" (en dash)
 *   "ulaz: 1.1050-1.1060" (srpski)
 *   "entry zone approx 1.1050-1.1060"
 */
function parseZoneFromDescription(description: string): { rawMin: number; rawMax: number } | null {
  // Regex: traži "entry" ili "zone" ili "ulaz" nakon čega sledi broj-broj
  const patterns = [
    /(?:entry|zone|ulaz)\s*(?:zone)?\s*:?\s*(\d+\.?\d*)\s*[-–]\s*(\d+\.?\d*)/i,
    /(?:entry|zone|ulaz)\s*(?:zone)?\s*:?\s*(\d+\.?\d*)\s*(?:do|to|–|-)\s*(\d+\.?\d*)/i,
    /zona\s*:?\s*(\d+\.?\d*)\s*[-–]\s*(\d+\.?\d*)/i,
    /(\d+\.?\d*)\s*[-–]\s*(\d+\.?\d*)\s*(?:entry|zone|zona)/i,
  ];

  for (const pattern of patterns) {
    const match = description.match(pattern);
    if (match) {
      const rawMin = parseFloat(match[1]);
      const rawMax = parseFloat(match[2]);

      if (!isNaN(rawMin) && !isNaN(rawMax) && rawMin > 0 && rawMax > 0) {
        // Vraćamo originalni redosled — zoneDirection se određuje u parseStrategy
        return { rawMin, rawMax };
      }
    }
  }

  return null;
}

/**
 * Parsira pair iz opisa strategije.
 * Podržani formati:
 *   "EUR/USD"
 *   "EURUSD"
 *   "euro/dollar"
 *   "XAU/USD" / "GOLD"
 */
function parsePairFromDescription(description: string): string | null {
  // Prvo probaj da nadjes standardni "XXX/YYY" format
  const pairRegex = /\b([A-Z]{3})\/([A-Z]{3})\b/i;
  const match = description.match(pairRegex);
  if (match) {
    return match[0].toUpperCase();
  }

  // Onda probaj epic format (6 karaktera, npr. EURUSD)
  const epicRegex = /\b([A-Z]{3}[A-Z]{3})\b/i;
  const epicMatch = description.match(epicRegex);
  if (epicMatch) {
    const epic = epicMatch[0].toUpperCase();
    // Konvertuj u pair format
    if (epic === 'GOLD') return 'XAU/USD';
    if (epic === 'SILVER') return 'XAG/USD';
    return epic.substring(0, 3) + '/' + epic.substring(3);
  }

  return null;
}

/**
 * Parsira timeframe iz opisa strategije.
 * Podržani formati:
 *   "15m", "15 min", "15 minute"
 *   "1H", "1h", "1 hour", "1h"
 *   "4H", "4h", "4 hour"
 *   "1D", "daily", "dnevni"
 */
function parseTimeframeFromDescription(description: string): string | null {
  const patterns = [
    /(\d+)\s*[mM]\b/,           // "15m"
    /(\d+)\s*(?:min|minute)/i,  // "15 min" ili "15 minute"
    /(\d+)\s*[hH]\b/,           // "1H" ili "4H"
    /(\d+)\s*(?:hour|h)/i,      // "1 hour" ili "4 hour"
    /(\d+)\s*[dD]\b/,           // "1D"
    /daily|dnevno|dnevni/i,     // "daily"
  ];

  for (const pattern of patterns) {
    const match = description.match(pattern);
    if (match) {
      const value = match[1] ? parseInt(match[1], 10) : 1;
      const text = match[0].toLowerCase();

      if (text.includes('d') || text.includes('daily') || text.includes('dnev')) {
        return `${value}D`;
      }
      if (text.includes('h') || text.includes('hour')) {
        return `${value}H`;
      }
      if (text.includes('m') || text.includes('min')) {
        return `${value}m`;
      }
    }
  }

  return null;
}

// ================================================
// POMOĆNE FUNKCIJE
// ================================================

/**
 * Konvertuj pair name u Capital.com epic.
 * Ovo je sinhrona (offline) verzija koja radi bez Capital API poziva.
 * Za preciznu EPIC rezoluciju, Price Engine koristi market-data.ts resolveEpic().
 *
 * Podržane konverzije:
 *   - Full names: "BITCOIN/USD" -> "BTCUSD" (preko FULLNAME_TO_TICKER mape)
 *   - Specijalni: "XAU/USD" -> "GOLD", "XAG/USD" -> "SILVER"
 *   - Standardni: "EUR/USD" -> "EURUSD", "BTC/USD" -> "BTCUSD"
 *   - Capital.com display names: "BITCOIN / US DOLLAR" -> "BTCUSD"
 */
function resolveEpic(pair: string): string | null {
  // Ukloni višestruke razmake, normalizuj
  const normalized = pair.trim().toUpperCase().replace(/\s+/g, ' ');

  // Proveri posebne slucajeve (XAU/USD -> GOLD, XAG/USD -> SILVER)
  if (SPECIAL_PAIR_TO_EPIC[normalized]) {
    return SPECIAL_PAIR_TO_EPIC[normalized];
  }

  // Proveri da li je korisnik uneo full name (npr. "BITCOIN/USD" -> "BTC/USD" -> "BTCUSD")
  // Ovo je važno jer Capital.com API prepoznaje samo ticker formate, ne full names
  if (FULLNAME_TO_TICKER[normalized]) {
    const ticker = FULLNAME_TO_TICKER[normalized];
    const epic = ticker.replace(/\//g, '');
    return epic;
  }

  // Capital.com display names sometimes have spaces around the slash:
  // "BITCOIN / US DOLLAR" -> split by " / " -> ["BITCOIN", "US DOLLAR"]
  // Check if it has " / " (with spaces) and try to match base currency
  if (normalized.includes(' / ')) {
    const parts = normalized.split(' / ');
    const basePart = parts[0];
    const quotePart = parts[1] || '';
    
    // Try to match base currency against known names
    // e.g., "BITCOIN" -> "BTC", "ETHEREUM" -> "ETH", "US DOLLAR" -> "USD"
    const baseCurrency = FULLNAME_TO_TICKER[`${basePart}/USD`] 
      ? FULLNAME_TO_TICKER[`${basePart}/USD`].split('/')[0]
      : basePart.substring(0, 3);
    
    const quoteCurrency = quotePart.includes('DOLLAR') || quotePart.includes('USD') ? 'USD'
      : quotePart.includes('EURO') || quotePart.includes('EUR') ? 'EUR'
      : quotePart.includes('POUND') || quotePart.includes('GBP') ? 'GBP'
      : quotePart.includes('YEN') || quotePart.includes('JPY') ? 'JPY'
      : quotePart.substring(0, 3);
    
    return `${baseCurrency}${quoteCurrency}`;
  }

  // Za sve ostale: ukloni slash da dobijes epic (npr. "EUR/USD" -> "EURUSD")
  const withoutSlash = normalized.replace(/\s+/g, '').replace(/\//g, '');
  if (withoutSlash) {
    return withoutSlash;
  }

  return null;
}


/**
 * Normalizuj pair name u format "XXX/YYY".
 */
function normalizePairName(pair: string): string {
  const normalized = pair.trim().toUpperCase();

  // Ako je full name (npr. "BITCOIN/USD"), konvertuj u ticker (npr. "BTC/USD")
  if (FULLNAME_TO_TICKER[normalized]) {
    return FULLNAME_TO_TICKER[normalized];
  }

  // Ako već sadrži slash, vrati kako jeste
  if (normalized.includes('/')) {
    return normalized;
  }

  // Konvertuj epic u pair format
  // Ako epic nije standardan (npr. GOLD, SILVER), vrati ga kako jeste
  if (normalized === 'GOLD') return 'XAU/USD';
  if (normalized === 'SILVER') return 'XAG/USD';

  // Za sve ostale: pokusaj da umetnes slash pre poslednja 3 karaktera
  // (npr. "EURUSD" -> "EUR/USD", "BTCUSD" -> "BTC/USD")
  if (normalized.length >= 6) {
    return normalized.substring(0, normalized.length - 3) + '/' + normalized.substring(normalized.length - 3);
  }

  return normalized;
}

/**
 * Proveri da li je cena unutar zone.
 * Ovo je Faza 1 provera — brza, bez LLM-a.
 */
export function isPriceInZone(
  bid: number,
  ask: number,
  zone: ActiveZone
): { inZone: boolean; midPrice: number } {
  const mid = (bid + ask) / 2;
  return {
    inZone: mid >= zone.entryZoneMin && mid <= zone.entryZoneMax,
    midPrice: mid,
  };
}

/**
 * Proveri da li close cena sveće zadovoljava zonu.
 * Ovo je Faza 2 provera.
 */
export function isCandleCloseInZone(
  candleClose: number,
  zone: ActiveZone,
  tolerancePercent: number = 0.1 // 0.1% tolerancije — close može biti blizu ivice
): boolean {
  const zoneWidth = zone.entryZoneMax - zone.entryZoneMin;
  const tolerance = zoneWidth * (tolerancePercent / 100);

  return candleClose >= (zone.entryZoneMin - tolerance) &&
         candleClose <= (zone.entryZoneMax + tolerance);
}

/**
 * Debug: prikaži zone u čitljivom formatu.
 */
export function formatZonesForLog(zones: ActiveZone[]): string {
  if (zones.length === 0) return '(no active zones)';

  return zones.map(z => {
    const rrInfo = z.riskRewardRatio
      ? ` RR=1:${z.riskRewardRatio}(${z.rrSource || 'manual'})`
      : ' RR=auto';
    const descInfo = z.strategyDescription
      ? ` desc="${z.strategyDescription.substring(0, 60)}..."`
      : '';
    return `[${z.userId}] ${z.pair} (${z.epic}) ${z.entryZoneMin}-${z.entryZoneMax} @${z.timeframe} | ` +
    `env=${z.environment} auto=${z.autoExecute} risk=${z.riskPercent}%${rrInfo} | "${z.strategyName}"${descInfo}`;
  }).join('\n  ');
}

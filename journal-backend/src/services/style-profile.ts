/**
 * STYLE PROFILE — jedan izvor istine za ponašanje po trading stilu.
 *
 * WHY THIS EXISTS
 * ---------------
 * Do sada je "scalping" značio samo `SL ≤ 1.5×ATR` + kraći prozor sveća. Sve ostalo
 * (RR, cooldown, trošak spread-a, izlaz, sesije) bilo je IDENTIČNO za swing i scalp —
 * iako su to suprotni stilovi. Broj sveća je uz to bio definisan na TRI mesta sa
 * različitim vrednostima (Price Engine 60, AutoTrader 30, AI Monitor 30 za isti stil).
 *
 * Ova tabela zamenjuje te razbacane tabele i skalira po JEDINICAMA, nikad po
 * instrumentu:
 *   - SL cap i trail su u × ATR (ATR je specifičan za timeframe i instrument),
 *   - minimalna SL distanca je u × spread (spread je live, iz Capital tick-a),
 *   - trošak je u R (spread + komisija / rizik),
 *   - cooldown je u × trajanje sveće.
 * Zato isto pravilo radi za forex, metale, energente, indekse i kripto bez
 * hardkodovanih brojeva po paru.
 *
 * Konzumenti: sl-tp-calculator (SL cap, RR baza), node-decision (costR filter),
 * price-engine / auto-trader (sveće, cooldown, LLM prompt), trade-manager-monitor
 * (izlaz), trading-plan (presets u UI).
 */

import { TRADING_SESSIONS } from './trading-sessions';

export type TradingStyle =
  | 'scalping'
  | 'day_trading'
  | 's_and_r'
  | 's_and_d'
  | 'combined'
  | 'swing';

/** Kako se pozicija izlazi kada stigne do prvog targeta (1R). */
export type ExitMode =
  /** Zatvori 50% na 1R, SL na BE, ostatak prati ATR trail. (default za swing/day) */
  | 'partial_1r'
  /** Zatvori 100% na 1R — scalperski: profit je mali, spread ne sme da ga pojede. */
  | 'full_1r';

export interface StyleProfile {
  /** Maksimalna SL distanca u × ATR(14) timeframe-a. */
  slCapAtr: number;
  /**
   * Minimalna SL distanca u × trenutni spread. Sprečava da scalp sa tesnim stopom
   * ima spread veći od dela rizika (i da ga izbaci na prvi tick).
   */
  minSlSpreadMult: number;
  /**
   * Maksimalni dozvoljeni trošak u R: (spread + komisija) / rizik po jedinici.
   * Iznad ovoga trejd se odbija — za scalp je spread realno 20-40% RR-a.
   */
  maxCostR: number;
  /** Prozor sveća za detekciju S/D i S/R zona. */
  zoneLookback: number;
  /**
   * Da li stil KORISTI zone kao uslov za ulaz. Default `true` (vidi `styleUsesZones`).
   *
   * `false` (scalping) = stil se zasniva isključivo na korisnikovoj strategiji.
   * `checkSetup` tada ne vraća rano kad nema zona, a LLM prompt označava zone kao
   * "not used". Zone se i dalje računaju za druge stilove i intra-candle detection.
   *
   * Opciono da ne bi svaki profil morao da ga navede — samo onaj koji odstupa.
   */
  useZones?: boolean;
  /** Koliko sveća LLM dobija kao kontekst. */
  llmCandles: number;
  /** Bazni RR koji se traži (pre dinamičkih korekcija). */
  baseRR: number;
  /** Da li actual RR mora da ispuni `riskRewardRatio` (strict minimum). */
  enforceTargetRR: boolean;
  /** Cooldown između LLM provera, u × trajanje jedne sveće timeframe-a. */
  cooldownCandles: number;
  /** Odbij ulaz u ranging/choppy tržištu? (scalping RADI u range-u — false) */
  avoidRangingMarket: boolean;
  /** Zahtevaj confirmation candle pre ulaza? */
  requireConfirmationCandle: boolean;
  /** Koliko strogo trend primarnog timeframe-a odbija ulaz. */
  trendMode: 'strict' | 'soft' | 'off';
  /** Izlaz na prvom targetu. */
  exitMode: ExitMode;
  /** ATR množitelj za trailing stop (posle BE). Manje = tesnije (scalp). */
  trailAtrMult: number;
  /**
   * Vremenski izlaz: ako pozicija posle N sveća nije u plusu, zatvori je.
   * 0 = isključeno. Scalp ne sme da "visi" 2h na 5m grafiku.
   */
  timeStopCandles: number;
  /**
   * Preferred sessions for the style (UTC). Empty = no preference (all sessions).
   *
   * ⚠️ ADVISORY. See `sessionsAdvisory` below — this is a RECOMMENDATION, not a veto.
   */
  sessions: string[];
  /**
   * When `true`, `sessions` is a DEFAULT the user may override; when `false` (or
   * omitted) the style window is enforced unconditionally.
   *
   * WHY THIS EXISTS
   * ---------------
   * Scalping recommends London + New York (tight spreads), but the engine applied
   * that as a hard veto BEFORE reading the user's own `inactiveSessions`. A user who
   * wanted Asia or the NY close could not get it: the strategy stopped at 21:00 UTC
   * regardless of the session checkboxes, and the UI honestly said so
   * ("this window cannot be toggled off — it follows the style").
   *
   * That is the wrong power balance: the style is a starting preset, the user owns
   * the decision. With `sessionsAdvisory: true` the window applies ONLY while the
   * user has expressed no session preference of their own (no `inactiveSessions`),
   * so a fresh scalping strategy still defaults to liquid hours, while an explicit
   * choice always wins.
   */
  sessionsAdvisory?: boolean;
  /**
   * Da li stil SMIJE u counter-trend ulaze (npr. S/R i S/D rade mean-reversion sa
   * nivoa, pa im je trend filter samo smetnja). `false` = trend filter važi.
   */
  allowCounterTrend: boolean;
  /**
   * Donji prag EMA20/50 separacije (%) iznad kog je tržište potvrđeno TRENDING.
   * Swing traži širu separaciju (veći pokret), scalping manju (5m EMA su blizu).
   *
   * VAŽNO (instrument-agnostičnost): % cene NIJE uporediv između instrumenata jer
   * EMA20/50 rastojanje skalira sa ATR-om, a ne sa cenom. Zato je ovo samo FALLBACK;
   * primarni kriterijum je `trendingEmaSepAtr` (u × ATR), vidi
   * `node-decision.assessMarketRegime`.
   */
  trendingEmaSepPct: number;
  /**
   * Gornji prag EMA separacije (%) ispod kog je tržište potvrđeno RANGING (zalepljene
   * EMA). Iznad njega a ispod trending praga je 'unknown' — NE blokira (fail-open).
   */
  flatEmaSepPct: number;
  /**
   * EMA20/50 separacija izražena u × ATR(14) iznad koje je tržište TRENDING.
   *
   * OVO je primarni, instrument-agnostički kriterijum: rastojanje dve EMA je
   * apsolutni pokret, pa se prirodno meri u ATR-ovima. Ranije se koristio samo %
   * cene, pa je prag 0.30% na 5m EURUSD tražio 32 pips razmaka (normalna trend
   * sesija: 2-6 pips) i na zlatu $7.95 — gate je bio praktično neprobojan.
   */
  trendingEmaSepAtr: number;
  /**
   * EMA20/50 separacija u × ATR ispod koje su EMA zalepljene → RANGING (flat).
   * Iznad `flatEmaSepAtr` a ispod `trendingEmaSepAtr` = 'unknown' (fail-open).
   */
  flatEmaSepAtr: number;
  /** Whipsaw (udeo promena smera) iznad kog je tržište choppy. */
  chopRatio: number;
  /**
   * ATR-efficiency prag: `ATR(14) / prosečan range sveće`. Vrednost ~1 znači da
   * se svaka sveća kreće punim ATR-om u ISTOM smeru (trend). Niska vrednost
   * (< 0.55) znači da se pokret vraća — chop.
   *
   * Zašto OVO pored `chopRatio`: flip-ratio gleda samo `close` i lako ga prevari
   * serija malih sveća u jednom smeru, a promaši range sa velikim wick-ovima.
   * ATR-efficiency je otporna na to i NE zavisi od EMA separacije, pa chop može
   * da odbije i kada EMA izgledaju blago razdvojeno.
   */
  chopAtrEfficiency: number;
}


/**
 * Profili po stilu. Vrednosti su RELATIVNE (ATR / spread / R / sveće), pa su
 * instrument-agnostične. `scalping` je namerno najstroži po trošku i najbrži po izlazu.
 */
export const STYLE_PROFILES: Record<TradingStyle, StyleProfile> = {
  /**
   * SCALPING — najkraći horizont. Cilj je mali pokret, pa je sve podređeno TROŠKU:
   * stop mora biti van spread-a, RR je nizak (1.4) i izlaz je 100% na 1R.
   * Range NIJE neprijatelj (radi se na mikrostrukturi), ali ilikvidne sesije jesu.
   */
  scalping: {
    // CAP: 1.5 → 2.8.
    //
    // 1.5×ATR je bio najuži cap od svih stilova, pa je odbijao trejdove zbog
    // mikronskih razlika između strukturnog SL-a i cap-a (vidi SL_CAP_TOLERANCE).
    // 2.8 daje scalper-u prostor da postavi stop iza realne strukture, a i dalje
    // ostaje STROGO uži od swing-a (3.0) — scalping ne sme da se pretvori u swing.
    slCapAtr: 2.8,
    // FLOOR: 3 → 1.5.
    //
    // Uz cap 2.8×ATR, `3×spread` je redovno premašivao cap na instrumentima sa
    // širim spreadom (silver, ETH, egzotika) i tako odbijao SVE ulaze. 1.5×spread
    // i dalje drži stop izvan spread-a, a nemoguće slučajeve hvata `maxCostR`
    // (spread+komisija > 25% R) — to je pravo mesto za tu proveru, ne SL reject.
    minSlSpreadMult: 1.5,
    maxCostR: 0.25,              // spread+komisija < 25% R
    zoneLookback: 30,
    llmCandles: 60,
    baseRR: 1.4,
    enforceTargetRR: true,
    cooldownCandles: 0.8,        // 5m → provera na ~4 min
    avoidRangingMarket: false,   // skalping radi U range-u
    requireConfirmationCandle: false,
    trendMode: 'soft',
    allowCounterTrend: false,
    exitMode: 'full_1r',
    trailAtrMult: 0.5,
    timeStopCandles: 3,          // 3 sveće bez profita → izlaz
    sessions: ['london', 'newyork'],
    sessionsAdvisory: true,      // PREPORUKA: likvidni sati. Korisnikov izbor
                                 // inactiveSessions uvek pobeđuje (vidi isWithinStyleSessions).
    trendingEmaSepPct: 0.08,     // 5m EMA su prirodno blizu: normalna trend sesija
                                 // na EURUSD ima 2-6 pips (0.02-0.06%) rascepa, pa
                                 // je 0.22% tražilo 24 pips = praktično neprobojno.
    flatEmaSepPct: 0.03,
    trendingEmaSepAtr: 1.10,     // ~1.1×ATR rascepa = jasno razdvojene EMA
    flatEmaSepAtr: 0.35,         // <0.35×ATR = zalepljene
    chopRatio: 0.55,
    chopAtrEfficiency: 0.40,     // 0.55 je odbijalo trendove sa normalnim pullback-om
    /**
     * Scalping NE koristi zone.
     *
     * Stil se zasniva ISKLJUČIVO na strategiji koju korisnik unese. Bez ovoga je
     * `auto-trader` vraćao ranije kad nije bilo zone (`if (!zones?.length) return`)
     * i LLM je dobijao "CALCULATED ENTRY ZONES" kao obavezan kriterijum — pa je
     * scalping tražio S/D zonu koju mu strategija uopšte ne propisuje.
     *
     * Kada je `false`: zone se i dalje izračunavaju (koriste ih drugi stilovi i
     * intra-candle touch detection), ali NISU uslov za ulaz i prompt ih eksplicitno
     * označava kao "not used" — kriterijum je samo strategija.
     */
    useZones: false,
  },
  /**
   * DAY TRADING — intraday, ali sa pravim pokretom. Traži potvrdu sveće i trend,
   * a beži iz range-a. Izlaz 50% na 1R + BE, trail 1×ATR (dan traje satima).
   */
  day_trading: {
    slCapAtr: 2.5,
    minSlSpreadMult: 2,
    maxCostR: 0.15,
    zoneLookback: 50,
    llmCandles: 100,
    baseRR: 2.0,
    enforceTargetRR: false,
    cooldownCandles: 0.5,        // jednom po 2 sveće
    avoidRangingMarket: true,
    requireConfirmationCandle: true,
    trendMode: 'soft',
    allowCounterTrend: false,
    exitMode: 'partial_1r',
    trailAtrMult: 1.0,
    timeStopCandles: 0,
    sessions: [],
    trendingEmaSepPct: 0.12,     // 15m: normalna trend sesija ima 4-12 pips rascepa;
                                 // 0.30% je tražilo 32 pips = samo ekstremni pokreti.
    flatEmaSepPct: 0.05,
    trendingEmaSepAtr: 1.20,
    flatEmaSepAtr: 0.40,
    chopRatio: 0.55,
    chopAtrEfficiency: 0.40,
  },
  /**
   * SUPPORT & RESISTANCE — mean-reversion sa nivoa. Trend filter je ovde aktivno
   * ŠTETAN (odbijao bi tačno onaj ulaz sa resistance-a u uptrendu), pa je
   * `allowCounterTrend: true`. Zato je i ranging detekcija stroža: S/R najbolje radi
   * kada cena oscilira, ali NE u haotičnom whipsaw-u.
   */
  s_and_r: {
    slCapAtr: 2.5,
    minSlSpreadMult: 2,
    maxCostR: 0.15,
    zoneLookback: 60,
    llmCandles: 120,
    baseRR: 2.2,                 // nivo daje veći ciljni pokret od skalpa
    enforceTargetRR: false,
    cooldownCandles: 0.5,
    avoidRangingMarket: false,   // S/R radi SA range-a, ne protiv njega
    requireConfirmationCandle: true,
    trendMode: 'off',            // level > trend za ovaj stil
    allowCounterTrend: true,
    exitMode: 'partial_1r',
    trailAtrMult: 1.0,
    timeStopCandles: 0,
    sessions: [],
    trendingEmaSepPct: 0.15,
    flatEmaSepPct: 0.06,
    trendingEmaSepAtr: 1.30,     // S/R i S/D rade u konsolidaciji — blaži prag
    flatEmaSepAtr: 0.40,
    chopRatio: 0.65,             // stroži: haotičan whipsaw odbija
    chopAtrEfficiency: 0.45,
  },
  /**
   * SUPPLY & DEMAND — kao S/R, ali nivo mora biti potvrđen volumenom. Zato je
   * ranging detekcija blaža (S/D zone nastaju u konsolidaciji), a RR veći jer se
   * čeka reakcija cele zone, ne jednog nivoa.
   */
  s_and_d: {
    slCapAtr: 2.5,
    minSlSpreadMult: 2,
    maxCostR: 0.15,
    zoneLookback: 60,
    llmCandles: 120,
    baseRR: 2.5,                 // cela zona kao cilj
    enforceTargetRR: false,
    cooldownCandles: 0.5,
    avoidRangingMarket: false,
    requireConfirmationCandle: true,
    trendMode: 'off',
    allowCounterTrend: true,
    exitMode: 'partial_1r',
    trailAtrMult: 1.0,
    timeStopCandles: 0,
    sessions: [],
    trendingEmaSepPct: 0.15,
    flatEmaSepPct: 0.06,
    trendingEmaSepAtr: 1.30,
    flatEmaSepAtr: 0.40,
    chopRatio: 0.65,
    chopAtrEfficiency: 0.45,
  },
  /**
   * COMBINED — svi nivoi su ravnopravni (EMA, S/R, S/D, VWAP). Ne sme biti ni
   * trend-following ni mean-reversion isključivo, pa trend filter ostaje 'soft'
   * (protiv trenda ne ulazi), a potrebno je više poklapanja (veći RR, širi stop).
   */
  combined: {
    slCapAtr: 3.0,
    minSlSpreadMult: 2,
    maxCostR: 0.15,
    zoneLookback: 100,
    llmCandles: 150,
    baseRR: 2.2,
    enforceTargetRR: false,
    cooldownCandles: 0.5,
    avoidRangingMarket: true,
    requireConfirmationCandle: false,
    trendMode: 'soft',
    allowCounterTrend: false,
    exitMode: 'partial_1r',
    trailAtrMult: 1.0,
    timeStopCandles: 0,
    sessions: [],
    trendingEmaSepPct: 0.12,
    flatEmaSepPct: 0.05,
    trendingEmaSepAtr: 1.20,
    flatEmaSepAtr: 0.40,
    chopRatio: 0.55,
    chopAtrEfficiency: 0.40,
  },
  /**
   * SWING — najduži horizont. Pozicija se drži danima, pa je stop najširi mogući koji
   * timeframe dozvoljava i NIKAD se ne sužava na spread. Trend mora biti eksplicitno
   * usklađen ('strict'), potvrda je obavezna, a cooldown je dug (LLM se ne zove često).
   * Time-stop je isključen: dobar swing treba vremena.
   */
  swing: {
    slCapAtr: 4.0,
    minSlSpreadMult: 1.5,        // spread je zanemarljiv na 4H/1D
    maxCostR: 0.08,              // 8% R je već mnogo za swing
    zoneLookback: 150,
    llmCandles: 200,
    baseRR: 2.5,                 // swing traži 1:2.5 da pokrije vreme u poziciji
    enforceTargetRR: false,
    cooldownCandles: 0.25,       // 4H sveća → provera na 1h
    avoidRangingMarket: true,
    requireConfirmationCandle: true,
    trendMode: 'strict',         // neutralan trend NIJE dovoljan za swing
    allowCounterTrend: false,
    exitMode: 'partial_1r',
    trailAtrMult: 1.5,           // širi trail: ne izbacuj poziciju na šum
    timeStopCandles: 0,          // nema vremenskog izlaza
    sessions: [],
    trendingEmaSepPct: 0.20,     // na 4H/1D tražimo jasno razdvojene EMA
    flatEmaSepPct: 0.10,
    trendingEmaSepAtr: 1.50,     // 4H: swing traži veći rascep (u ATR-ovima) od intraday-a
    flatEmaSepAtr: 0.50,
    chopRatio: 0.50,
    chopAtrEfficiency: 0.38,     // swing trpi malo više šuma od intraday stilova
  },
};

/** Profil za stil koji nije poznat (legacy zapisi, prazno polje) = day_trading. */
export const DEFAULT_STYLE: TradingStyle = 'day_trading';

/** Normalizuj bilo koji string u poznat stil (case/whitespace tolerantno). */
export function normalizeStyle(style?: string | null): TradingStyle {
  const key = String(style || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return (STYLE_PROFILES as Record<string, StyleProfile>)[key]
    ? (key as TradingStyle)
    : DEFAULT_STYLE;
}

/** Profil za stil (nikad ne vraća undefined). */
export function getStyleProfile(style?: string | null): StyleProfile {
  return STYLE_PROFILES[normalizeStyle(style)];
}

/**
 * Da li stil koristi zone kao uslov za ulaz.
 *
 * Default `true` — samo `scalping` je izuzetak (zasniva se isključivo na strategiji).
 * Izvučeno u funkciju da `auto-trader` i prompt dele ISTO pravilo, umesto da svako
 * poredi string `'scalping'` (lako se raziđu).
 */
export function styleUsesZones(style?: string | null): boolean {
  return getStyleProfile(style).useZones !== false;
}

/** Koliko milisekundi traje jedna sveća datog timeframe-a ('5m' → 300000). */
export function timeframeMs(timeframe?: string | null): number {
  const tf = String(timeframe || '').trim().toLowerCase();
  const m = /^(\d+)\s*([mhd])$/.exec(tf);
  if (!m) return 15 * 60 * 1000; // default 15m
  const n = parseInt(m[1], 10);
  const unit = m[2];
  const base = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return n * base;
}

/**
 * Cooldown između LLM provera za dati stil/timeframe.
 *
 * Zašto ne fiksno 60s za sve: na 1H sveći 60s je besmisleno često (tokeni), a na 5m
 * skalpu 60s preskače celu sveću. Ovako cooldown skalira sa svećom.
 */
export function styleCooldownMs(style: string | null | undefined, timeframe?: string | null): number {
  const profile = getStyleProfile(style);
  return Math.max(10_000, Math.round(timeframeMs(timeframe) * profile.cooldownCandles));
}

/**
 * Da li je trenutni UTC trenutak unutar stilskih sesija?
 *
 * Profili bez `sessions` (ostali stilovi) vraćaju true — ponašanje im se ne menja.
 *
 * KORISNIK POBEĐUJE (advisory window)
 * -----------------------------------
 * Kada stil ima `sessionsAdvisory: true`, njegov prozor je samo DEFAULT: čim je
 * korisnik izrazio sopstveni izbor (bilo koja stavka u `inactiveSessions`), stilski
 * prozor se NE primenjuje — odluku tada donosi isključivo korisnik preko svoje
 * liste. Bez toga je scalping tvrdo blokirao sve sesije van Londona/NY, pa checkbox
 * u UI-ju nije radio ništa i strategija se zaustavljala u 21:00 UTC bez izlaza.
 *
 * @param style          trading style (STYLE_PROFILES ključ)
 * @param userInactiveSessions  korisnikov izbor sa strategije — kada nije prazan,
 *                      nadjačava advisory prozor stila
 */
export function isWithinStyleSessions(
  style: string | null | undefined,
  userInactiveSessions?: string[] | null,
  now: Date = new Date()
): boolean {
  const profile = getStyleProfile(style);
  if (!profile.sessions || profile.sessions.length === 0) return true;
  // Advisory window: korisnikov eksplicitan izbor ga isključuje.
  if (profile.sessionsAdvisory && Array.isArray(userInactiveSessions) && userInactiveSessions.length > 0) {
    return true;
  }
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return profile.sessions.some((id) => {
    const s = TRADING_SESSIONS.find((x) => x.id === id);
    if (!s) return false;
    return s.crossesMidnight
      ? minutes >= s.fromUtc || minutes < s.toUtc
      : minutes >= s.fromUtc && minutes < s.toUtc;
  });
}

/**
 * Da li stil nameće sesijski prozor koji korisnik NE može isključiti?
 * `false` za advisory prozore (korisnik ga može nadjačati svojom listom).
 * UI koristi ovo da zna da li da prikaže "fixed by style" ili "default (override-able)".
 */
export function isStyleSessionWindowMandatory(style: string | null | undefined): boolean {
  const profile = getStyleProfile(style);
  if (!profile.sessions || profile.sessions.length === 0) return false;
  return !profile.sessionsAdvisory;
}

/**
 * Ocena koliko ulaz košta u R (spread + komisija / rizik po jedinici).
 *
 * Ovo je filter koji scalping najviše treba: kod 5m ulaza spread je često 20-40% RR-a,
 * a do sada ga nijedan sloj nije uzimao u obzir pri odluci.
 *
 * @param spread  trenutni spread u ceni (ask - bid), live iz tick-a
 * @param riskDistance  |entry - stopLoss| u ceni
 * @param commissionPerUnit  ukupna komisija po jedinici (ulaz+izlaz), 0 ako nema
 */
export function costInR(
  spread: number,
  riskDistance: number,
  commissionPerUnit = 0
): { costR: number; spreadR: number; commissionR: number } {
  if (!(riskDistance > 0)) return { costR: 0, spreadR: 0, commissionR: 0 };
  const spreadR = Math.max(0, spread || 0) / riskDistance;
  const commissionR = Math.max(0, commissionPerUnit || 0) / riskDistance;
  return { costR: spreadR + commissionR, spreadR, commissionR };
}

/**
 * Minimalna SL distanca za stil: nikad bliže od `minSlSpreadMult × spread`.
 *
 * Bez ovoga scalp sa SL = 1.5×ATR na 5m može imati stop isti kao spread, pa pozicija
 * izađe na prvi tick iako je smer bio tačan. Vraća 0 kad spread nije poznat.
 */
export function minSlDistanceForSpread(style: string | null | undefined, spread: number): number {
  const profile = getStyleProfile(style);
  const s = Number(spread);
  if (!Number.isFinite(s) || s <= 0) return 0;
  return s * profile.minSlSpreadMult;
}



/**
 * Preset koji se primenjuje u UI kada korisnik izabere stil.
 *
 * Sadrži SAMO per-strategy polja koja backend stvarno poštuje. Ostalo (SL cap, izlaz,
 * cooldown, trošak) je izvedeno iz profila u runtime-u, pa ga ne treba duplirati u
 * strategiji — UI zato i prikazuje `summary` da korisnik vidi šta profil znači.
 */
export interface StylePreset {
  style: TradingStyle;
  /** Predlog timefrejma za stil (korisnik ga sme promeniti). */
  timeframe: string;
  riskRewardRatio: number;
  enforceTargetRR: boolean;
  avoidRangingMarket: boolean;
  requireConfirmationCandle: boolean;
  trendMode: 'strict' | 'soft' | 'off';
  /** `false` isključuje 50%@1R+BE — scalping izlazi 100% na 1R. */
  partialTpEnabled: boolean;
  /**
   * Sessions this style does NOT trade (e.g. scalping → Asia, Australia).
   *
   * ⚠️ INFORMATIONAL ONLY — never copy these into a strategy's `inactiveSessions`.
   * The strategy field is the user's OWN decision. Whether the style window is a hard
   * veto or just a default is reported separately in `styleSessionWindowMandatory`
   * (see `sessionsAdvisory` on the profile).
   * Writing them into the strategy duplicated the gate and made the session checkboxes
   * appear ticked for something the user never chose (and could not un-tick, because
   * `applyStylePreset()` put them back).
   */
  styleBlockedSessions: string[];
  /**
   * `true` when the style window is a hard veto the user cannot override;
   * `false` when it is only a DEFAULT (advisory) that the user's own session list wins.
   */
  styleSessionWindowMandatory: boolean;
  /**
   * @deprecated Nothing writes this any more. Kept optional so older payloads/clients
   * can still be read, but `saveStrategy()` must NOT apply it to the form.
   */
  inactiveSessions?: string[];
  /** Kratko objašnjenje profila za UI. */
  summary: string;
}

/**
 * Drop sessions from a strategy's `inactiveSessions` that are already blocked by its STYLE.
 *
 * WHY: `getStylePreset()` used to export the style window as `inactiveSessions`, and the UI
 * form wrote that into the strategy. The result was duplicated gating — and, worse, the
 * session checkboxes looked ticked for sessions the user never chose. The style window is
 * enforced by the engines (`isWithinStyleSessions`), so storing it is pure noise.
 *
 * Used on save (so it can never be re-persisted) and by the one-off cleanup below.
 * Always returns a NEW array — compare length/content if you need to detect no-ops.
 */
export function stripStyleSessionOverlap(
  style: string | null | undefined,
  inactiveSessions: unknown,
): string[] {
  const list = Array.isArray(inactiveSessions)
    ? inactiveSessions.filter((s): s is string => typeof s === 'string')
    : [];
  const styleBlocked = new Set(getStylePreset(style).styleBlockedSessions);
  if (styleBlocked.size === 0) return list as string[];
  return list.filter((id) => !styleBlocked.has(id));
}

/** Preferred timeframe za stil (samo predlog). */
const STYLE_PREFERRED_TIMEFRAME: Record<TradingStyle, string> = {
  scalping: '5m',
  day_trading: '15m',
  s_and_r: '15m',
  s_and_d: '1H',
  combined: '15m',
  swing: '4H',
};

/** Preset za dati stil — jedan izvor za UI i za testove konzistentnosti. */
export function getStylePreset(style?: string | null): StylePreset {
  const key = normalizeStyle(style);
  const p = STYLE_PROFILES[key];

  // Style window = the sessions the style trades; everything else is blocked BY THE STYLE.
  // Exposed for display only — see `styleBlockedSessions` doc above.
  const styleBlockedSessions =
    p.sessions.length > 0
      ? TRADING_SESSIONS.map((s) => s.id).filter((id) => !p.sessions.includes(id))
      : [];

  return {
    style: key,
    timeframe: STYLE_PREFERRED_TIMEFRAME[key],
    riskRewardRatio: p.baseRR,
    enforceTargetRR: p.enforceTargetRR,
    avoidRangingMarket: p.avoidRangingMarket,
    requireConfirmationCandle: p.requireConfirmationCandle,
    trendMode: p.trendMode,
    partialTpEnabled: p.exitMode === 'partial_1r',
    styleBlockedSessions,
    styleSessionWindowMandatory: isStyleSessionWindowMandatory(key),
    summary: buildPresetSummary(p),
  };
}

/** Preseti za sve stilove (endpoint koji UI koristi). */
export function getAllStylePresets(): StylePreset[] {
  return (Object.keys(STYLE_PROFILES) as TradingStyle[]).map((s) => getStylePreset(s));
}

/** Ljudski čitljiv sažetak profila (isti tekst u UI i u logovima). */
export function buildPresetSummary(p: StyleProfile): string {
  const exit =
    p.exitMode === 'full_1r'
      ? `exit 100% at 1R, ATR trail ${p.trailAtrMult}×ATR`
      : `50% at 1R + breakeven, ATR trail ${p.trailAtrMult}×ATR`;
  const parts = [
    `SL cap ${p.slCapAtr}×ATR`,
    `min SL ${p.minSlSpreadMult}× spread`,
    `max cost ${p.maxCostR}R`,
    `RR ${p.baseRR}${p.enforceTargetRR ? ' (enforced)' : ''}`,
    `cooldown ${p.cooldownCandles}× candle`,
    exit,
  ];
  if (p.timeStopCandles > 0) parts.push(`time-stop ${p.timeStopCandles} candles`);
  // Stil-definišuće osobine: kako stil tretira trend i range.
  if (p.allowCounterTrend) parts.push('counter-trend allowed (mean-reversion)');
  else if (p.trendMode === 'strict') parts.push('trend must be confirmed');
  else if (p.trendMode === 'off') parts.push('trend filter off');
  else parts.push('trend must not be against');
  parts.push(p.avoidRangingMarket ? 'skips ranging markets' : 'trades ranges too');
  if (p.sessions.length > 0) {
    parts.push(
      p.sessionsAdvisory
        ? `sessions: ${p.sessions.join(' + ')} (default — your own choice wins)`
        : `sessions: ${p.sessions.join(' + ')} (fixed by the style)`
    );
  }
  return parts.join(' · ');
}

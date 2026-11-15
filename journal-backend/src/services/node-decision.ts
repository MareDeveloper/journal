/**
 * NODE DECISION — Čisti "node-first" funnel za trade odluke.
 *
 * Ovaj modul implementira dogovorenu arhitekturu (Opcija B):
 *
 *   >>> LLM je ISKLJUČIVO filter — NIKADA ne donosi odluku. <<<
 *
 * Node (backend) je taj koji:
 *   - obrađuje SVE hard filtere (RR, SL cap, zona u stil-okviru, trend, daily limit, otvorena pozicija)
 *   - bira SMER (direction) — LLM nikada ne bira smer
 *   - postavlja SVE cene (entry/entry-Zona, SL, TP) — LLM nikada ne vraća cene
 *   - PONOVO proverava sve hard filtere NAKON LLM odgovora — LLM-ov "approve"
 *     je samo dozvola, nikada finalna odluka.
 *
 * LLM je pozvan SAMO u "sivoj zoni" i odgovara isključivo sa:
 *   { setupValid, confidence, reasoning }
 * — bez cena, bez smera, bez SL/TP.
 *
 * Funnel (redosled po kojem node obrađuje setup):
 *   1. REJECT (node hard filter): SL van stil-capa (`sltp.rejected`) → odbaci.
 *   2. REJECT (node hard filter): RR < 1:1 → odbaci.
 *   3. REJECT (node hard filter): primarni I viši trend oba PROTIV smera → odbaci.
 *   4. ACCEPT (čist slučaj, BEZ LLM-a): RR >= korisnikov target + trend potpuno usklađen
 *      + jaka zona/wick → prihvati odmah.
 *   5. GRAY_ZONE (pozovi LLM): sve ostalo što je prošlo hard filtere
 *      (RR između 1:1 i targeta, trend "polovičan" — primarni vs viši neslaganje,
 *      ili wick/zona nisu jasno jaki). LLM daje samo setupValid/confidence/reasoning.
 *   6. Node PONOVO proverava hard filtere posle LLM-a pre izvršenja.
 *
 * Ovaj modul dele i price-engine.ts i auto-trader.ts da bi node odluka
 * bila konzistentna na OBA sistema.
 */

import type { SLTPResult } from './sl-tp-calculator';
import { calculateSLTP, calculateATRFromCandles } from './sl-tp-calculator';
import { costInR, getStyleProfile, normalizeStyle } from './style-profile';

// ================================================
// TIPOVI
// ================================================

/** Klasifikacija koju node radi PRE LLM-a. */
export type NodeFunnelClassification =
  | 'reject'       // Node hard REJECT — ne pozivaj LLM, ne ulazi.
  | 'accept'       // Čist slučaj — node prihvata BEZ LLM-a.
  | 'gray_zone';   // Siva zona — pozovi LLM kao filter.

/**
 * Koliko strogo se primenjuje trend-following (per-strategy).
 *
 *  - 'strict' — odbija ako primarni trend NIJE eksplicitno usklađen
 *               ('neutral'/'unknown' = fail; traži se potvrda trenda).
 *  - 'soft'   — odbija SAMO ako je primarni trend PROTIV smera
 *               ('neutral'/'unknown' PROLAZE). Ovo je DEFAULT.
 *  - 'off'    — trend ne odbija ništa (samo utiče na confidence).
 *
 * NAPOMENA: viši timeframe NIKADA ne odbija — on je kontekst za zone i može
 * samo da snizi confidence (vidi HIGHER_TREND_AGAINST_CONFIDENCE_PENALTY).
 */
export type TrendMode = 'strict' | 'soft' | 'off';
export const DEFAULT_TREND_MODE: TrendMode = 'soft';

/** Koliko confidence-a node oduzima kada je VIŠI TF protiv smera (nikad reject). */
const HIGHER_TREND_AGAINST_CONFIDENCE_PENALTY = 10;

/**
 * Minimalna pozicija close-a unutar opsega sveće da bi se ona smatrala
 * "odbijanjem" (rejection candle). 1.0 = close na ivici, 0.5 = sredina opsega.
 *
 * 0.40 umesto 0.50: sveća koja očigledno zatvara u smeru trejda, ali ima
 * normalan wick sa suprotne strane, tipično završi na 42-48% svog opsega. Tražiti
 * polovinu je značilo odbijati upravo one sveće koje korisnik vidi kao ulaz
 * ("close is only 42% of the way..." u logu).
 */
const CONFIRMATION_CLOSE_POSITION_MIN = 0.4;

/** Podaci koje node već ima na mestu odluke (bez LLM-a). */
export interface NodeFunnelInput {
  /** Smer koji node bira (iz zone / matchedZone-a). LLM ga ne bira. */
  direction: 'BUY' | 'SELL';
  /** Ulazna cena (sredina zone / entry). */
  entryPrice: number;
  /** ATR timeframe-a (node izračunava). */
  atr: number;
  /** Jačina zone — 'strong' | 'moderate' | 'weak' (node/zone izvor). */
  zoneStrength?: 'strong' | 'moderate' | 'weak';
  /**
   * Trend primarnog timeframe-a.
   * 'bullish' | 'bearish' | 'neutral' | 'unknown'.
   * 'unknown' kada node nema podatak — tretira se kao neutralno (ne protiv).
   */
  primaryTrend?: string;
  /**
   * Trend višeg timeframe-a (ako je dostupan).
   * null/undefined = nije dostupno → tretira se kao neutralno.
   */
  higherTrend?: string | null;
  /** TARGET RR iz korisničke strategije (npr. 2.0). Mora biti > 1. */
  targetRR: number;
  /**
   * Poslednja zatvorena sveća (za wick rejection analizu).
   * Koristi se da bi node procenio jačinu price-action signala.
   */
  lastCandle?: { high: number; low: number; open: number; close: number };
  /** Trading style — koristi se za SL cap (× ATR). */
  tradingStyle?: string;
  /** Market context (za SL/TP strukturalnu analizu). */
  marketCtx?: {
    candles: { high: number; low: number; close: number; open: number }[];
    ema20?: number;
    ema50?: number;
    rsi14?: number;
    trend?: string;
    supportLevels?: number[];
    resistanceLevels?: number[];
    supplyZones?: { min: number; max: number }[];
    demandZones?: { min: number; max: number }[];
  };
  /** Maksimalna strukturalna SL distanca (prag stiil-okvira). Opciono. */
  maxStructuralSLDistance?: number;
  /**
   * Trenutni spread (ask - bid) iz live tick-a. Koristi se u `calculateSLTP` kao
   * donji prag za SL (`minSlSpreadMult × spread`) i za costR filter (`maxCostR`).
   * Bez njega scalping nema pojma koliko ga ulaz realno košta.
   */
  spread?: number;
  /** Ukupna komisija po jedinici (ulaz+izlaz), 0 ako broker ne naplaćuje. */
  commissionPerUnit?: number;
  /**
   * Broj pending (neoznačenih) checklist stavki.
   *
   * Kada je > 0, node NIKADA ne daje 'accept' — Setup se prisilno šalje
   * u GRAY ZONE da bi LLM proverio pending (često semantičke) stavke.
   *
   * Razlog: node ne ume deterministički da oproveri semantičke stavke
   * (npr. "čekaj pinbar"), pa ako bi ih node "propuštao" (pri accept-u),
   * one bi ostale neproverene → bezbednosna rupa. Prisiljavanjem na
   * GRAY ZONE garantujemo da pending stavke UVIJEK stignu do LLM-a.
   */
  pendingChecklistCount?: number;
  /** Ako true → odbij ako actualRR < targetRR (strogi minimum RR iz strategije). */
  enforceTargetRR?: boolean;
  /**
   * Koliko strogo se primenjuje trend-following (per-strategy).
   * 'strict' | 'soft' | 'off' — vidi `TrendMode`. Default: `soft`.
   *
   * Zadržan i legacy `trendFollowingOnly` (boolean) radi kompatibilnosti sa
   * postojećim zapisima: `true` bez `trendMode` = 'soft' (novi default),
   * `false`/undefined = 'off'.
   */
  trendMode?: TrendMode;
  /**
   * @deprecated Koristi `trendMode`. Ostaje radi kompatibilnosti sa starim zonama:
   * `true` → 'soft' (ako `trendMode` nije eksplicitno zadat), `false` → 'off'.
   */
  trendFollowingOnly?: boolean;
  /** Ako true → zahtevaj confirmation candle (curr close u smeru, beyond prev close). */
  requireConfirmationCandle?: boolean;
  /** Prethodna zatvorena sveća (za confirmation-candle proveru). */
  prevCandle?: { high: number; low: number; open: number; close: number };
  /**
   * Ako true → odbij ulaz kada tržište rangira / je choppy.
   * FAIL-CLOSED: prolazi samo eksplicitno 'trending' režim; 'ranging' i 'unknown'
   * (nedostatak EMA/candle konteksta ili neubedljiva separacija) se odbijaju.
   */
  avoidRangingMarket?: boolean;
  /**
   * Korisnikov prag pouzdanosti (services/confidence-gate.ts).
   *
   * Node ga koristi da ACCEPT ne bi tvrdio "čist slučaj" za setup čija izmerena
   * `confidence` ne dostiže prag — takav setup tada ide u `gray_zone` (LLM kao
   * filter) umesto da bude prihvaćen pa odbijen u gate-u. `undefined` ili 0 =
   * node ne postavlja uslov (pozivalac tada sam primenjuje gate).
   */
  minConfidence?: number;
}

/** Rezultat node funnel klasifikacije. */
export interface NodeFunnelResult {
  classification: NodeFunnelClassification;
  /**
   * Ljudski čitljiv razlog — za log/UI.
   * Kada je 'reject', ovo pokazuje zašto node odbija (pre LLM-a).
   */
  reason: string;
  /**
   * Mašinski čitljiva kategorija odbijanja — za dijagnostiku (koliko čega odbija).
   * 'none' = node nije odbio. Vidi `NodeRejectCategory`.
   */
  rejectCategory: NodeRejectCategory;
  /**
   * Procena pouzdanosti od strane node-a (0-100), BEZ LLM-a.
   * Koristi se kao neutralna confidence u gray_zone kao ulazna informacija
   * (a LLM je taj koji daje finalnu confidence pri 'approve').
   */
  confidence: number;
  /** Aktualni RR iz SL/TP izračuna (za log/UI). */
  actualRR: number;
  /** Izračunati SL/TP (node ih uvek bira — LLM ih NIKADA ne vraća). */
  sltp: SLTPResult;
  /**
   * Sirovi signali režima tržišta (EMA separacija, chop ratio, ATR efficiency).
   * Popunjeno kada je `avoidRangingMarket` uključen — da log/UI kaže TAČNO koji
   * uslov je pao, umesto generičkog "ranging".
   */
  marketSignals?: MarketSignals;
}

/**
 * Kategorija node odbijanja — koristi se za dijagnostiku (dnevni rezime u UI).
 * Svaka vrednost odgovara tačno jednom hard filteru u funnel-u.
 */
export type NodeRejectCategory =
  | 'none'
  | 'sl_out_of_bounds'
  | 'rr_below_min'
  | 'cost_too_high'             // spread(+komisija) pojede previše R-a (scalping filter)
  | 'primary_trend_against'     // trading-timeframe trend protiv smera
  | 'trend_not_confirmed'       // trendMode 'strict': neutral/unknown ne prolazi
  | 'rr_below_target'           // enforceTargetRR: actualRR < strategijin target
  | 'confirmation_candle'
  | 'ranging_market'
  // Kategorije koje postavlja ENGINE (ne node) radi jedinstvenog rezimea:
  | 'llm_rejected'              // LLM je odbio setup kao filter
  | 'ranging_gate'              // engine-side blokade (market/spread/session)
  | 'no_setup';

// ================================================
// POMOĆNE FUNKCIJE
// ================================================

/** Da li je trend usklađen sa smerom (bullish → BUY, bearish → SELL)? */
function isTrendAligned(trend: string | undefined | null, direction: 'BUY' | 'SELL'): boolean {
  const t = (trend || '').toLowerCase();
  if (t === 'unknown' || t === 'neutral' || t === '') return true; // neutralno = nije protiv
  if (direction === 'BUY') return t === 'bullish';
  return t === 'bearish';
}

/** Da li je trend PROTIV smera (strongly against)? */
function isTrendAgainst(trend: string | undefined | null, direction: 'BUY' | 'SELL'): boolean {
  const t = (trend || '').toLowerCase();
  if (t === 'unknown' || t === 'neutral' || t === '') return false;
  if (direction === 'BUY') return t === 'bearish';
  return t === 'bullish';
}

/**
 * Da li je trend EKSPLICITNO potvrđeno usklađen sa smerom?
 * Razlika od isTrendAligned: 'neutral'/'unknown'/prazno ovde NIJE usklađen
 * (trend-follower treba potvrdu da je trend SA njim, a ne samo "nije protiv").
 */
function isTrendConfirmedAligned(trend: string | undefined | null, direction: 'BUY' | 'SELL'): boolean {
  const t = (trend || '').toLowerCase();
  if (direction === 'BUY') return t === 'bullish';
  return t === 'bearish';
}

/**
 * Razreši režim trenda iz input-a, uz kompatibilnost sa starim zapisima:
 *   1. eksplicitni `trendMode` ('strict' | 'soft' | 'off') ima prioritet;
 *   2. legacy `trendFollowingOnly: true` (bez trendMode) → 'soft'
 *      (novi default; ranije je značilo 'strict' — vidljivo u logs kao "legacy");
 *   3. inače → `DEFAULT_TREND_MODE` ('soft').
 *
 * NAPOMENA: strategije bez ijednog polja sada dobijaju 'soft' (neutral prolazi),
 * što je namerna promena — cilj je da primarni timeframe odlučuje, a ne da
 * 'neutral' blokira ulaze.
 */
function resolveTrendMode(input: NodeFunnelInput): TrendMode {
  const mode = (input.trendMode || '').toLowerCase();
  if (mode === 'strict' || mode === 'soft' || mode === 'off') return mode as TrendMode;
  if (input.trendFollowingOnly === false) return 'off';
  return DEFAULT_TREND_MODE;
}

/**
 * Trend filter koji uvаžava STIL.
 *
 * S/R i S/D (mean-reversion sa nivoa) moraju da smeju protiv trenda: odbijanje sa
 * resistance-a u uptrendu je njihov NORMALAN setup, a generički trend gate bi ga
 * ubio. Za sve ostale stilove ponašanje ostaje nepromenjeno (`allowCounterTrend: false`).
 */
function resolveTrendModeForStyle(input: NodeFunnelInput): TrendMode {
  const mode = resolveTrendMode(input);
  if (getStyleProfile(input.tradingStyle).allowCounterTrend) return 'off';
  return mode;
}

/**
 * Proceni wick rejection jačinu (0-100) na poslednjoj sveći.
 * Za BUY traži donji tail (long lower wick), za SELL gornji wick.
 */
function assessWick(
  candle: { high: number; low: number; open: number; close: number } | undefined,
  direction: 'BUY' | 'SELL'
): number {
  if (!candle || candle.high - candle.low <= 0) return 50; // neutralno ako nema podatka
  const range = candle.high - candle.low;
  let rejectionRatio = 0;
  if (direction === 'BUY') {
    const lowerTail = Math.min(candle.open, candle.close) - candle.low;
    rejectionRatio = lowerTail / range;
  } else {
    const upperWick = candle.high - Math.max(candle.open, candle.close);
    rejectionRatio = upperWick / range;
  }
  if (rejectionRatio >= 0.6) return 90;   // jaka reakcija
  if (rejectionRatio >= 0.4) return 75;   // dobra reakcija
  if (rejectionRatio >= 0.25) return 60;  // prosečna
  return 40;                              // slaba / bez jasne reakcije
}

/**
 * Generička mera "odbijanja" (rejection) — gde se CLOSE nalazi unutar opsega sveće,
 * u smeru trejda:
 *   - SELL: 1.0 = close na low (potpuno odbijeno odozgo), 0.0 = close na high.
 *   - BUY:  1.0 = close na high (potpuno odbijeno odozdo), 0.0 = close na low.
 *
 * Ovo je UNIVERZALNA definicija "rejection sveće" — NE hardkoduje konkretan pattern
 * (pinbar / engulfing / doji su samo nazivi za isti koncept: sveća se zatvorila na
 * strani odbijanja). Koristi se SAMO kada je requireConfirmationCandle uključeno,
 * pa ne utiče na strategije koje ne traže potvrdu.
 */
function assessClosePosition(
  candle: { high: number; low: number; open: number; close: number } | undefined,
  direction: 'BUY' | 'SELL'
): number {
  if (!candle || candle.high - candle.low <= 0) return 0.5;
  const range = candle.high - candle.low;
  return direction === 'BUY'
    ? (candle.close - candle.low) / range
    : (candle.high - candle.close) / range;
}

/**
 * Nađi sveću koja PRETHODI `curr` u nizu kontekst-sveća — za confirmation-candle
 * gate. Nikad ne vraća `curr` samu (to bi učinilo `close > prev.close` nemogućim).
 *
 * Strategija:
 *   1. Ako se `curr` nađe po IDENTITETU/poziciji (isti open/high/low/close i ista
 *      pozicija od kraja), uzmi sveću pre nje.
 *   2. Inače (candleEvent nije deo feed-a — npr. intra-candle sintetička sveća ili
 *      sveža sveća koju feed još nema) uzmi DRUGU od kraja, jer je poslednja u feed-u
 *      najčešće in-progress sveća koja odgovara `curr`-u.
 *   3. Ako nema dovoljno sveća, vrati `undefined` — gate tada ne odbija (fail-open).
 */
export function findPreviousCandle<
  T extends { open?: number; high?: number; low?: number; close: number }
>(candles: T[] | undefined, curr: { open?: number; high?: number; low?: number; close: number } | undefined): T | undefined {
  const list = candles || [];
  if (list.length < 2) return undefined;
  if (!curr) return list[list.length - 2];

  const matches = (c: T): boolean =>
    c.close === curr.close &&
    (curr.open === undefined || c.open === curr.open) &&
    (curr.high === undefined || c.high === curr.high) &&
    (curr.low === undefined || c.low === curr.low);

  // Traži od kraja ka početku — `curr` je najčešće poslednja ili pretposlednja.
  for (let i = list.length - 1; i >= 0; i--) {
    if (matches(list[i])) {
      // Sveća pre nje postoji → to je pravi `prev`.
      if (i - 1 >= 0) return list[i - 1];
      break; // `curr` je prva u feed-u — nema prethodne, padni na fallback.
    }
  }
  // `curr` nije u feed-u: poslednja sveća feed-a je in-progress verzija `curr`-a,
  // pa je sveća pre nje stvarno prethodna ZATVORENA.
  const candidate = list[list.length - 2];
  if (curr && candidate && candidate.close === curr.close
    && candidate.open === curr.open && candidate.high === curr.high && candidate.low === curr.low) {
    // Ipak je ista sveća — nema korisnog `prev`-a.
    return undefined;
  }
  return candidate;
}

/**
 * Jačina zone iz NJENE ŠIRINE u odnosu na ATR — jedina deterministička mera kad
 * zona nema eksplicitno `strength` (korisnički definisan pojas cena).
 *
 * Deljeno između `price-engine` (assessZoneStrength) i `auto-trader` da bi OBA
 * engine-a ocenila ISTI setup identično. Ranije je AutoTrader prosleđivao
 * `(zone as any).strength || 'moderate'`, a njegove zone su 'moderate'/'weak' —
 * nikad 'strong' — pa je maksimalna node confidence bila 67 i prag 80 nedostižan.
 */
export function assessZoneStrengthFromWidth(
  width: number,
  atr: number
): 'strong' | 'moderate' | 'weak' {
  if (!(width > 0) || !(atr > 0)) return 'moderate';
  const widthInAtr = width / atr;
  if (widthInAtr <= 0.25) return 'strong';
  if (widthInAtr <= 1.0) return 'moderate';
  return 'weak';
}

/**
 * Deterministička procena režima tržišta iz dostupnih indikatora (bez LLM-a).
 *
 * 'ranging' = tržište se VRAĆA (chop) ili su EMA zalepljene. 'trending' = EMA
 * jasno razdvojene I pokret ima sledljivost (ATR-efficiency) I nema whipsaw-a.
 * 'unknown' = neubedljivo (između pragova) — FAIL-OPEN, ne blokira ulaz.
 *
 * FAIL-OPEN JE NAMERAN
 * --------------------
 * Gate odbija SAMO 'ranging'. Sve što nije dokazano haotično prolazi, jer je
 * cena neulaska u dobar setup veća od cene ulaska u osrednji — korisnik ručno
 * vidi trend i pita se zašto sistem ne ulazi. Ranija fail-CLOSED verzija
 * ("prolazi samo 'trending'") je 'unknown' — najčešće stanje — tvrdo blokirala.
 *
 * ZAŠTO × ATR, A NE % CENE
 * ------------------------
 * Rastojanje EMA20/EMA50 je APSOLUTNI pokret, pa skalira sa ATR-om, ne sa cenom.
 * Prag u % cene je zato bio instrument-zavisan na pogrešan način:
 *
 *     trendingEmaSepPct 0.30%  =>  32 pips na EURUSD @1.08
 *                                  $7.95 na XAUUSD @2650
 *                                  $291 na BTCUSD @97000
 *
 * Na 5m EURUSD normalna trend sesija ima EMA20/50 rascep 2-6 pips (0.02-0.06%),
 * a na zlatu $0.20-$0.80 — dakle je prag 0.30% bio nedostižan na svakom
 * instrumentu osim u ekstremnim pokretima. Sada je primarni kriterijum
 * `emaSepAtr` (× ATR), a % cene ostaje samo fallback kada ATR nije poznat.
 *
 * DVA NEZAVISNA CHOP SIGNALA
 * --------------------------
 *   1. `chopRatio` — udeo promena smera uzastopnih zatvaranja (whipsaw).
 *   2. `atrEfficiency` — neto pokret / ukupan pređeni put. Blizu 1 = pravi trend,
 *      blizu 0 = stalno vraćanje. Ne zavisi samo od `close`, pa hvata range sa
 *      velikim wick-ovima koji flip-ratio promaši.
 */
function assessMarketRegime(
  ctx: NodeFunnelInput['marketCtx'] | undefined,
  price: number,
  style?: string | null,
  /** ATR(14) timeframe-a — za instrument-agnostičku EMA separaciju (×ATR). */
  atr?: number
): { regime: 'trending' | 'ranging' | 'unknown'; reason: string; signals: MarketSignals } {
  const profile = getStyleProfile(style);
  const ema20 = ctx?.ema20;
  const ema50 = ctx?.ema50;
  const emaGap = ema20 && ema50 ? Math.abs(ema20 - ema50) : null;
  const emaSepPct = emaGap !== null && price > 0 ? (emaGap / price) * 100 : null;
  // Instrument-agnostička mera: koliko je EMA rascep velik u odnosu na volatilnost.
  const emaSepAtr = emaGap !== null && Number.isFinite(atr) && (atr as number) > 0
    ? emaGap / (atr as number)
    : null;

  // Choppiness: udeo promena smera među uzastopnim zatvaranjima.
  const closes = (ctx?.candles || [])
    .map((c) => c.close)
    .filter((n) => Number.isFinite(n));
  let chopRatio: number | null = null;
  if (closes.length >= 6) {
    const win = closes.slice(-15);
    let flips = 0;
    for (let i = 2; i < win.length; i++) {
      const d1 = win[i - 1] - win[i - 2];
      const d2 = win[i] - win[i - 1];
      if (d1 !== 0 && d2 !== 0 && Math.sign(d1) !== Math.sign(d2)) flips++;
    }
    chopRatio = flips / (win.length - 2);
  }

  // ATR-efficiency: neto pokret / ukupan pređeni put (0 = čist chop, 1 = čist trend).
  const atrEfficiency = computeAtrEfficiency(ctx?.candles, 15);

  const trend = (ctx?.trend || '').toLowerCase();

  const TRENDING_EMA_SEP_PCT = profile.trendingEmaSepPct;
  const FLAT_EMA_SEP_PCT = profile.flatEmaSepPct;
  const TRENDING_EMA_SEP_ATR = profile.trendingEmaSepAtr;
  const FLAT_EMA_SEP_ATR = profile.flatEmaSepAtr;
  const CHOP_RATIO = profile.chopRatio;
  const CHOP_EFFICIENCY = profile.chopAtrEfficiency;

  const signals: MarketSignals = {
    emaSepPct,
    emaSepAtr,
    chopRatio,
    atrEfficiency,
    trend: trend || null,
    thresholds: {
      trendingEmaSepPct: TRENDING_EMA_SEP_PCT,
      flatEmaSepPct: FLAT_EMA_SEP_PCT,
      trendingEmaSepAtr: TRENDING_EMA_SEP_ATR,
      flatEmaSepAtr: FLAT_EMA_SEP_ATR,
      chopRatio: CHOP_RATIO,
      chopAtrEfficiency: CHOP_EFFICIENCY,
    },
  };

  // 1. Chop ima PRIORITET i NE zavisi od EMA: haotično tržište nije trend bez
  //    obzira koliko EMA izgledaju razdvojeno. Ovo je bila rupa zbog koje se
  //    ulazilo u choppy market i kad je `avoidRangingMarket` uključen.
  const choppyByFlips = chopRatio !== null && chopRatio >= CHOP_RATIO;
  const choppyByEfficiency = atrEfficiency !== null && atrEfficiency < CHOP_EFFICIENCY;
  if (choppyByFlips || choppyByEfficiency) {
    const bits: string[] = [];
    if (chopRatio !== null) {
      bits.push(
        `direction-flip ratio ${chopRatio.toFixed(2)}` +
          (choppyByFlips ? ` ≥ ${CHOP_RATIO} (choppy)` : '')
      );
    }
    if (atrEfficiency !== null) {
      bits.push(
        `ATR efficiency ${atrEfficiency.toFixed(2)}` +
          (choppyByEfficiency ? ` < ${CHOP_EFFICIENCY} (no follow-through)` : '')
      );
    }
    if (emaSepPct !== null) bits.push(describeEmaSeparation(emaSepAtr, emaSepPct));
    if (trend) bits.push(`trend ${trend}`);
    return { regime: 'ranging', reason: bits.join(', '), signals };
  }

  // 2. Zalepljene EMA (flat) = range bez pravca. Ovo je JEDINI "flat" uslov koji
  //    odbija — opseg flat..trending je sada 'unknown' (prolazi), a ne 'ranging'.
  const flatByAtr = emaSepAtr !== null && emaSepAtr < FLAT_EMA_SEP_ATR;
  const flatByPct = emaSepAtr === null && emaSepPct !== null && emaSepPct < FLAT_EMA_SEP_PCT;
  if (flatByAtr || flatByPct) {
    const bits: string[] = [
      `EMA20/50 are glued together — ${describeEmaSeparation(emaSepAtr, emaSepPct)}` +
        (flatByAtr ? ` < ${FLAT_EMA_SEP_ATR}×ATR (flat)` : ` < ${FLAT_EMA_SEP_PCT}% (flat)`),
    ];
    if (chopRatio !== null) bits.push(`direction-flip ratio ${chopRatio.toFixed(2)}`);
    if (atrEfficiency !== null) bits.push(`ATR efficiency ${atrEfficiency.toFixed(2)}`);
    if (trend) bits.push(`trend ${trend}`);
    return { regime: 'ranging', reason: bits.join(', '), signals };
  }

  // 3. Jasno trending: EMA razdvojene, bez chop signala.
  const trendingByAtr = emaSepAtr !== null && emaSepAtr >= TRENDING_EMA_SEP_ATR;
  const trendingByPct = emaSepAtr === null && emaSepPct !== null && emaSepPct >= TRENDING_EMA_SEP_PCT;
  if (trendingByAtr || trendingByPct) {
    const bits = [
      `EMA20/50 separated ${describeEmaSeparation(emaSepAtr, emaSepPct)} ` +
        `(≥${TRENDING_EMA_SEP_ATR}×ATR for this style)`,
    ];
    if (atrEfficiency !== null) bits.push(`ATR efficiency ${atrEfficiency.toFixed(2)} (follow-through)`);
    if (chopRatio !== null) bits.push(`direction-flip ratio ${chopRatio.toFixed(2)}`);
    bits.push('no whipsaw');
    return { regime: 'trending', reason: bits.join(', '), signals };
  }

  // 4. Neubedljivo (između flat i trending pragova) — FAIL-OPEN, ne blokira.
  return {
    regime: 'unknown',
    reason:
      `inconclusive EMA separation ${describeEmaSeparation(emaSepAtr, emaSepPct)} ` +
      `(needs ≥${TRENDING_EMA_SEP_ATR}×ATR to confirm a trend)` +
      (atrEfficiency !== null ? `, ATR efficiency ${atrEfficiency.toFixed(2)}` : '') +
      (chopRatio !== null ? `, direction-flip ratio ${chopRatio.toFixed(2)}` : ''),
    signals,
  };
}

/** Ljudski čitljiv prikaz EMA separacije — ×ATR kada je poznat, inače % cene. */
function describeEmaSeparation(emaSepAtr: number | null, emaSepPct: number | null): string {
  if (emaSepAtr !== null) {
    return `${emaSepAtr.toFixed(2)}×ATR` + (emaSepPct !== null ? ` (${emaSepPct.toFixed(3)}% of price)` : '');
  }
  return emaSepPct !== null ? `${emaSepPct.toFixed(3)}% of price` : 'n/a';
}

/** Sirovi signali režima — izlažu se u rezultatu da log kaže TAČNO šta je palo. */
export interface MarketSignals {
  /** EMA20/50 separacija u % cene (fallback kriterijum, instrument-zavisan). */
  emaSepPct: number | null;
  /** Ista separacija izražena u × ATR(14) — primarni, instrument-agnostički kriterijum. */
  emaSepAtr: number | null;
  chopRatio: number | null;
  atrEfficiency: number | null;
  trend: string | null;
  thresholds: {
    trendingEmaSepPct: number;
    flatEmaSepPct: number;
    trendingEmaSepAtr: number;
    flatEmaSepAtr: number;
    chopRatio: number;
    chopAtrEfficiency: number;
  };
}

/**
 * ATR-efficiency = neto pokret / ukupan pređeni put. 0 = čist chop, 1 = čist trend.
 *
 * Meri se OD close-a do close-a (high/low bi naduvali put u svakoj sveći i učinili
 * range nevidljivim). Vraća `null` kada nema dovoljno sveća — ne izmišljamo broj.
 */
export function computeAtrEfficiency(
  candles: { high: number; low: number; close: number }[] | undefined,
  windowSize = 15
): number | null {
  const cs = (candles || []).filter(
    (c) => Number.isFinite(c?.close) && Number.isFinite(c?.high) && Number.isFinite(c?.low)
  );
  if (cs.length < 6) return null;
  const win = cs.slice(-windowSize);
  const net = Math.abs(win[win.length - 1].close - win[0].close);
  let path = 0;
  for (let i = 1; i < win.length; i++) {
    path += Math.abs(win[i].close - win[i - 1].close);
  }
  if (path <= 0) return null;
  return net / path;
}

// ================================================
// GLAVNA FUNKCIJA
// ================================================

/**
 * Izvrši node funnel za dati setup BEZ LLM-a.
 *
 * Node računa SL/TP (preko `calculateSLTP`), proverava hard filtere i
 * klasifikuje setup u: 'reject' | 'accept' | 'gray_zone'.
 *
 * - 'reject'   → LLM se NE poziva; node odbacuje setup.
 * - 'accept'   → čist slučaj; node prihvata BEZ LLM-a (može odmah da izvrši).
 * - 'gray_zone' → LLM se poziva kao filter; node zatim PONOVO proverava sve.
 */
export function nodeDecisionFunnel(input: NodeFunnelInput): NodeFunnelResult {
  const { direction, entryPrice, atr } = input;
  const targetRR = Math.max(input.targetRR || 2.0, 1.1); // hard floor 1.1

  // ================================================
  // KORAK A: Node izračunava SL/TP (node bira sve cene — LLM nikad ne vraća cene)
  // ================================================
  const sltp = calculateSLTP({
    direction,
    entryPrice,
    atr: atr > 0 ? atr : entryPrice * 0.001,
    marketCtx: input.marketCtx,
    riskRewardRatio: targetRR,
    tradingStyle: input.tradingStyle,
    maxStructuralSLDistance: input.maxStructuralSLDistance,
    spread: input.spread,
  });

  // aktualni RR iz izračunatog SL/TP-a
  let actualRR = 0;
  if (sltp.stopLoss && sltp.takeProfit) {
    const risk = Math.abs(entryPrice - sltp.stopLoss);
    const reward = Math.abs(sltp.takeProfit - entryPrice);
    actualRR = risk > 0 ? reward / risk : 0;
  }

  // ================================================
  // KORAK B: HARD FILTERI (node — pre LLM-a)
  // ================================================
  // 1. SL van stil-capa → odbaci (setup "rastegnut" — ne pristaje timeframu).
  if (sltp.rejected || !sltp.stopLoss || !sltp.takeProfit) {
    return {
      classification: 'reject',
      reason: sltp.rejectReason || `SL/TP out of style "${input.tradingStyle || 'default'}" bounds — zone too far from entry.`,
      rejectCategory: 'sl_out_of_bounds',
      confidence: 0,
      actualRR,
      sltp,
    };
  }

  // 2. RR < 1:1 → odbaci (nikad ne ulazimo sa negativnim/ravnim RR).
  if (actualRR < 1.0) {
    return {
      classification: 'reject',
      reason: `Actual RR 1:${actualRR.toFixed(2)} is below the hard minimum 1:1 — trade not worth the risk.`,
      rejectCategory: 'rr_below_min',
      confidence: 0,
      actualRR,
      sltp,
    };
  }

  // 2b. TROŠAK U R — spread (+ komisija) ne sme da pojede previše planiranog rizika.
  //
  // Ovo je filter koji scalping najviše treba: kod 5m ulaza spread je realno 10-40%
  // RR-a, pa trejd sa RR 1.4 može biti neto gubitnik i kad je smer tačan. Prag je iz
  // STYLE_PROFILES (`maxCostR`) i skalira sa rizikom — nije vezan za instrument.
  // Kada spread nije poznat, filter se preskače (nikad se ne odbija naslepo).
  //
  // INSTRUMENT-AGNOSTIČNOST (popravljeno)
  // ------------------------------------
  // Pored `maxCostR` postoji i STRUKTURNA granica: ako je spread sam po sebi širi od
  // polovine SL-a koji stil dozvoljava, trejd nije izvodljiv ni sa idealnim stopom —
  // svaki ulaz bi platio preko polovine rizika na spread. Ranije se to manifestovalo
  // kao `cost_too_high` na instrumentima sa nepovoljnim spread/ATR odnosom (silver,
  // ETH) uz razlog koji je pominjao samo procenat — bez podatka koji je signal pao.
  // Sada log imenuje SVE komponente (costR, spread/ATR, spread u odnosu na SL).
  const spreadInput = Number(input.spread);
  if (Number.isFinite(spreadInput) && spreadInput > 0 && sltp.stopLoss) {
    const riskDistance = Math.abs(entryPrice - sltp.stopLoss);
    const { costR, spreadR } = costInR(spreadInput, riskDistance, Number(input.commissionPerUnit) || 0);
    const profile = getStyleProfile(input.tradingStyle);
    // Koliko je spread veliki u odnosu na volatilnost timeframe-a.
    const spreadInAtr = atr > 0 ? spreadInput / atr : null;
    const costPct = (costR * 100).toFixed(0);
    const breakdown =
      `spread ${spreadInput} is ${costPct}% of the ${riskDistance.toFixed(6)} risk` +
      (spreadInAtr !== null ? ` (spread/ATR ${spreadInAtr.toFixed(2)})` : '') +
      `; max ${(profile.maxCostR * 100).toFixed(0)}% for style "${normalizeStyle(input.tradingStyle)}"` +
      `, spread component ${(spreadR * 100).toFixed(0)}%`;
    if (riskDistance > 0 && costR > profile.maxCostR) {
      return {
        classification: 'reject',
        reason: `Cost too high: ${breakdown} — the stop is too tight relative to the spread.`,
        rejectCategory: 'cost_too_high',
        confidence: 0,
        actualRR,
        sltp,
        marketSignals: {
          // Dijagnostika za UI/rezime: koji instrument/rezim je pojeo budžet.
          spreadCostR: costR,
          maxCostR: profile.maxCostR,
          spreadInAtr,
        } as any,
      };
    }
  }

  // 3. TRADING-TIMEFRAME trend PROTIV smera → odbaci (osim kada je trend režim 'off').
  //
  // Arhitektura: trend PRIMARNOG timeframe-a (timeframe na kom strategija trguje) je
  // JEDINI trend koji sme da blokira ulaz. Viši timeframe je KONTEKST za definisanje
  // zona (gde struktura/S-D zone žive) — nikada ne odbija; ako je protiv, samo snizava
  // confidence (vidi KORAK C). Zato se ovde NE traži "oba protiv" kao ranije.
  //
  // `trendMode: 'off'` isključuje ovaj filter (trend tada samo utiče na confidence).
  const trendModeForGate = resolveTrendModeForStyle(input);
  if (trendModeForGate !== 'off' && isTrendAgainst(input.primaryTrend, direction)) {
    return {
      classification: 'reject',
      reason:
        `Trading-timeframe trend (${input.primaryTrend}) is AGAINST ${direction} direction. ` +
        `(Higher TF "${input.higherTrend || 'n/a'}" is zone context only and cannot override the trading timeframe.)`,
      rejectCategory: 'primary_trend_against',
      confidence: 0,
      actualRR,
      sltp,
    };
  }

  // 4. RR target hard floor — per-strategy opt-in ("no exceptions" minimum RR).
  if (input.enforceTargetRR && actualRR < targetRR - 1e-9) {
    return {
      classification: 'reject',
      reason: `Actual RR 1:${actualRR.toFixed(2)} is below the strategy's required minimum 1:${targetRR.toFixed(2)} (enforce-target-RR ON).`,
      rejectCategory: 'rr_below_target',
      confidence: 0,
      actualRR,
      sltp,
    };
  }

  // 5. Trend-following (per-strategy, `trendMode`) — primenjuje se SAMO na
  //    TRADING timeframe (primarni trend). Viši TF se ovde NE koristi (kontekst je
  //    za zone; ako je protiv, samo snizava confidence u KORAK C).
  //      'off'    → ništa ne odbija
  //      'soft'   → odbija samo ako je primarni trend PROTIV ('neutral' prolazi)  ← default
  //      'strict' → traži da primarni trend bude EKSPLICITNO usklađen ('neutral' = fail)
  const trendMode = resolveTrendModeForStyle(input);
  if (trendMode !== 'off') {
    const primaryAgainst = isTrendAgainst(input.primaryTrend, direction);
    const primaryConfirmed = isTrendConfirmedAligned(input.primaryTrend, direction);

    if (trendMode === 'soft' && primaryAgainst) {
      return {
        classification: 'reject',
        reason: `Trend mode SOFT: trading-timeframe trend "${input.primaryTrend}" is against ${direction} (neutral/unknown would pass).`,
        rejectCategory: 'primary_trend_against',
        confidence: 0,
        actualRR,
        sltp,
      };
    }
    if (trendMode === 'strict' && !primaryConfirmed) {
      return {
        classification: 'reject',
        reason: `Trend mode STRICT: trading-timeframe trend "${input.primaryTrend || 'unknown'}" is not confirmed aligned with ${direction} (neutral/unknown does not pass).`,
        rejectCategory: 'trend_not_confirmed',
        confidence: 0,
        actualRR,
        sltp,
      };
    }
  }

  // 6. Confirmation candle — per-strategy opt-in. Require the just-closed candle to
  // (a) close in the trade direction AND beyond the previous candle's close, and
  // (b) close on the rejection side of its own range — i.e. show an actual
  //     rejection, not just a directional close. (b) is generic (close position in
  //     range), not a hardcoded candle pattern, so it stays strategy-agnostic.
  //
  // NAPOMENA — dve stvari su ranije činile ovaj gate praktično neprobojnim:
  //
  //  1. INTRA-CANDLE EVENT. Kada sveća nije zatvorena, `price-engine` šalje
  //     sintetičku sveću O=H=L=C=midPrice. Za nju je `close > open` FALSE, pa je
  //     gate uvek odbijao ("did not close in the DIRECTION direction"). Takva
  //     sveća ne nosi nikakvu price-action informaciju — gate se PRESKAČE.
  //
  //  2. POREĐENJE SVEĆE SA SOBOM. Kada `prevCandle` slučajno bude ista sveća kao
  //     `lastCandle`, `close > prev.close` je nemoguće i gate odbija bez razloga.
  //     Taj slučaj takođe PRESKAČEMO (nema podataka za potvrdu).
  //
  // Prag za "jasno odbijanje" je 0.40 (ne 0.50): realna sveća sa normalnim wick-om
  // često zatvori na 42-48% svog opsega iako je očigledno bullish/bearish. Traženje
  // gornje/donje polovine je odbijalo tačno one sveće koje korisnik vidi kao ulaz.
  if (input.requireConfirmationCandle) {
    const curr = input.lastCandle;
    const prev = input.prevCandle;
    // Nema price-action podataka → ne odbijaj (fail-open). Sintetička intra-candle
    // sveća ima high === low; ona ne može da potvrdi NIŠTA.
    const hasRange = !!curr && Number.isFinite(curr.high) && Number.isFinite(curr.low)
      && curr.high - curr.low > 0;
    const sameAsPrev = !!curr && !!prev && curr.open === prev.open && curr.close === prev.close
      && curr.high === prev.high && curr.low === prev.low;
    if (curr && prev && hasRange && !sameAsPrev) {
      const confirmed =
        direction === 'BUY'
          ? curr.close > curr.open && curr.close > prev.close
          : curr.close < curr.open && curr.close < prev.close;
      const closePosition = assessClosePosition(curr, direction);
      if (!confirmed || closePosition < CONFIRMATION_CLOSE_POSITION_MIN) {
        return {
          classification: 'reject',
          reason: !confirmed
            ? `Confirmation candle required: the last candle did not close in the ${direction} direction beyond the previous candle (no confirmation).`
            : `Confirmation candle required: the last candle closed with direction but did not reject — close is only ${(closePosition * 100).toFixed(0)}% of the way toward ${direction === 'BUY' ? 'the high' : 'the low'} (needs ≥${(CONFIRMATION_CLOSE_POSITION_MIN * 100).toFixed(0)}%).`,
          rejectCategory: 'confirmation_candle',
          confidence: 0,
          actualRR,
          sltp,
        };
      }
    }
  }

  // 7. Avoid ranging/choppy market — per-strategy opt-in.
  //    REJECT only a CONFIRMED ranging/choppy regime (chop or glued EMA); an
  //    inconclusive 'unknown' regime FAILS OPEN. See the gate block below.
  // ================================================
  // GATE: avoidRangingMarket (per-strategy opt-in)
  // ================================================
  //    FAIL-OPEN: odbija SAMO potvrđen range/chop. 'unknown' (neubedljiva EMA
  //    separacija — između flat i trending praga) PROLAZI, jer je to najčešće
  //    stanje tržišta i ranija fail-CLOSED verzija je blokirala skoro svaki ulaz.
  //
  //    Istorija ovog gate-a:
  //      · fail-OPEN na 'unknown' (bea81d8) → korisnik je ulazio u range jer je
  //        detekcija bila preblaga;
  //      · fail-CLOSED + pragovi podignuti 3-4× (bff3922) → gate je postao
  //        NEPROBOJAN (0.30% = 32 pips EMA rascepa na 5m EURUSD, $7.95 na zlatu),
  //        pa je korisnik imao 1 ulaz u 2 dana iako ručno nalazi setup-e.
  //    Sada: pragovi su realni i mereni u ×ATR, a 'unknown' prolazi. Chop ostaje
  //    tvrdo blokiran — to je jedino stanje u kom se setup sistemski ne plaća.
  if (input.avoidRangingMarket) {
    const regime = assessMarketRegime(input.marketCtx, entryPrice, input.tradingStyle, atr);
    if (regime.regime === 'ranging') {
      const why = `market is ranging/choppy (${regime.reason})`;
      return {
        classification: 'reject',
        reason: `Avoid-ranging ON: ${why}. Waiting for a confirmed trending market.`,
        rejectCategory: 'ranging_market',
        confidence: 0,
        actualRR,
        sltp,
        marketSignals: regime.signals,
      };
    }
  }

  // ================================================
  // KORAK C: Procena jačine (node, bez LLM-a)
  // ================================================
  const primaryAligned = isTrendAligned(input.primaryTrend, direction);
  const higherAligned = isTrendAligned(input.higherTrend, direction);
  const fullyAligned = primaryAligned && higherAligned;
  // Viši TF je KONTEKST (za zone), ne filter: ako je eksplicitno protiv, samo
  // umanjujemo confidence — nikada ne odbijamo zbog njega.
  const higherAgainst = isTrendAgainst(input.higherTrend, direction);
  // Za trendMode 'off' trend ne sme da blokira ni ACCEPT.
  const primaryAgainstForAccept = isTrendAgainst(input.primaryTrend, direction);

  const strength = input.zoneStrength || 'moderate';
  const wick = assessWick(input.lastCandle, direction);

  // ================================================
  // KORAK C: Node confidence (bez LLM-a) — skala 0-95
  // ================================================
  // REDIZAJNIRANO zbog `minConfidence` gate-a (default 75). Stara skala je bila
  // base 55 + max 10 (trend) + 15 (jaka zona) + wick, clamp [20, 95] — pa je
  // DOBAR setup realno dosezao samo ~80, a tipičan "moderate zone + aligned
  // trend" ostajao na 65-70. Uz prag 75 to bi značilo da node-accept skoro nikad
  // ne prolazi, a da se pri tom ne zna da li je setup loš ili skala preuska.
  //
  // Nova skala razdvaja "prosečno" od "dobro":
  //   base 45                     (slab, ništa ne potvrđeno)
  //   + 8  wick ≥ 65 / + 14 wick ≥ 75     (price-action reakcija)
  //   + 20 jaka zona / + 10 srednja / 0 slaba
  //   + 12 oba TF usklađena / + 6 samo primarni
  //   - 10 viši TF eksplicitno protiv
  //   - 12 chop detektovan (chopRatio/ATR-efficiency preko praga)
  //   - 8  SL/TP nije mogao biti postavljen (sltp.rejected)
  //
  // Rezultat: trend + jaka zona + dobra sveća → 91-95; prosečno → 55-70;
  // chop/loše → ≤ 50. Prag 75 tada zaista znači "iznad proseka".
  const regime = assessMarketRegime(input.marketCtx, entryPrice, input.tradingStyle, atr);
  const isChoppy = regime.regime === 'ranging';

  let confidence = 45; // base — bez ijedne potvrde
  // Price-action (wick reakcija na ivici zone)
  if (wick >= 75) confidence += 14;
  else if (wick >= 65) confidence += 8;
  else if (wick < 35) confidence -= 6;
  // Jačina zone
  if (strength === 'strong') confidence += 20;
  else if (strength === 'moderate') confidence += 10;
  // Trend alignment — primarni je bitniji od višeg TF-a
  if (fullyAligned) confidence += 12;
  else if (primaryAligned) confidence += 6;
  if (higherAgainst) confidence -= HIGHER_TREND_AGAINST_CONFIDENCE_PENALTY;
  // Choppy tržište objektivno smanjuje šansu da se TP dosegne
  if (isChoppy) confidence -= 12;
  // Bez validnog SL/TP nema pouzdane ocene setup-a
  if (sltp.rejected || !sltp.stopLoss || !sltp.takeProfit) confidence -= 8;

  confidence = Math.min(95, Math.max(20, Math.round(confidence)));

  // ================================================
  // KORAK D: KLASIFIKACIJA
  // ================================================

  // PENDING CHECKLISTA — prisiljavam GRAY ZONE (nikad čist ACCEPT).
  // Ako postoje neoznačene pending stavke, njih Node ne može nijedno
  // deterministički da proveri (semantičke su). Da ne bi ostale
  // preskočene, setup OBAVEZNO ide kroz LLM filter u sivoj zoni.
  const pendingChecklistCount = input.pendingChecklistCount || 0;
  const hasPendingChecklist = pendingChecklistCount > 0;

  // IVI slučaj: RR >= target + USKLAĐEN TRADING TF + jaka zona ILI jaka price-action
  // wick reakcija → ACCEPT bez LLM-a.
  // ("jaka zona/wick" iz dogovorenog dizajna znači: snažna zona ILI jasna wick reakcija.)
  // ACCEPT je moguć SAMO kada checklista nema pending stavki —
  // inače bismo preskočili proveru semantičkih stavki.

  // ⚡ TUNED (node-decision): Ranije je ACCEPT tražio `strength === 'strong' || wick >= 75`,
  // pa je gotovo SVAKI setup (većina zona je 'moderate', wick retko >= 0.6) padao u
  // gray_zone i morao kroz LLM — što je često dovodilo do odbijanja i nula trejdova.
  //
  // Ublaženo da bi realni trejdovi mogli da prođu bez preteranog LLM-a, a da se
  // sigurnost hard-filtera (SL cap, RR >= target, trend protiv) u potpunosti zadrži:
  //   - jeftiniji prag za wick (>= 60 umesto >= 75)
  //   - 'moderate' zona + pristojna wick reakcija sada NIJE automatski ubija u gray.
  // Viši TF se tretira kao neutralan kad je 'unknown'/nedostupan (već je tako kroz
  // isTrendAligned), pa nedostatak višeg TF-a ne mora da blokira ACCEPT.
  // Trend za ACCEPT traži samo PRIMARNI (trading) timeframe da bude usklađen —
  // viši TF je kontekst za zone i ne sme da spusti dobar setup u gray zone.
  const strongZoneOrWick = strength === 'strong' || wick >= 60;
  // Sa `trendMode: 'off'` trend ne sme da utiče NI na ACCEPT odluku (samo na confidence),
  // pa se tada zahteva samo da trend nije protiv.
  const primaryOkForAccept = trendMode === 'off' ? !primaryAgainstForAccept : primaryAligned;

  // ACCEPT mora sam da nosi prag pouzdanosti (CONFIDENCE GATE).
  //
  // Bez ovoga je node mogao klasifikovati setup kao 'accept' sa izmerenim
  // confidence-om 51-67, a `confidence-gate` ga je odmah posle odbijao — dakle
  // node je tvrdio "čist slučaj" za setup koji sistem ne bi pustio. ACCEPT treba
  // da znači "ovaj setup bi prošao i bez LLM-a", pa ocena koja ne dostiže
  // korisnikov prag NIJE čist slučaj: ide u gray_zone (LLM kao filter) ili se
  // odbija kasnije u gate-u ako ni LLM ne podigne pouzdanost.
  const acceptClearsConfidenceGate = confidence >= (input.minConfidence ?? 0);
  const clearAccept =
    actualRR >= targetRR &&
    primaryOkForAccept &&
    strongZoneOrWick &&
    !hasPendingChecklist &&
    acceptClearsConfidenceGate;

  if (hasPendingChecklist) {
    // Prisilno GRAY ZONE zbog pending checkliste — LLM će proveriti
    // semantičke stavke (npr. "čekaj pinbar") koje node ne ume.
    const grayParts: string[] = [`${pendingChecklistCount} pending checklist item(s)`];
    if (actualRR < targetRR) grayParts.push(`RR 1:${actualRR.toFixed(2)} < target 1:${targetRR.toFixed(1)}`);
    if (!fullyAligned) grayParts.push(`trend partial (primary ${input.primaryTrend}, higher ${input.higherTrend || 'n/a'})`);
    if (strength !== 'strong') grayParts.push(`zone ${strength}`);
    if (wick < 60) grayParts.push(`wick ${wick}`);

    return {
      classification: 'gray_zone',
      reason: `Gray zone (pending checklist) — LLM filter needed: ${grayParts.join('; ') || 'mixed signals'}.`,
      rejectCategory: 'none',
      confidence,
      actualRR,
      sltp,
    };
  }

  if (clearAccept) {
    return {
      classification: 'accept',
      reason:
        `Clear setup: RR 1:${actualRR.toFixed(2)} ≥ target 1:${targetRR.toFixed(1)}, ` +
        `trend aligned (primary ${input.primaryTrend}, higher ${input.higherTrend || 'n/a'}), ` +
        `strong zone + wick ${wick}. Node accepts without LLM.`,
      rejectCategory: 'none',
      confidence,
      actualRR,
      sltp,
    };
  }

  // Sve ostalo što je prošlo hard filtere = GRAY_ZONE → pozovi LLM.
  const grayParts: string[] = [];
  if (actualRR < targetRR) grayParts.push(`RR 1:${actualRR.toFixed(2)} < target 1:${targetRR.toFixed(1)}`);
  if (!fullyAligned) grayParts.push(`trend partial (primary ${input.primaryTrend}, higher ${input.higherTrend || 'n/a'})`);
  if (strength !== 'strong') grayParts.push(`zone ${strength}`);
  if (wick < 60) grayParts.push(`wick ${wick}`);

  return {
    classification: 'gray_zone',
    reason: `Gray zone — LLM filter needed: ${grayParts.join('; ') || 'mixed signals'}.`,
    rejectCategory: 'none',
    confidence,
    actualRR,
    sltp,
  };
}

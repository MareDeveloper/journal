/**
 * SL WIDTH POLICY — minimalna širina stop lossa, skalirana po veličini naloga.
 *
 * WHY THIS EXISTS
 * ---------------
 * Mali nalozi su gubili trejdove na dva načina, oba iz istog korena — SL je bio
 * preblizu tržišnom šumu:
 *
 *   Incident: crude oil, nalog $50–60. Entry 100.693, SL 100.5 → distanca 0.19,
 *   što je MANJE od tipičnog range-a jedne 15m sveće. Normalan retracement je
 *   izbacio poziciju pre nego što se trend nastavio, iako je setup bio ispravan.
 *
 * Ništa u `sl-tp-calculator.ts` nije sprečavalo tako uzak SL: `1.5 × ATR` je
 * istovremeno bio PREPORUKA i CAP (`STYLE_SL_CAP_MULTIPLIER`), pa se stop nije
 * mogao proširiti dalje — a kada bi struktura izašla preko cap-a, stop se
 * SKRAĆIVAO na cap. Rezultat: što je nalog manji, to je stop bio bliži (jer je
 * veličina pozicije bila manja), pa je i najmanji šum izbacivao trejd.
 *
 * PRAVILO
 * -------
 * Širina stopa se skaluje po BALANSU, nikad po instrumentu (kao u
 * `style-profile.ts` — sve u jedinicama koje su instrument-agnostične):
 *
 *   factor(bal) = clamp(1.0, 3.0, 1500 / max(bal, 500))
 *   effectiveSLmult = 1.5 (RECOMMENDED_ATR_MULTIPLIER) × factor(bal)
 *
 *   $50   → 4.50× ATR (clamp)   $500  → 4.50× ATR (clamp)
 *   $750  → 3.00× ATR           $999  → 2.25× ATR
 *   $1000 → 2.25× ATR           $1500 → 1.50× ATR  (standardno)
 *   $2000+ → 1.50× ATR          (> $1500 = nema proširenja)
 *
 * Formula je NAMERNO neprekidna kroz granicu od $1000 — nema skoka u širini
 * stopa između dva susedna balansa ($999.9 → 2.2502×, $1000 → 2.2500×). Tvrd
 * cutoff (boost samo ispod $1000) bi napravio 50% skok na granici.
 *
 * FEASIBILITY GUARD
 * -----------------
 * Širi stop = manja pozicija (`size = riskAmount / slDistance`). Ako bi stop
 * postao toliko širok da risk-correct size padne ispod brokerovog `minDealSize`,
 * trejd se ne bi mogao izvršiti po zadatom risk %. U tom slučaju se širina
 * OGRANIČAVA na `maxFeasibleSL = riskAmount / minDealSize` — što je šire
 * moguće, a da trejd još uvek postoji. To nije bug: US500 sa `minDealSize 1`
 * na $50 nalogu fizički ne može da nosi ni 1.5× ATR stop uz 1% rizika.
 *
 * Politika NIKAD ne povećava rizik: samo pomera stop DALJE od entry-ja, a
 * postojeći sizing drži `size × slDistance ≤ riskAmount`.
 */

/** Preporučeni ATR multiplikator — isti broj kao u sl-tp-calculator.ts. */
const RECOMMENDED_ATR_MULTIPLIER = 1.5;

/** Ispod ovog balansa nalog se tretira kao "mali". */
export const SMALL_ACCOUNT_THRESHOLD = 1000;

/** Gornji limit faktora po balansu. */
export const MAX_ACCOUNT_SL_FACTOR = 3.0;
/**
 * Donji limit faktora = standardno ponašanje (nema proširenja).
 *
 * MORA biti 1.0, a ne 1.5: faktor se MNOŽI sa RECOMMENDED_ATR_MULTIPLIER (1.5), pa
 * bi donji limit od 1.5 dao 2.25× ATR čak i na nalogu od $10k. Sa 1.0 veliki
 * nalozi zadržavaju tačno staro ponašanje (1.5× ATR).
 */
export const MIN_ACCOUNT_SL_FACTOR = 1.0;
/** Brojilac formule `1500 / balance`: $1500 → 1.0 (standardno, nema proširenja). */
const FACTOR_NUMERATOR = 1500;
/** Donji limit balansa u imeniocu — sprečava deljenje nulom. */
const MIN_BALANCE_FOR_FACTOR = 500;
/** Safety margin za brokerov minStopDistance (isto kao adjustSltpForMinStopDistance). */
const BROKER_MIN_STOP_MARGIN = 1.1;

export type SlFloorSource =
  /** Samo ATR preporuka (1.5× ATR) — nema proširenja. */
  | 'atr'
  /** Proširenje zbog malog naloga (ova politika). */
  | 'small_account'
  /** Brokerov minimalni stop (`minStopDistance`), uvećan za safety margin. */
  | 'broker_min'
  /** Spread floor (preuzet iz STYLE_PROFILES). */
  | 'spread'
  /** Nema podataka — floor se ne primenjuje. */
  | 'none';

export interface SlWidthInput {
  /** Pravi ATR timeframe-a (u jedinicama cene). */
  atr: number;
  /** Balans naloga u account valuti. */
  accountBalance: number;
  /** Rizik u account valuti za ovaj trejd (`balance × riskPercent / 100`). */
  riskAmount: number;
  /** Brokerov minimum deal size za instrument (0/undefined = nepoznat). */
  minDealSize?: number;
  /** Brokerov minimalni stop distance u jedinicama cene (0/undefined = nepoznat). */
  minStopDistance?: number;
  /** Live spread (ask − bid). */
  spread?: number;
  /** Iz STYLE_PROFILES; koristi se samo uz `spread`. */
  minSlSpreadMult?: number;
  /**
   * Maksimalna SL distanca koju stil dozvoljava (`slCapAtr × ATR`). Kada je
   * prosleđena, floor se CLAMP-uje na `slFloorCapShare × maxSlDistance` — floor
   * nikad ne sme da probije cap, jer bi to odbilo validan trejd samo zato što je
   * spread širi od ATR-a (kolizija floor vs cap).
   */
  maxSlDistance?: number;
  /** Deo `maxSlDistance`-a koji floor sme da zauzme (STYLE_PROFILES.slFloorCapShare). */
  slFloorCapShare?: number;
  /** Per-user opt-out iz small-account proširenja. */
  smallAccountBoost?: boolean;
}

export interface SlWidthResult {
  /** Minimalna SL distanca od entry-ja (u jedinicama cene). 0 = ne primenjuje se. */
  slFloor: number;
  /** Koji kandidat je pobedio (max od svih prepreka). */
  floorSource: SlFloorSource;
  /** Da li je floor ograničen `maxFeasibleSL` (da trejd ne padne ispod minDealSize). */
  limitedByDealSize: boolean;
  /** Širina koju je politika htela pre ograničenja. */
  desiredFloor: number;
  /** `riskAmount / minDealSize` — najširi stop koji još daje validan size. */
  maxFeasibleSL: number;
  /** Faktor po balansu (1.5 = nema proširenja). */
  accountFactor: number;
  /** Efektivni ATR multiplikator (`1.5 × accountFactor`). */
  effectiveAtrMultiplier: number;
  /** Da li se nalog tretira kao mali. */
  smallAccount: boolean;
  /** Ljudski čitljiv razlog — ide direktno u log/UI. */
  detail: string;
}

/**
 * Faktor po balansu. Neprekidan kroz `SMALL_ACCOUNT_THRESHOLD`.
 * Vraća `MIN_ACCOUNT_SL_FACTOR` (1.5) za velike naloge — tj. nema proširenja.
 */
export function accountSlFactor(accountBalance: number): number {
  if (!Number.isFinite(accountBalance) || accountBalance <= 0) return MIN_ACCOUNT_SL_FACTOR;
  const denom = Math.max(accountBalance, MIN_BALANCE_FOR_FACTOR);
  const raw = FACTOR_NUMERATOR / denom;
  return Math.min(MAX_ACCOUNT_SL_FACTOR, Math.max(MIN_ACCOUNT_SL_FACTOR, raw));
}

/**
 * Izračunaj minimalnu SL distancu za dati nalog/instrument.
 *
 * Uzima MAX od svih kandidata (ATR floor, small-account proširenje, brokerov
 * minimum, spread floor) — stop mora da preživi NAJVEĆU prepreku. Zatim
 * ograničava na `maxFeasibleSL` da pozicija ne padne ispod minDealSize.
 */
export function resolveSlFloor(input: SlWidthInput): SlWidthResult {
  const {
    atr,
    accountBalance,
    riskAmount,
    minDealSize,
    minStopDistance,
    spread,
    minSlSpreadMult,
    maxSlDistance,
    slFloorCapShare,
    smallAccountBoost = true,
  } = input;

  const smallAccount =
    smallAccountBoost && Number.isFinite(accountBalance) &&
    accountBalance > 0 && accountBalance < SMALL_ACCOUNT_THRESHOLD;
  const accountFactor = smallAccount ? accountSlFactor(accountBalance) : MIN_ACCOUNT_SL_FACTOR;
  const effectiveAtrMultiplier = RECOMMENDED_ATR_MULTIPLIER * accountFactor;

  // Najširi stop koji još daje size ≥ minDealSize. Bez podatka = neograničeno.
  const maxFeasibleSL =
    minDealSize && minDealSize > 0 && riskAmount > 0
      ? riskAmount / minDealSize
      : Number.POSITIVE_INFINITY;

  // --- Kandidati -------------------------------------------------------------
  const candidates: { source: SlFloorSource; distance: number; note: string }[] = [];

  // 1. ATR floor — uvek prisutan kada imamo ATR (za velike naloge je 1.5× ATR).
  if (atr > 0) {
    candidates.push({
      source: 'atr',
      distance: atr * RECOMMENDED_ATR_MULTIPLIER,
      note: `${RECOMMENDED_ATR_MULTIPLIER}× ATR`,
    });
  }

  // 2. Small-account proširenje.
  if (smallAccount && atr > 0) {
    candidates.push({
      source: 'small_account',
      distance: atr * effectiveAtrMultiplier,
      note:
        `${effectiveAtrMultiplier.toFixed(2)}× ATR (` +
        `${RECOMMENDED_ATR_MULTIPLIER}× × ${accountFactor.toFixed(2)}x account factor ` +
        `for $${accountBalance.toFixed(2)} < $${SMALL_ACCOUNT_THRESHOLD})`,
    });
  }

  // 3. Brokerov minimalni stop (+ margin) — stop ispod ovoga broker odbija.
  if (Number.isFinite(minStopDistance) && (minStopDistance as number) > 0) {
    candidates.push({
      source: 'broker_min',
      distance: (minStopDistance as number) * BROKER_MIN_STOP_MARGIN,
      note: `broker minStopDistance ${minStopDistance} × ${BROKER_MIN_STOP_MARGIN} margin`,
    });
  }

  // 4. Spread floor — politika nikad ne sme da nadjača spread zaštitu.
  if (Number.isFinite(spread) && (spread as number) > 0 && minSlSpreadMult && minSlSpreadMult > 0) {
    candidates.push({
      source: 'spread',
      distance: (spread as number) * minSlSpreadMult,
      note: `${minSlSpreadMult}× spread (${spread})`,
    });
  }

  if (candidates.length === 0) {
    return {
      slFloor: 0,
      floorSource: 'none',
      limitedByDealSize: false,
      desiredFloor: 0,
      maxFeasibleSL: Number.isFinite(maxFeasibleSL) ? maxFeasibleSL : 0,
      accountFactor,
      effectiveAtrMultiplier,
      smallAccount,
      detail: 'SL width policy: no ATR / spread / broker data — no floor applied.',
    };
  }

  const winner = candidates.reduce((a, b) => (b.distance > a.distance ? b : a));
  let desiredFloor = winner.distance;

  // FLOOR vs CAP: floor nikad ne sme da probije stil-cap koji ga okružuje. Bez ovoga
  // je širi spread / brokerov minimum pravio floor > cap i `sl-tp-calculator` je
  // odbijao trejd ("SL too far") iako je setup validan — samo je spread bio širi od ATR-a.
  let floorClampedByCap = false;
  if (Number.isFinite(maxSlDistance) && (maxSlDistance as number) > 0) {
    const share =
      Number.isFinite(slFloorCapShare) && (slFloorCapShare as number) > 0
        ? Math.min(1, slFloorCapShare as number)
        : 1;
    const maxFloor = (maxSlDistance as number) * share;
    if (desiredFloor > maxFloor) {
      desiredFloor = maxFloor;
      floorClampedByCap = true;
    }
  }

  // --- Feasibility guard -----------------------------------------------------
  const limitedByDealSize = desiredFloor > maxFeasibleSL;
  const slFloor = limitedByDealSize ? maxFeasibleSL : desiredFloor;

  let detail = `SL floor ${slFloor.toFixed(6)} from ${winner.source} (${winner.note})`;
  if (floorClampedByCap) {
    detail +=
      ` [clamped from ${winner.distance.toFixed(6)} by the style cap ` +
      `${(maxSlDistance as number).toFixed(6)} × ${((slFloorCapShare as number) || 1).toFixed(2)} — ` +
      `a floor wider than the cap would reject a valid trade]`;
  }
  if (smallAccount) {
    detail +=
      ` — small account $${accountBalance.toFixed(2)} (< $${SMALL_ACCOUNT_THRESHOLD}): ` +
      `market-noise protection ${accountFactor.toFixed(2)}×`;
  }
  if (limitedByDealSize) {
    detail +=
      ` ⚠️ LIMITED from ${desiredFloor.toFixed(6)} to ${maxFeasibleSL.toFixed(6)} ` +
      `(risk $${riskAmount.toFixed(2)} / minDealSize ${minDealSize}) — a wider stop would ` +
      `size the position below the broker minimum. This account cannot carry the wider ` +
      `stop at this risk %.`;
  }

  return {
    slFloor,
    floorSource: winner.source,
    limitedByDealSize,
    desiredFloor,
    maxFeasibleSL: Number.isFinite(maxFeasibleSL) ? maxFeasibleSL : 0,
    accountFactor,
    effectiveAtrMultiplier,
    smallAccount,
    detail,
  };
}


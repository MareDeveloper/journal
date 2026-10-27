/**
 * SIZING GATE — može li ovaj trejd uopšte da postoji na ovom balansu?
 *
 * WHY THIS EXISTS
 * ---------------
 * Oba engine-a (Price Engine i Auto-Trader) imaju istu fizičku činjenicu:
 *
 *   size = riskAmount / SL_distance            (risk-correct size)
 *   size ≥ minDealSize                         (broker ne prima manje)
 *   SL_distance ≥ minStopDistance × margin     (broker ne prima uži stop)
 *
 * Iz toga sledi da je najširi stop koji nalog može da nosi:
 *
 *   maxAffordableSl = riskAmount / minDealSize
 *
 * Incident (auto-trader, CRUDE OIL SPOT, balans ~$60, risk 1.5%):
 *
 *   🔴 broker minimum 1 would risk 1.57% of your balance (your limit 1.5%).
 *      Needs balance ≥ $61 at this stop distance, or a tighter stop — this
 *      account can carry at most 0.88080 of stop distance.
 *
 * Poruka je bila dvostruko pogrešna:
 *   1. predlagala je "tighter stop", iako je broker taj isti stop VEĆ proširio
 *      na `minStopDistance` — uži stop broker odbija (`error.invalid.stoploss.minvalue`);
 *   2. `Needs balance ≥ $61` je izvedeno kao `riskAtMin / riskPercent * 100`
 *      i zanemaruje da je uzrok `minDealSize` (1 jedinica ≈ cela cena
 *      instrumenta), a ne balans.
 *
 * Ovaj helper daje JEDNU istinu za oba engine-a, umesto dve kopije iste
 * matematike (auto-trader.ts `maxAffordableSL` i price-engine.ts `cappedByDealSize`).
 *
 * GATE JE SAMO DIJAGNOSTIKA — nikad ne povećava rizik.
 * ---------------------------------------------------------------------------
 * `feasible` kaže da li se risk-correct size uklapa iznad brokerovog minimuma.
 * Kada nije, pozivalac radi JEDNU determinističnu korekciju (suzi SL na
 * `maxAffordableSl`, uz TP skaliran ISTIM R:R-om) ili preskače trejd. Ovaj modul
 * ne dodiruje SL/TP — samo računa granice.
 */

/**
 * Safety margin za brokerov `minStopDistance`.
 *
 * Isti broj kao `adjustSltpForMinStopDistance()` (ai-trader.ts) i
 * `BROKER_MIN_STOP_MARGIN` u sl-width-policy.ts: broker vraća stop tačno na
 * granici kao `minvalue` grešku, pa stop mora biti malo IZA granice.
 */
export const BROKER_MIN_STOP_MARGIN = 1.1;

/** Zašto trejd ne može da stane u risk %. */
export type SizeGateReason =
  /** Sve se uklapa — trejd može da ide. */
  | 'ok'
  /** Nedostaju podaci (minDealSize / riskAmount / SL distance) — nema osnova za presudu. */
  | 'unknown'
  /** Stop je legalan, ali broker minimum na toj distanci rizikuje više od risk %. */
  | 'below_min_deal_size'
  /**
   * Nijedan brokerov-legalan stop ne staje u risk %:
   * `minAllowedSl > maxAffordableSl`. Tu sužavanje stopa ne pomaže.
   */
  | 'physically_impossible';

export interface SizeGateInput {
  /** Rizik u account valuti (`balance × riskPercent / 100`). */
  riskAmount: number;
  /** Planirana SL distanca u jedinicama cene (`|entry − SL|`). */
  priceRisk: number;
  /** Brokerov minimum deal size (0/undefined = nepoznat). */
  minDealSize?: number;
  /** Brokerov minimalni stop distance u jedinicama cene (0/undefined = nepoznat). */
  minStopDistance?: number;
  /** Balans naloga — koristi se SAMO za procenat u logu (opciono). */
  accountBalance?: number;
}

export interface SizeGateResult {
  /** Da li risk-correct size staje iznad `minDealSize` na PLANIRANOM stopu. */
  feasible: boolean;
  /** Zašto nije (ili `'ok'` / `'unknown'`). */
  reason: SizeGateReason;
  /** `riskAmount / minDealSize` — najširi stop koji još daje size ≥ minDealSize. 0 = nepoznato. */
  maxAffordableSl: number;
  /** `minStopDistance × margin` — najuži stop koji broker prima. 0 = broker ne ograničava. */
  minAllowedSl: number;
  /**
   * `true` kada je `minAllowedSl > maxAffordableSl`: ni najuži dozvoljeni stop ne
   * staje u risk %. Sužavanje stopa tada NE pomaže — rešenje je veći risk %,
   * instrument sa manjim `minDealSize` ili veći balans.
   */
  physicallyImpossible: boolean;
  /** Koliko procenata balansa rizikuje SAMO broker minimum na planiranom stopu (0 = nepoznat balans). */
  minDealRiskPct: number;
  /** Ljudski čitljiv razlog — ide u server log (korisničku poruku sastavlja pozivalac). */
  detail: string;
}

/**
 * Proveri da li risk-correct size može da postoji za dati instrument/balans.
 *
 * Čista funkcija: ne baca greške, ne menja ulaz (lako se testira).
 */
export function assessSizeFeasibility(input: SizeGateInput): SizeGateResult {
  const { riskAmount, priceRisk } = input;
  const minDealSize = Number(input.minDealSize) || 0;
  const minStopDistance = Number(input.minStopDistance) || 0;
  const accountBalance = Number(input.accountBalance) || 0;

  // Bez risk budžeta / stopa / broker minimuma nema osnova za presudu — NE
  // blokiraj trejd zbog odsutnih podataka (pozivalac ima svoje guard-e za to).
  if (!(riskAmount > 0) || !(priceRisk > 0) || !(minDealSize > 0)) {
    const missing = [
      !(riskAmount > 0) ? 'riskAmount' : null,
      !(priceRisk > 0) ? 'priceRisk' : null,
      !(minDealSize > 0) ? 'minDealSize' : null,
    ].filter(Boolean);
    return {
      feasible: true,
      reason: 'unknown',
      maxAffordableSl: 0,
      minAllowedSl: 0,
      physicallyImpossible: false,
      minDealRiskPct: 0,
      detail: `sizing gate: missing ${missing.join(', ')} — no feasibility verdict`,
    };
  }

  const maxAffordableSl = riskAmount / minDealSize;
  const minAllowedSl = minStopDistance > 0 ? minStopDistance * BROKER_MIN_STOP_MARGIN : 0;

  // Rizik koji SAMO broker minimum pravi na planiranom stopu.
  const riskAtMin = minDealSize * priceRisk;
  const minDealRiskPct = accountBalance > 0 ? (riskAtMin / accountBalance) * 100 : 0;

  // Premalo? Poređenje je na ISTOJ skali: risk-correct size (manji od 1
  // minDealSize-a) naspram 1 minDealSize-a. `riskAtMin > riskAmount` ⇔
  // `priceRisk > riskAmount / minDealSize` — druga forma se koristi jer je
  // otporna na floating-point (deli se samo jednom).
  const undersized = priceRisk > maxAffordableSl * (1 + 1e-12);

  // Ključna razlika: ako broker VEĆ zahteva stop ≥ minAllowedSl, a ni ta
  // najuža distanca ne staje u budžet, sužavanje stopa je nemoguće.
  const physicallyImpossible = undersized && minAllowedSl > 0 && minAllowedSl > maxAffordableSl;

  let reason: SizeGateReason;
  if (!undersized) reason = 'ok';
  else if (physicallyImpossible) reason = 'physically_impossible';
  else reason = 'below_min_deal_size';

  let detail: string;
  if (reason === 'ok') {
    detail =
      `sizing gate OK: stop ${priceRisk.toFixed(5)} ≤ max affordable ${maxAffordableSl.toFixed(5)} ` +
      `(risk $${riskAmount.toFixed(2)} / minDealSize ${minDealSize})`;
  } else if (reason === 'physically_impossible') {
    detail =
      `sizing gate: NO legal stop fits — the widest stop this account can carry is ` +
      `${maxAffordableSl.toFixed(5)} (risk $${riskAmount.toFixed(2)} / minDealSize ${minDealSize}), ` +
      `but the broker requires at least ${minAllowedSl.toFixed(5)} ` +
      `(minStopDistance ${minStopDistance} × ${BROKER_MIN_STOP_MARGIN} margin). ` +
      `The smallest legal position (${minDealSize}) on that stop risks $${riskAtMin.toFixed(2)} ` +
      `— above the risk budget $${riskAmount.toFixed(2)}.`;
  } else {
    detail =
      `sizing gate: broker minimum ${minDealSize} at a ${priceRisk.toFixed(5)} stop risks ` +
      `$${riskAtMin.toFixed(2)} > budget $${riskAmount.toFixed(2)}. ` +
      `Stop must tighten to ≤ ${maxAffordableSl.toFixed(5)}` +
      (minAllowedSl > 0 ? ` (broker floor ${minAllowedSl.toFixed(5)} — still possible)` : '') +
      '.';
  }

  return {
    feasible: reason === 'ok',
    reason,
    maxAffordableSl,
    minAllowedSl,
    physicallyImpossible,
    minDealRiskPct,
    detail,
  };
}

/**
 * Ciljna SL distanca posle korekcije — najširi stop koji se još uklapa u risk %.
 *
 * Vraća `null` kada korekcija nije moguća:
 *   - gate je već propustio trejd (`reason === 'ok'` ili `'unknown'`),
 *   - brokerov floor je iznad dostupnog budžeta (`physicallyImpossible`).
 *
 * NAPOMENA: ovo je SAMO distanca stopa. Skaliranje TP-a po ISTOM R:R-u radi
 * `scaleTakeProfitForStopChange()` — R:R dolazi iz strategije korisnika
 * (1:2, 1:3 …) i nikad se ne hardkoduje.
 */
export function affordableStopDistance(input: SizeGateInput): number | null {
  const gate = assessSizeFeasibility(input);
  if (gate.reason === 'ok' || gate.reason === 'unknown') return null;
  if (gate.physicallyImpossible) return null;

  const target = gate.maxAffordableSl;
  if (!(target > 0)) return null;
  // Ciljni stop mora ostati bar na brokerovom flooru (sa marginom).
  if (gate.minAllowedSl > 0 && target < gate.minAllowedSl) return null;
  return target;
}

/**
 * Skaliraj TP proporcionalno promeni SL distance, čuvajući R:R.
 *
 * `rrMultiplier` NIJE hardkodovan — dolazi iz strategije (config / zone) ili iz
 * dinamičkog RR-a, isto kao u `sl-tp-calculator.ts` i
 * `adjustSltpForMinStopDistance()`. Ovde se R:R samo PROVERAVA (vraća `rrAfter`),
 * da korekcija ne može tiho da ga pokvari: skaliraju se OBE noge istim faktorom.
 *
 * @param direction     'BUY' | 'SELL'
 * @param entryPrice    ulazna cena
 * @param oldStopLoss   stop pre korekcije
 * @param newStopLoss   stop posle korekcije
 * @param oldTakeProfit TP pre korekcije
 * @param rrMultiplier  planirani R:R (iz strategije) — dokumentacija namere + verifikacija
 * @returns novi TP i izmereni R:R pre/posle korekcije
 */
export function scaleTakeProfitForStopChange(params: {
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  oldStopLoss: number;
  newStopLoss: number;
  oldTakeProfit: number;
  /** Planirani R:R — NIJE hardkodovan, dolazi iz strategije. Vidi `rrPreserved`. */
  rrMultiplier: number;
}): {
  takeProfit: number;
  rrBefore: number;
  rrAfter: number;
  /** R:R je ostao onakav kakav je bio pre korekcije (within rounding). */
  rrPreserved: boolean;
} {
  const { direction, entryPrice, oldStopLoss, newStopLoss, oldTakeProfit, rrMultiplier } = params;
  const isBuy = direction === 'BUY';

  const oldRisk = Math.abs(entryPrice - oldStopLoss);
  const newRisk = Math.abs(entryPrice - newStopLoss);
  const oldReward = Math.abs(oldTakeProfit - entryPrice);
  const rrBefore = oldRisk > 0 ? oldReward / oldRisk : 0;

  if (!(oldRisk > 0) || !(newRisk > 0)) {
    return { takeProfit: oldTakeProfit, rrBefore, rrAfter: rrBefore, rrPreserved: true };
  }

  const scale = newRisk / oldRisk;
  const newReward = oldReward * scale;
  const takeProfit = isBuy ? entryPrice + newReward : entryPrice - newReward;
  const rrAfter = newReward / newRisk;

  const round = (v: number) => Math.round(v * 100000) / 100000;
  const rounded = round(takeProfit);
  // R:R posle zaokruživanja TP-a na 5 decimala (isti precision kao sizing).
  const rrMeasured = newRisk > 0 ? Math.abs(rounded - entryPrice) / newRisk : rrAfter;
  const rrPreserved =
    rrBefore <= 0 ||
    Math.abs(rrMeasured - rrBefore) <= Math.max(1e-3, Math.abs(rrBefore) * 1e-3);
  // `rrMultiplier` se ne koristi za računanje — proporcionalno skaliranje čuva
  // R:R po konstrukciji. Ostaje potpisan da bi pozivalac eksplicitno pokazao
  // KOJI R:R se čuva (1:2, 1:3, dinamički), a ne hardkodovana vrednost.
  void rrMultiplier;

  return { takeProfit: rounded, rrBefore, rrAfter: rrMeasured, rrPreserved };
}

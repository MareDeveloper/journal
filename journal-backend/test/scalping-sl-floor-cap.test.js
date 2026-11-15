'use strict';
/**
 * SCALPING: kolizija SL floor-a i SL cap-a + zaokruživanje stopa.
 *
 * INCIDENT (testiranje na produkciji):
 *   "Trejdovi se odbijaju i sa nalozima koji imaju veliki kapital, sa porukom
 *    SL too far for scalping style."
 *
 * NALAZI
 * ------
 * 1) FLOOR vs CAP: `sl-tp-calculator` gradi stop kao
 *        slFloor = max(1.5×ATR, minSlSpreadMult×spread, brokerMin, smallAccount)
 *        cap     = slCapAtr × ATR
 *    a `slCapAtr` je za scalping BIO 1.5 — ista brojka kao ATR floor. Svaki floor
 *    iznad ATR-a (širi spread na silveru/ETH, brokerov minimum) probijao je cap i
 *    trejd je odbijen kao "SL too far". Balans nije bio faktor — spread je.
 *
 * 2) DUPLI SPREAD FLOOR: isti `minSlSpreadMult × spread` se primenjivao u
 *    `sl-tp-calculator` I u `resolveSlFloor`, pa su dva pravila o istom broju
 *    davala dve odluke (jedno je tvrdo odbijalo).
 *
 * 3) ROUNDING: `roundToNicePrice` je granulost birala po CENI, pa je EURUSD @1.0850
 *    zaokruživan na 0.01 → SL 1.08440 postajao 1.08000. Stop se širio sa 10 na 50
 *    pips (rizik 7× veći), a sizing je već bio izračunat za uži stop.
 *
 * Pokretanje: node --test test/scalping-sl-floor-cap.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json`)
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const {
  calculateSLTP,
  roundToNicePrice,
} = require(path.join(__dirname, '..', 'dist', 'src', 'services', 'sl-tp-calculator.js'));
const {
  getStyleProfile,
} = require(path.join(__dirname, '..', 'dist', 'src', 'services', 'style-profile.js'));

test('scalping: floor ostavlja cap-u prostor (slCapAtr > floor multiplikator)', () => {
  const p = getStyleProfile('scalping');
  assert.ok(p.slFloorCapShare > 0 && p.slFloorCapShare < 1, 'slFloorCapShare mora biti (0,1)');
  // ATR floor je fiksno 1.5×ATR (RECOMMENDED_ATR_MULTIPLIER u sl-width-policy).
  assert.ok(
    p.slCapAtr > 1.5,
    `cap ${p.slCapAtr}×ATR mora biti veći od ATR floor-a 1.5×ATR, inače se dodiruju`,
  );
});

test('REGRESIJA: silver/ETH-like spread ne odbija scalping (nema "SL too far")', () => {
  const p = getStyleProfile('scalping');
  const cases = [
    { name: 'silver-like', atr: 0.05, spread: 0.03 },
    { name: 'ETH-like', atr: 8, spread: 4 },
    { name: 'wide spread', atr: 0.1, spread: 0.2 },
  ];
  for (const c of cases) {
    const r = calculateSLTP({
      direction: 'BUY', entryPrice: 100, atr: c.atr, riskRewardRatio: 1.4,
      tradingStyle: 'scalping', spread: c.spread,
    });
    assert.strictEqual(r.rejected, undefined, `${c.name}: ne sme biti odbijen (${r.rejectReason || ''})`);
    const dist = Math.abs(100 - r.stopLoss);
    const cap = c.atr * p.slCapAtr;
    assert.ok(dist <= cap + 1e-9, `${c.name}: SL ${dist} prelazi cap ${cap}`);
  }
});

test('veliki nalog ne menja odluku (spread je uzrok, ne kapital)', () => {
  const p = getStyleProfile('scalping');
  for (const balance of [0, 500, 10_000, 250_000]) {
    const r = calculateSLTP({
      direction: 'BUY', entryPrice: 1.085, atr: 0.0008, riskRewardRatio: 1.4,
      tradingStyle: 'scalping', spread: 0.00012,
      ...(balance ? { accountBalance: balance, riskAmount: balance * 0.01, minDealSize: 1000 } : {}),
    });
    assert.strictEqual(r.rejected, undefined, `balance ${balance}: ne sme biti odbijen`);
    const dist = Math.abs(1.085 - r.stopLoss);
    assert.ok(dist <= 0.0008 * p.slCapAtr + 1e-9, `balance ${balance}: SL prelazi cap`);
  }
});

test('REGRESIJA: roundToNicePrice ne sme da širi stop na forexu', () => {
  // Vrednosti iz incidenta: 5-decimalni forex parovi.
  const cases = [
    { price: 1.0850, sl: 1.08440, tp: 1.08670 },
    { price: 1.2700, sl: 1.26849, tp: 1.27212 },
    { price: 0.9050, sl: 0.90410, tp: 0.90630 },
  ];
  for (const c of cases) {
    const slRounded = roundToNicePrice(c.sl, 'down');
    const tpRounded = roundToNicePrice(c.tp, 'up');
    const shiftSl = Math.abs(slRounded - c.sl);
    const shiftTp = Math.abs(tpRounded - c.tp);
    // Dozvoljeno: najviše 1 pip (0.0001) + floating tolerancija.
    assert.ok(shiftSl <= 0.0001 + 1e-9, `SL ${c.sl} pomeren na ${slRounded} (${shiftSl})`);
    assert.ok(shiftTp <= 0.0001 + 1e-9, `TP ${c.tp} pomeren na ${tpRounded} (${shiftTp})`);
  }
});

test('roundToNicePrice: RR ostaje tačan posle zaokruživanja (EURUSD/GBPUSD/XAU/BTC)', () => {
  const cases = [
    { entry: 1.0850, atr: 0.0008, spread: 0.00012 },
    { entry: 1.2700, atr: 0.0010, spread: 0.00018 },
    { entry: 2650, atr: 2.5, spread: 0.3 },
    { entry: 97000, atr: 120, spread: 40 },
    { entry: 75, atr: 0.25, spread: 0.03 },
  ];
  for (const c of cases) {
    const r = calculateSLTP({
      direction: 'BUY', entryPrice: c.entry, atr: c.atr,
      riskRewardRatio: 1.4, tradingStyle: 'scalping', spread: c.spread,
    });
    const risk = Math.abs(c.entry - r.stopLoss);
    const reward = Math.abs(r.takeProfit - c.entry);
    const rr = reward / risk;
    // Dozvoli malu distorziju od zaokruživanja na tick, ali ne razbarurenje reda veličine.
    assert.ok(
      rr > 1.3 && rr < 1.5,
      `entry ${c.entry}: RR ${rr.toFixed(2)} mora ostati blizu 1.4 (risk ${risk}, reward ${reward})`,
    );
  }
});

test('roundToNicePrice: zaokruživanje nikad ne pomera više od 0.05% cene', () => {
  const prices = [1.085, 1.27, 0.905, 150.5, 2650, 5900, 97000];
  for (const p of prices) {
    for (const dir of ['up', 'down']) {
      const out = roundToNicePrice(p, dir);
      const shift = Math.abs(out - p);
      assert.ok(
        shift <= p * 0.0005 + 1e-9,
        `price ${p} (${dir}): pomeraj ${shift} prelazi 0.05% (${p * 0.0005})`,
      );
    }
  }
});
/**
 * Verifikacija crypto-aware SL cap fix-a.
 *
 * Dokaže da je crypto SL cap širi od forex cap-a na istoj ATR vrednosti,
 * tj. udaljenost koja je za forex stil "previše rastegnuta" prolazi za kripto.
 *
 * Pokretanje: node --test test/crypto-sl-cap.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json` da bi dist/ bio svež)
 */

const test = require('node:test');
const assert = require('node:assert');

const { calculateSLTP } = require('../dist/src/services/sl-tp-calculator.js');

// ATR takav da forex day_trading cap = 2.5×ATR = 63.57 (kao u korisnikovoj grešci)
const atr = 63.57143 / 2.5; // ≈ 25.4286
const entryPrice = 83000;

// Udaljenost IZNAD forex cap-a (63.57) ali ISPOD crypto cap-a (4.0×ATR = 101.7).
// Postavljamo strukturu (resistance) na tu udaljenost; cap filtrira `withinOkvir`,
// pa je za forex ignoriše → koristi 1.5×ATR fallback (OK), dok crypto cap
// (4.0×ATR) je prihvata kao validan strukturni nivo.
const dist = 70; // > 63.57 (forex cap), < 101.7 (crypto cap)

/** Resistance nivo tačno `dist` iznad entry-ja, uz 5 sveća istog high-a. */
function ctxWithResistanceAt(entry, dist) {
  const level = entry + dist;
  return {
    candles: [
      { open: entry, high: level, low: entry - 5, close: entry - 1 },
      { open: entry, high: level, low: entry - 5, close: entry - 1 },
      { open: entry, high: level, low: entry - 5, close: entry - 1 },
      { open: entry, high: level, low: entry - 5, close: entry - 1 },
      { open: entry, high: level, low: entry - 5, close: entry - 1 },
    ],
    resistanceLevels: [level],
  };
}

test('crypto SL cap is wider than forex on the same ATR', () => {
  const forex = calculateSLTP({
    direction: 'SELL',
    entryPrice,
    atr,
    marketCtx: ctxWithResistanceAt(entryPrice, dist),
    tradingStyle: 'day_trading',
    instrumentName: 'EUR/USD',
  });

  const crypto = calculateSLTP({
    direction: 'SELL',
    entryPrice,
    atr,
    marketCtx: ctxWithResistanceAt(entryPrice, dist),
    tradingStyle: 'day_trading',
    instrumentName: 'BTC/USD',
  });

  // Oba moraju vratiti validan SL (nijedan nije reject u ovom slučaju jer
  // oba imaju 1.5×ATR fallback). Ključno: crypto PRIHVATA strukturu na 70
  // dok forex je ignoriše (SL bliži entry-ju).
  assert.ok(forex.stopLoss, 'forex mora imati SL');
  assert.ok(crypto.stopLoss, 'crypto mora imati SL');

  const forexDist = Math.abs(forex.stopLoss - entryPrice);
  const cryptoDist = Math.abs(crypto.stopLoss - entryPrice);

  assert.ok(
    cryptoDist > forexDist,
    `crypto SL distanca (${cryptoDist.toFixed(2)}) mora biti veća od forex (${forexDist.toFixed(2)}) ` +
    `jer crypto cap dozvoljava strukturu na ${dist} poena`,
  );
  assert.strictEqual(crypto.slMethod, 'structural', 'crypto treba da koristi strukturu');
});

test('crypto cap still rejects structure beyond the wider bound', () => {
  // Iznad crypto cap-a (4.0×ATR ≈ 101.7) — čak i kripto odbija.
  const tooFar = 120;
  const crypto = calculateSLTP({
    direction: 'SELL',
    entryPrice,
    atr,
    marketCtx: ctxWithResistanceAt(entryPrice, tooFar),
    tradingStyle: 'day_trading',
    instrumentName: 'BTC/USD',
  });
  // Struktura van cap-a se ignoriše → 1.5×ATR fallback (nije reject).
  assert.ok(crypto.stopLoss, 'crypto fallback SL mora postojati');
  assert.ok(Math.abs(crypto.stopLoss - entryPrice) < tooFar, 'fallback je bliži od ignorisane strukture');
});


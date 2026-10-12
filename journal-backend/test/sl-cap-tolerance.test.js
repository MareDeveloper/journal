/**
 * Regression: SL cap granični slučaj.
 *
 * Bug koji se reprodukuje: za `scalping`, cap = 1.5×ATR, a ATR-fallback SL je
 * TAKOĐE 1.5×ATR → float roundoff (`0.4066100000000006 > 0.40661`) je odbijao
 * trejd sa porukom "SL distance 0.40661 exceeds max 0.40661" (identične brojke).
 * Posle fixa (0.5% tolerancija) taj trejd prolazi, ali PRAVI "rastegnut" trejd
 * (struktura znatno van cap-a) se i dalje odbija.
 *
 * Pokretanje: node --test test/sl-cap-tolerance.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json`)
 */

const test = require('node:test');
const assert = require('node:assert');

const { calculateSLTP } = require('../dist/src/services/sl-tp-calculator.js');

test('scalping: no-structure fallback (1.5×ATR) is NOT rejected (was the bug)', () => {
  const atr = 0.40661 / 1.5; // tako da 1.5×ATR == 0.40661 (kap za scalping)
  const r = calculateSLTP({
    direction: 'SELL',
    entryPrice: 1355,
    atr,
    marketCtx: { candles: [], resistanceLevels: [], supplyZones: [] },
    tradingStyle: 'scalping',
  });
  assert.notStrictEqual(r.rejected, true, 'granični fallback ne sme biti odbijen');
  assert.ok(r.stopLoss, 'mora vratiti SL');
});

test('structure just at the cap (buffer rounds over) is NOT rejected', () => {
  const atr = 0.2;
  const entry = 1355;
  const cap = atr * 1.5;
  // Resistance na 99.9% cap-a — buffer (0.03%) ga pogura preko po float-u.
  const level = entry + cap * 0.999;
  const r = calculateSLTP({
    direction: 'SELL',
    entryPrice: entry,
    atr,
    marketCtx: { candles: [], resistanceLevels: [level] },
    tradingStyle: 'scalping',
  });
  assert.notStrictEqual(r.rejected, true, 'struktura na granici cap-a ne sme biti odbijena');
});

test('UNREALISTIC width is NOT rejected because fallback is inside the cap', () => {
  // Bez strukture SL je uvek 1.5×ATR — uvek unutar cap-a (cap >= 1.5×ATR),
  // pa ATR-fallback NIKAD nije "rastegnut". Ovo čuva da ne ugušimo trejdove.
  const atr = 2.5;
  const r = calculateSLTP({
    direction: 'BUY',
    entryPrice: 2000,
    atr,
    marketCtx: { candles: [], supportLevels: [], demandZones: [] },
    tradingStyle: 'scalping',
  });
  assert.notStrictEqual(r.rejected, true);
  assert.ok(r.stopLoss);
});

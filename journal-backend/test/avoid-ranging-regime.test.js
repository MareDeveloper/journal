/**
 * Regression: avoidRangingMarket gate mora da odbija SAMO potvrđeno ranging,
 * a NE 'unknown' (nepotvrđeno) — ranije je 'unknown' bio tretiran kao ranging
 * i blokirao skoro svaki ulaz (fail-closed), pa range-averse strategija skoro
 * nikad nije trgovala.
 *
 * Pokretanje: node --test test/avoid-ranging-regime.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json`)
 */

const test = require('node:test');
const assert = require('node:assert');

const { nodeDecisionFunnel } = require('../dist/src/services/node-decision.js');

/** Sveeće sa zadatim close-om (O=H=L=prev close je dovoljno za chop signal). */
function candlesFromCloseSeries(closes) {
  return closes.map((c) => ({ open: c, high: c, low: c, close: c }));
}

/** Bazni input koji PROLAZI sve gate-ove pre avoid-ranging. */
function baseInput(extra = {}) {
  return {
    direction: 'BUY',
    entryPrice: 100,
    atr: 1,
    zoneStrength: 'strong',
    primaryTrend: 'bullish',
    higherTrend: 'bullish',
    targetRR: 2,
    lastCandle: { open: 99.5, high: 100.5, low: 99.4, close: 100.4 },
    tradingStyle: 'day_trading',
    pendingChecklistCount: 0,
    trendMode: 'soft',
    avoidRangingMarket: true,
    ...extra,
  };
}

test('avoidRanging ON: UNKNOWN regime does NOT reject (fail-open)', () => {
  // EMA separacija izmedju pragova (0.08%..0.12%) => 'unknown'.
  // price 100 => sep 0.10% = 0.10.
  const ema20 = 100.05;
  const ema50 = 99.95; // sep = 0.10% -> unutar (0.08, 0.12) => unknown
  // Blagi, skoro monotoни rast => mali direction-flip ratio (nije choppy),
  // ali i dalje bez velikog EMA razmaka => unknown (ne trending).
  const closes = [];
  for (let i = 0; i < 20; i++) closes.push(99.5 + i * 0.02);
  const input = baseInput({
    marketCtx: { candles: candlesFromCloseSeries(closes), ema20, ema50, trend: 'bullish' },
  });
  const res = nodeDecisionFunnel(input);
  assert.notStrictEqual(
    res.rejectCategory,
    'ranging_market',
    `unknown regime ne sme biti odbijen kao ranging (reason: ${res.reason})`,
  );
});

test('avoidRanging ON: CONFIRMED ranging DOES reject', () => {
  // EMA gotovo spojene (< 0.08%) => flatEma => ranging.
  const ema20 = 100.005;
  const ema50 = 100.0; // sep = 0.005% -> ranging
  const closes = [];
  for (let i = 0; i < 20; i++) closes.push(100 + (i % 2 === 0 ? 0.01 : -0.008));
  const input = baseInput({
    marketCtx: { candles: candlesFromCloseSeries(closes), ema20, ema50, trend: 'neutral' },
  });
  const res = nodeDecisionFunnel(input);
  assert.strictEqual(res.rejectCategory, 'ranging_market', 'potvrdjen ranging mora biti odbijen');
});

test('avoidRanging ON: clearly TRENDING passes', () => {
  // EMA jasno razdvojene (>= 0.12%) => trending.
  const ema20 = 100.3;
  const ema50 = 99.5; // sep = 0.8% -> trending
  const closes = [];
  for (let i = 0; i < 20; i++) closes.push(99 + i * 0.1);
  const input = baseInput({
    marketCtx: { candles: candlesFromCloseSeries(closes), ema20, ema50, trend: 'bullish' },
  });
  const res = nodeDecisionFunnel(input);
  assert.notStrictEqual(res.rejectCategory, 'ranging_market', 'trending ne sme biti odbijen');
});

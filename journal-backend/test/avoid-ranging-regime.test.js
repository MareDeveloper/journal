/**
 * Regression: avoidRangingMarket gate odbija SAMO potvrđen range (chop ili
 * zalepljene EMA). Neubedljiv 'unknown' režim FAIL-OPEN prolazi.
 *
 * Istorija (oba ekstrema su bila bug):
 *   · fail-OPEN sa preblagim pragovima → korisnik je ulazio u range;
 *   · fail-CLOSED + pragovi 0.22-0.35% (bff3922) → gate NEPROBOJAN: 0.30% je na
 *     5m EURUSD tražilo 32 pips EMA razdvajanja (normalna sesija: 2-6 pips), a na
 *     zlatu $7.95. Korisnik je imao 1 ulaz u 2 dana iako ručno nalazi setup-e.
 *
 * Ovaj test čuva sredinu: pragovi su realni i mereni u ×ATR (instrument-agnostički),
 * a 'unknown' (između flat i trending) prolazi.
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
  // EMA20/50 razdvojeni 0.6 na ceni 100 (ATR=1) => 0.60×ATR, sto je izmedju
  // flat (0.40×ATR) i trending (1.20×ATR) => 'unknown' => PROLAZI.
  const ema20 = 100.3;
  const ema50 = 99.7;
  // Blagi, skoro monotoni rast => mali direction-flip ratio (nije choppy).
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

test('avoidRanging ON: CONFIRMED ranging (glued EMA) DOES reject', () => {
  // EMA gotovo spojene (~0.005×ATR < 0.40×ATR flat) => glued => ranging.
  const ema20 = 100.005;
  const ema50 = 100.0;
  const closes = [];
  for (let i = 0; i < 20; i++) closes.push(100 + (i % 2 === 0 ? 0.01 : -0.008));
  const input = baseInput({
    marketCtx: { candles: candlesFromCloseSeries(closes), ema20, ema50, trend: 'neutral' },
  });
  const res = nodeDecisionFunnel(input);
  assert.strictEqual(res.rejectCategory, 'ranging_market', 'potvrdjen ranging mora biti odbijen');
});

test('avoidRanging ON: chop (whipsaw) DOES reject i kad su EMA razdvojene', () => {
  // EMA razdvojene (trending po separaciji), ali closes flip-flop => chop odbija.
  const ema20 = 101.0;
  const ema50 = 99.0;
  const closes = [];
  for (let i = 0; i < 20; i++) closes.push(100 + (i % 2 === 0 ? 0.5 : -0.5));
  const input = baseInput({
    marketCtx: { candles: candlesFromCloseSeries(closes), ema20, ema50, trend: 'neutral' },
  });
  const res = nodeDecisionFunnel(input);
  assert.strictEqual(res.rejectCategory, 'ranging_market', 'chop mora odbiti i sa sirokim EMA');
});

test('avoidRanging ON: clearly TRENDING passes', () => {
  // EMA razdvojeni 2.0 na ceni 100 (ATR=1) => 2.0×ATR, iznad trendingEmaSepAtr 1.20.
  const ema20 = 101.0;
  const ema50 = 99.0;
  const closes = [];
  for (let i = 0; i < 20; i++) closes.push(99 + i * 0.1);
  const input = baseInput({
    marketCtx: { candles: candlesFromCloseSeries(closes), ema20, ema50, trend: 'bullish' },
  });
  const res = nodeDecisionFunnel(input);
  assert.notStrictEqual(res.rejectCategory, 'ranging_market', 'trending ne sme biti odbijen');
});
/** Gradi N realnih sveća iz linearnog trenda (sa wick-ovima) — helper za regresiju. */
function trendCandles(start, decimals, step, n, wick) {
  const closes = [];
  let p = start;
  for (let i = 0; i < n; i++) { p += step; closes.push(Number(p.toFixed(decimals))); }
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { open: o, high: Math.max(o, c) + wick, low: Math.min(o, c) - wick, close: c };
  });
}

test('REGRESIJA: realan 5m trend (~68 pips) NIJE ranging (bff3922 je blokirao)', () => {
  // Realan 5m EURUSD trend: ATR=7 pips, EMA20/50 razdvojeni ~11 pips = 0.157% cene
  // = ~1.57×ATR. PRE fix-a: 0.157% < flatEmaSepPct 0.20% => 'ranging' => ODBIJEN.
  // SADA: 1.57×ATR >= 1.20×ATR => 'trending' => PROLAZI.
  const res = nodeDecisionFunnel({
    direction: 'BUY',
    entryPrice: 1.0850,
    atr: 0.0007,
    zoneStrength: 'strong',
    primaryTrend: 'bullish',
    higherTrend: 'bullish',
    targetRR: 2,
    tradingStyle: 'day_trading',
    lastCandle: { open: 1.08460, high: 1.08530, low: 1.08450, close: 1.08520 },
    prevCandle: { open: 1.08440, high: 1.08470, low: 1.08420, close: 1.08450 },
    marketCtx: {
      candles: trendCandles(1.0810, 5, 0.00012, 40, 0.0002),
      ema20: 1.08560,
      ema50: 1.08450, // 11 pips razlike = 1.57×ATR
      trend: 'bullish',
    },
    trendMode: 'soft',
    avoidRangingMarket: true,
    minConfidence: 70,
  });
  assert.notStrictEqual(
    res.rejectCategory,
    'ranging_market',
    `realan 5m trend ne sme biti "ranging" (reason: ${res.reason})`,
  );
});

test('REGRESIJA: zlato @2650 ne sme biti vecito "ranging" zbog % praga', () => {
  // 0.30% cene na zlatu = $7.95 EMA rascepa, a 0.20% (flat) = $5.30.
  // Realan rascep od $4.37 (pokret od ~$12 u 60 sveca) je 0.165% cene — ISPOD
  // starog flat praga od 0.20% => stari kod je ovo zvao "ranging".
  // U ×ATR je to 2.84×ATR => jasno razdvojene EMA => PROLAZI.
  const res = nodeDecisionFunnel({
    direction: 'BUY',
    entryPrice: 2650,
    atr: 1.54,
    zoneStrength: 'moderate',
    primaryTrend: 'bullish',
    higherTrend: 'bullish',
    targetRR: 2,
    tradingStyle: 'day_trading',
    lastCandle: { open: 2650.2, high: 2651.5, low: 2649.9, close: 2651.2 },
    prevCandle: { open: 2649.6, high: 2650.0, low: 2649.0, close: 2650.3 },
    marketCtx: {
      candles: trendCandles(2640, 2, 0.3, 40, 0.6),
      ema20: 2653.1,
      ema50: 2648.7, // $4.37 razlike = 2.84×ATR ali samo 0.165% cene
      trend: 'bullish',
    },
    trendMode: 'soft',
    avoidRangingMarket: true,
    minConfidence: 70,
  });
  assert.notStrictEqual(
    res.rejectCategory,
    'ranging_market',
    `zlato ne sme biti odbijeno kao ranging zbog % praga (reason: ${res.reason})`,
  );
});

test('REGRESIJA: čist chop se i dalje odbija (fix nije otvorio vrata range-u)', () => {
  // Closes osciluju gore-dole (whipsaw) — chopRatio ~1.0 >= 0.55 => ranging.
  // Ovo čuva srž originalnog zahteva ("ne ulazi u range") posle popuštanja pragova.
  const closes = [];
  for (let i = 0; i < 20; i++) closes.push(100 + (i % 2 === 0 ? 0.4 : -0.4));
  const res = nodeDecisionFunnel({
    direction: 'BUY',
    entryPrice: 100,
    atr: 1,
    zoneStrength: 'moderate',
    primaryTrend: 'neutral',
    higherTrend: 'neutral',
    targetRR: 2,
    tradingStyle: 'day_trading',
    lastCandle: { open: 99.8, high: 100.4, low: 99.7, close: 100.3 },
    prevCandle: { open: 100.2, high: 100.3, low: 99.9, close: 100.0 },
    marketCtx: {
      candles: candlesFromCloseSeries(closes),
      ema20: 100.2,
      ema50: 99.8,
      trend: 'neutral',
    },
    trendMode: 'soft',
    avoidRangingMarket: true,
    minConfidence: 70,
  });
  assert.strictEqual(
    res.rejectCategory,
    'ranging_market',
    `cist whipsaw mora ostati odbijen (reason: ${res.reason})`,
  );
});

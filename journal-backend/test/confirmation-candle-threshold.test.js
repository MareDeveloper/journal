'use strict';
/**
 * CONFIRMATION / REJECTION CANDLE — koliko wick-a (i koliko sveće) se traži.
 *
 * INCIDENT (korisnik): "Dosta puta je trejd odbijen zbog rejection candle. Koliki
 * wick očekuje ovaj feature?"
 *
 * NALAZ: metrika NIJE merila wick, već POZICIJU CLOSE-a u opsegu sveće:
 *     BUY : closePos = (close − low) / (high − low)
 *     prag >= 0.40  =>  close mora biti u GORNJIH 60% opsega
 * To je odbijalo sveće koje su zatvorile u smeru trejda ali malo niže (35-40%).
 *
 * POKUŠAJ KOJI JE ODBIJEN (dokumentovan da se ne ponovi): zamena metrike pravim
 * wick-om ("donji wick >= 25%") je izmerena na 300k uzoraka i pokazala se STROŽOM
 * — gubila je 26% sveća koje je stara metrika propuštala, a dobijala 0.5%. Zato je
 * prag closePos-a spušten, a wick-metrika odbačena.
 *
 * REŠENJE:
 *   A1 — closePos prag 0.40 -> 0.30 (propušta ~92% sveća u smeru, umesto ~89%)
 *   A4 — sveća mora biti >= 0.20×ATR opsega (doji/mikro-sveća ne potvrđuje ulaz)
 *
 * Pokretanje: node --test test/confirmation-candle-threshold.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json`)
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { nodeDecisionFunnel } = require(path.join(__dirname, '..', 'dist', 'src', 'services', 'node-decision.js'));

const ATR = 0.0008; // 5m EURUSD, 8 pips

const closes = [];
{
  let p = 1.0800;
  for (let i = 0; i < 40; i++) { p += 0.00008; closes.push(Number(p.toFixed(5))); }
}
const ctxCandles = closes.map((c, i) => {
  const o = i ? closes[i - 1] : c;
  return { open: o, high: Number((Math.max(o, c) + 0.0002).toFixed(5)), low: Number((Math.min(o, c) - 0.0002).toFixed(5)), close: c };
});
const ema = (d, pp) => {
  const k = 2 / (pp + 1);
  let e = d.slice(0, pp).reduce((a, b) => a + b, 0) / pp;
  for (let i = pp; i < d.length; i++) e = d[i] * k + e * (1 - k);
  return e;
};
const ema20 = ema(closes, 20);
const ema50 = ema(closes, 50);

/** Bullish sveća sa kontrolisanim opsegom (pips) i pozicijom close-a (0-1). */
function makeCandle(rangePips, closePos) {
  const r = rangePips * 0.0001;
  const low = 1.08400;
  const high = low + r;
  const close = low + closePos * r;
  const open = low + 0.05 * r; // mali lower wick → bullish body
  const prevClose = 1.08400;
  return {
    candle: { open, high, low, close },
    prev: { open: prevClose - 0.0001, high: prevClose + 0.0001, low: prevClose - 0.0003, close: prevClose },
  };
}

function funnels(rangePips, closePos) {
  const { candle, prev } = makeCandle(rangePips, closePos);
  return nodeDecisionFunnel({
    direction: 'BUY',
    entryPrice: candle.close,
    atr: ATR,
    primaryTrend: 'bullish',
    higherTrend: 'bullish',
    targetRR: 2.0,
    tradingStyle: 'day_trading',
    lastCandle: candle,
    prevCandle: prev,
    marketCtx: { candles: ctxCandles, ema20, ema50, trend: 'bullish' },
    trendMode: 'soft',
    requireConfirmationCandle: true,
    minConfidence: 70,
  });
}

const isConfReject = (r) => r.rejectCategory === 'confirmation_candle';

test('REGRESIJA: close na 35% opsega PROLAZI (stari prag 0.40 ga je odbijao)', () => {
  // Metrika je (close-low)/(high-low); 0.35 je iznad novog praga 0.30.
  const r = funnels(5.0, 0.35);
  assert.strictEqual(isConfReject(r), false, `close 35% mora proći (reason: ${r.reason})`);
});

test('close na 31% (granica novog praga) prolazi', () => {
  const r = funnels(5.0, 0.31);
  assert.strictEqual(isConfReject(r), false, `close 31% mora proći (reason: ${r.reason})`);
});

test('close na 29% (ispod praga) se ODBIJA — prag i dalje filtrira', () => {
  const r = funnels(5.0, 0.29);
  assert.strictEqual(isConfReject(r), true, 'close 29% mora biti odbijen');
  assert.match(r.reason, /did not reject/);
});

test('normalna bullish sveća sa close na 60% prolazi', () => {
  const r = funnels(5.0, 0.60);
  assert.strictEqual(isConfReject(r), false, `reason: ${r.reason}`);
});

test('A4: doji (1 pip opseg) NE može da potvrdi ulaz', () => {
  const r = funnels(1.0, 0.60);
  assert.strictEqual(isConfReject(r), true, 'doji mora biti odbijen kao potvrda');
  assert.match(r.reason, /too small to confirm/);
});

test('A4: mikro-sveća (1.5 pip) je ispod 0.2×ATR (1.6 pips) → odbijena', () => {
  const r = funnels(1.5, 0.60);
  assert.strictEqual(isConfReject(r), true);
  assert.match(r.reason, /too small to confirm/);
});

test('A4: sveća iznad 0.2×ATR prolazi (veličina ne blokira normalne sveće)', () => {
  // 2.0 pips > 1.6 pips (0.2 × 8)
  const r = funnels(2.0, 0.60);
  assert.strictEqual(isConfReject(r), false, `reason: ${r.reason}`);
});

test('pragovi su dokumentovani kao konstante (bez magijskih brojeva)', () => {
  const fs = require('fs');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'node-decision.ts'), 'utf8');
  assert.match(src, /const CONFIRMATION_CLOSE_POSITION_MIN = 0\.3;/, 'A1: prag mora biti 0.30');
  assert.match(src, /const CONFIRMATION_MIN_RANGE_ATR = 0\.2;/, 'A4: ATR prag mora biti 0.20');
  // Wick-metrika je odbačena — ne sme se vratiti kao gate.
  assert.doesNotMatch(src, /const REJECTION_WICK_MIN/, 'wick-metrika je izmerena kao stroža i odbačena');
});
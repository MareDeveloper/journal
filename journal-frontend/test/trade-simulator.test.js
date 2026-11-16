'use strict';
/**
 * TRADE SIMULATOR + STATS (Korak 3).
 *
 * Testira bez browsera: oba modula su čista logika (bez Angular/DOM).
 * Ključne stvari koje moraju da drže:
 *   - P&L u R je tačan (1 R = rizik do stopa), u oba smera
 *   - SL/TP validacija ne dozvoljava nemoguće nivoe
 *   - odluka se donosi po CLOSE-u, ne po wick-u
 *   - ista sveća preko oba nivoa = LOSS (konzervativno)
 *   - statistika nikad ne vraća NaN i sesije se ne dvostruko broje
 *
 * POKRETANJE: npm run test:replay (kompajlira module pa pokreće testove)
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const BUILD = process.env.REPLAY_ENGINE_BUILD || '/tmp/replaybuild';

let sim, statsMod;
try {
  sim = require(path.join(BUILD, 'trade-simulator.js'));
  statsMod = require(path.join(BUILD, 'trade-stats.js'));
} catch {
  throw new Error(`Build the modules first (npm run test:replay). Looked in ${BUILD}`);
}

const { TradeSimulator, validateLevels } = sim;
const { computeStats, sessionForTime, sessionLabel } = statsMod;

/** Napravi niz sveća iz lista close vrednosti (1 sveća = 1h). */
function candlesFromCloses(closes, startTime = 1731600000) {
  return closes.map((c, i) => ({
    time: startTime + i * 3600,
    open: c, high: c + 0.0005, low: c - 0.0005, close: c,
  }));
}

const BUY_REQ = { direction: 'BUY', entry: 100, stopLoss: 99, takeProfit: 102, entryTime: 0, entryIndex: 0 };
const SELL_REQ = { direction: 'SELL', entry: 100, stopLoss: 101, takeProfit: 98, entryTime: 0, entryIndex: 0 };

// ============================================================
// A) VALIDACIJA SL/TP
// ============================================================
test('BUY zahteva SL ispod i TP iznad ulaza', () => {
  assert.strictEqual(validateLevels(BUY_REQ), null);
  assert.match(validateLevels({ ...BUY_REQ, stopLoss: 101 }), /BELOW/);
  assert.match(validateLevels({ ...BUY_REQ, takeProfit: 99 }), /ABOVE/);
  assert.match(validateLevels({ ...BUY_REQ, stopLoss: 100 }), /BELOW/);
});

test('SELL zahteva SL iznad i TP ispod ulaza', () => {
  assert.strictEqual(validateLevels(SELL_REQ), null);
  assert.match(validateLevels({ ...SELL_REQ, stopLoss: 99 }), /ABOVE/);
  assert.match(validateLevels({ ...SELL_REQ, takeProfit: 101 }), /BELOW/);
});

test('nevalidne cene (0, NaN, negativno) se odbijaju', () => {
  for (const bad of [0, -5, Number.NaN]) {
    assert.ok(validateLevels({ ...BUY_REQ, takeProfit: bad }), `takeProfit=${bad} mora pasti`);
  }
});

// ============================================================
// B) BUY — WIN / LOSS
// ============================================================
test('BUY pogodi TP → WIN sa tačnim R', () => {
  const s = new TradeSimulator();
  s.setCandles(candlesFromCloses([100, 100.5, 101, 102.1, 102.5]));
  assert.strictEqual(s.openTrade(BUY_REQ).ok, true);

  s.onCandle(1);
  assert.strictEqual(s.getOpenTrade()?.outcome, null, 'close 100.5 nije ništa pogodio');
  s.onCandle(2);
  assert.strictEqual(s.getOpenTrade()?.outcome, null, 'close 101 nije ništa pogodio');
  s.onCandle(3);   // close 102.1 → TP

  const closed = s.getClosedTrades();
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].outcome, 'win');
  // Izvršenje je NA TP nivou (kao limit order), ne na close-u 102.1.
  // Rizik 1 (100→99), nagrada 2 (100→102) → R = 2.
  assert.ok(Math.abs((closed[0].rMultiple ?? 0) - 2) < 1e-9, `R=${closed[0].rMultiple}`);
  assert.strictEqual(closed[0].exitPrice, 102, 'izlaz je na TP ceni');
});

// ============================================================
// C) ODLUKA PO CLOSE-U, NE PO WICK-U
// ============================================================
test('wick koji dodirne TP ali close se vrati NE broji se kao win', () => {
  const s = new TradeSimulator();
  s.setCandles([
    { time: 1731600000, open: 100, high: 100, low: 100, close: 100 },
    // high 103 dotiče TP 102, ali close 100.2 ništa ne potvrđuje
    { time: 1731603600, open: 100, high: 103, low: 99.8, close: 100.2 },
  ]);
  s.openTrade(BUY_REQ);
  s.onCandle(1);
  assert.strictEqual(s.getOpenTrade()?.outcome, null, 'trejd mora ostati otvoren');
});

test('ista sveća preskoči i SL i TP → LOSS (konzervativno)', () => {
  const s = new TradeSimulator();
  s.setCandles([
    { time: 1731600000, open: 100, high: 100, low: 100, close: 100 },
    { time: 1731603600, open: 100, high: 105, low: 95, close: 95 },
  ]);
  s.openTrade(BUY_REQ);
  s.onCandle(1);
  assert.strictEqual(s.getClosedTrades()[0].outcome, 'loss',
    'kad ne znamo šta je bilo prvo — LOSS');
});

// ============================================================
// D) SELL
// ============================================================
test('SELL pogodi TP → WIN', () => {
  const s = new TradeSimulator();
  s.setCandles(candlesFromCloses([100, 99, 98, 97.5]));
  s.openTrade(SELL_REQ);
  s.onCandle(1);
  s.onCandle(2);
  const c = s.getClosedTrades()[0];
  assert.strictEqual(c.outcome, 'win');
  assert.ok(Math.abs((c.rMultiple ?? 0) - 2) < 1e-9, `R=${c.rMultiple}`);
});

test('SELL pogodi SL → LOSS', () => {
  const s = new TradeSimulator();
  s.setCandles(candlesFromCloses([100, 100.5, 101.2]));
  s.openTrade(SELL_REQ);
  s.onCandle(1);
  s.onCandle(2);
  const c = s.getClosedTrades()[0];
  assert.strictEqual(c.outcome, 'loss');
  assert.ok(Math.abs((c.rMultiple ?? 0) + 1) < 1e-9);
});

// ============================================================
// E) RUČNO ZATVARANJE + GUARD-OVI
// ============================================================
test('ručno zatvaranje koristi stvarnu cenu za R', () => {
  const s = new TradeSimulator();
  s.setCandles(candlesFromCloses([100, 100.5]));
  s.openTrade({ ...BUY_REQ, takeProfit: 105 });
  s.closeManually(100.5, 1731603600, 1);
  const c = s.getClosedTrades()[0];
  assert.strictEqual(c.outcome, 'manual');
  assert.ok(Math.abs((c.rMultiple ?? 0) - 0.5) < 1e-9, `R=${c.rMultiple}`);
});

test('ne može se otvoriti drugi trejd dok je prvi otvoren', () => {
  const s = new TradeSimulator();
  s.setCandles(candlesFromCloses([100, 100]));
  assert.strictEqual(s.openTrade(BUY_REQ).ok, true);
  const second = s.openTrade(BUY_REQ);
  assert.strictEqual(second.ok, false);
  assert.match(second.error, /already open/);
});

test('nevalidni nivoi ne otvaraju trejd', () => {
  const s = new TradeSimulator();
  s.setCandles(candlesFromCloses([100]));
  const res = s.openTrade({ ...BUY_REQ, stopLoss: 101, takeProfit: 99 });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(s.getOpenTrade(), null);
});

test('unrealizedR je tačan u oba smera', () => {
  const s = new TradeSimulator();
  s.setCandles(candlesFromCloses([100]));
  s.openTrade({ ...BUY_REQ, takeProfit: 104 });
  assert.ok(Math.abs((s.unrealizedR(100.5) ?? 0) - 0.5) < 1e-9);
  assert.ok(Math.abs((s.unrealizedR(99.5) ?? 0) + 0.5) < 1e-9);
});

test('reset briše otvoren i zatvorene trejdove', () => {
  const s = new TradeSimulator();
  s.setCandles(candlesFromCloses([100, 100.5]));
  s.openTrade({ ...BUY_REQ, takeProfit: 101 });
  s.onCandle(1);
  s.reset();
  assert.strictEqual(s.getOpenTrade(), null);
  assert.strictEqual(s.getClosedTrades().length, 0);
});

// ============================================================
// F) SESIJE
// ============================================================
test('sessionForTime mapira UTC vreme u sesiju', () => {
  const at = (h) => Math.floor(Date.UTC(2026, 10, 15, h) / 1000);
  assert.strictEqual(sessionForTime(at(3)), 'asia', '03:00 UTC = Asia');
  assert.strictEqual(sessionForTime(at(10)), 'london', '10:00 UTC = London');
  assert.strictEqual(sessionForTime(at(18)), 'newyork', '18:00 UTC = New York');
  // Australia je 21:00–06:00 UTC (crosses midnight) — pokriva i 22h i 23h.
  assert.strictEqual(sessionForTime(at(22)), 'australia', '22:00 UTC = Australia');
  assert.strictEqual(sessionForTime(at(23)), 'australia', '23:00 UTC = Australia');
  assert.strictEqual(sessionForTime(at(7)), 'london', '07:00 UTC = London (početak)');
});

test('preklapanje London/New York se broji JEDNOM (London)', () => {
  const at = (h) => Math.floor(Date.UTC(2026, 10, 15, h) / 1000);
  // 13:00 UTC je unutar oba prozora (London do 16:00, NY od 12:00)
  assert.strictEqual(sessionForTime(at(13)), 'london', 'preklapanje → prva po prioritetu');
});

test('sessionLabel vraća čitljivo ime', () => {
  assert.strictEqual(sessionLabel('london'), 'London');
  assert.strictEqual(sessionLabel('newyork'), 'New York');
  assert.strictEqual(sessionLabel('outside'), 'Outside sessions');
});

// ============================================================
// G) STATISTIKA
// ============================================================
/** Napravi zatvoren trejd sa datim R i vremenom ulaza. */
function mkTrade({ r, outcome = 'win', direction = 'BUY', hourUtc = 10 }) {
  return {
    id: 1, direction, entry: 100, stopLoss: 99, takeProfit: 102,
    entryTime: Math.floor(Date.UTC(2026, 10, 15, hourUtc) / 1000),
    entryIndex: 0, exitTime: 0, exitIndex: 1, exitPrice: 0,
    outcome, rMultiple: r, pips: r,
  };
}

test('prazna lista daje nule i null (nikad NaN)', () => {
  const s = computeStats([]);
  assert.strictEqual(s.trades, 0);
  assert.strictEqual(s.winRate, null);
  assert.strictEqual(s.avgR, null);
  assert.strictEqual(s.bestR, null);
  assert.strictEqual(s.worstR, null);
});

test('win rate i total R su tačni', () => {
  const s = computeStats([
    mkTrade({ r: 2, outcome: 'win' }),
    mkTrade({ r: -1, outcome: 'loss' }),
    mkTrade({ r: 2, outcome: 'win' }),
  ]);
  assert.strictEqual(s.trades, 3);
  assert.strictEqual(s.wins, 2);
  assert.strictEqual(s.losses, 1);
  assert.strictEqual(s.winRate, 67);
  assert.ok(Math.abs(s.totalR - 3) < 1e-9);
  assert.ok(Math.abs((s.avgR ?? 0) - 1) < 1e-9);
  assert.strictEqual(s.bestR, 2);
  assert.strictEqual(s.worstR, -1);
});

test('manual izlaz se broji kao gubitak u win-rate-u, ali nosi svoj R', () => {
  const s = computeStats([
    mkTrade({ r: 1.5, outcome: 'manual' }),
    mkTrade({ r: 2, outcome: 'win' }),
  ]);
  assert.strictEqual(s.manual, 1);
  assert.strictEqual(s.wins, 1, 'samo TP pogodak je "win"');
  assert.strictEqual(s.losses, 1, 'manual ide u gubitke');
  assert.ok(Math.abs(s.totalR - 3.5) < 1e-9, 'R se ipak sabira realno');
});

test('grupisanje po sesiji i smeru (bez dvostrukog brojanja)', () => {
  const s = computeStats([
    mkTrade({ r: 2, outcome: 'win', hourUtc: 10 }),                      // London, BUY, win
    mkTrade({ r: -1, outcome: 'loss', hourUtc: 11 }),                    // London, BUY, loss
    mkTrade({ r: 2, outcome: 'win', hourUtc: 18, direction: 'SELL' }),   // NY, SELL, win
  ]);
  assert.strictEqual(s.bySession.london.trades, 2);
  assert.strictEqual(s.bySession.london.wins, 1);
  assert.strictEqual(s.bySession.london.winRate, 50);
  assert.strictEqual(s.bySession.newyork.trades, 1);
  assert.strictEqual(s.byDirection.BUY.trades, 2);
  assert.strictEqual(s.byDirection.SELL.trades, 1);

  const sum = Object.values(s.bySession).reduce((a, g) => a + g.trades, 0);
  assert.strictEqual(sum, s.trades, 'zbir po sesijama = ukupan broj');
});

test('otvoreni trejdovi (outcome null) se ignorišu', () => {
  const s = computeStats([mkTrade({ r: 2 }), { ...mkTrade({ r: 0 }), outcome: null }]);
  assert.strictEqual(s.trades, 1);
});
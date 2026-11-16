'use strict';
/**
 * BACKTEST STORAGE (Korak 4) — čuvanje sesija u LocalStorage.
 *
 * Testira se sa in-memory `StorageLike` (nema browsera). Ključne stvari:
 *   - save/load round-trip čuva SVE (cursor, nivoi, trejdovi)
 *   - pokvaren/star zapis se ODBIJA umesto da sruši stranicu
 *   - `clearAll` ne dira druge app ključeve
 *   - previše sesija se prune-uje (kvota)
 *   - simulator `restore` vraća otvoren + zatvorene trejdove i ne duplira id
 *
 * POKRETANJE: npm run test:replay
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const BUILD = process.env.REPLAY_ENGINE_BUILD || '/tmp/replaybuild';

let storageMod, simMod, engineMod;
try {
  storageMod = require(path.join(BUILD, 'backtest-storage.js'));
  simMod = require(path.join(BUILD, 'trade-simulator.js'));
  engineMod = require(path.join(BUILD, 'replay-engine.js'));
} catch {
  throw new Error(`Build the modules first (npm run test:replay). Looked in ${BUILD}`);
}

const { BacktestStorage, createMemoryStorage, isValidSession } = storageMod;
const { TradeSimulator } = simMod;
const { ReplayEngine } = engineMod;

function sampleSession(overrides = {}) {
  return {
    id: 'sess-1',
    name: 'EURUSD 15m test',
    pair: 'EUR/USD',
    timeframe: '15m',
    cursor: 42,
    formStopLoss: 1.0835,
    formTakeProfit: 1.088,
    trades: [
      { id: 1, direction: 'BUY', entry: 1.085, stopLoss: 1.0835, takeProfit: 1.088,
        entryTime: 1731600000, entryIndex: 10, exitTime: 1731603600, exitIndex: 12,
        exitPrice: 1.088, outcome: 'win', rMultiple: 2, pips: 0.003 },
    ],
    ...overrides,
  };
}

// ============================================================
// A) ROUND-TRIP
// ============================================================
test('save/load čuva sve (cursor, nivoi, trejdovi)', () => {
  const store = new BacktestStorage(createMemoryStorage());
  assert.strictEqual(store.save(sampleSession()), true);

  const loaded = store.load('sess-1');
  assert.ok(loaded, 'sesija mora biti učitana');
  assert.strictEqual(loaded.pair, 'EUR/USD');
  assert.strictEqual(loaded.timeframe, '15m');
  assert.strictEqual(loaded.cursor, 42);
  assert.strictEqual(loaded.formStopLoss, 1.0835);
  assert.strictEqual(loaded.trades.length, 1);
  assert.strictEqual(loaded.trades[0].outcome, 'win');
  assert.ok(loaded.savedAt > 0, 'savedAt mora biti postavljen');
});

test('load nepostojeće sesije vraća null', () => {
  const store = new BacktestStorage(createMemoryStorage());
  assert.strictEqual(store.load('nope'), null);
});

test('remove briše samo tu sesiju', () => {
  const store = new BacktestStorage(createMemoryStorage());
  store.save(sampleSession({ id: 'a' }));
  store.save(sampleSession({ id: 'b' }));
  store.remove('a');
  assert.strictEqual(store.load('a'), null);
  assert.ok(store.load('b'));
});

// ============================================================
// B) OTPORNOST NA POKVAREN ZAPIS
// ============================================================
test('nevalidan JSON se odbija (ne ruši listu)', () => {
  const raw = createMemoryStorage();
  raw.setItem('journal.backtest.session.bad', '{not json');
  const store = new BacktestStorage(raw);
  assert.strictEqual(store.load('bad'), null);
  assert.deepStrictEqual(store.list(), []);
});

test('pogrešna schema verzija se odbija', () => {
  assert.strictEqual(
    isValidSession({ version: 99, id: 'x', pair: 'EUR/USD', timeframe: '15m', cursor: 1, trades: [] }),
    false,
  );
});

test('zapis bez obaveznih polja se odbija', () => {
  assert.strictEqual(isValidSession({ version: 1, id: 'x' }), false);
  assert.strictEqual(isValidSession(null), false);
  assert.strictEqual(isValidSession('string'), false);
});

test('validan zapis prolazi isValidSession', () => {
  assert.strictEqual(isValidSession({ ...sampleSession(), version: 1, savedAt: 1 }), true);
});

// ============================================================
// C) LISTA + KVOTA
// ============================================================
test('list vraća sesije najnovije prve', () => {
  const store = new BacktestStorage(createMemoryStorage());
  store.save(sampleSession({ id: 'old', savedAt: 1000 }));
  store.save(sampleSession({ id: 'new', savedAt: 5000 }));
  const list = store.list();
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].id, 'new');
});

test('prune zadržava najviše 20 sesija', () => {
  const store = new BacktestStorage(createMemoryStorage());
  for (let i = 0; i < 25; i++) {
    store.save(sampleSession({ id: `s${i}`, savedAt: 1000 + i }));
  }
  const list = store.list();
  assert.strictEqual(list.length, 20, `očekivano 20, dobijeno ${list.length}`);
  assert.ok(list.some((s) => s.id === 's24'), 'najnoviji mora preživeti');
  assert.ok(!list.some((s) => s.id === 's0'), 'najstariji mora biti obrisan');
});

test('clearAll briše samo backtest sesije, ne druge ključeve', () => {
  const raw = createMemoryStorage();
  raw.setItem('theme', 'dark');
  raw.setItem('account_type', 'demo');
  const store = new BacktestStorage(raw);
  store.save(sampleSession({ id: 'x' }));
  store.clearAll();
  assert.strictEqual(raw.getItem('theme'), 'dark', 'drugi ključevi moraju ostati');
  assert.strictEqual(raw.getItem('account_type'), 'demo');
  assert.deepStrictEqual(store.list(), []);
});

test('save vraća false kada storage baci (kvota) umesto da pukne', () => {
  const failing = {
    ...createMemoryStorage(),
    setItem() { throw new Error('QuotaExceededError'); },
  };
  const store = new BacktestStorage(failing);
  assert.strictEqual(store.save(sampleSession()), false);
});

// ============================================================
// D) SIMULATOR RESTORE
// ============================================================
test('restore vraća zatvorene i otvoren trejd', () => {
  const s = new TradeSimulator();
  s.setCandles([{ time: 1, high: 2, low: 0, close: 1 }]);
  s.restore([
    { id: 1, direction: 'BUY', entry: 100, stopLoss: 99, takeProfit: 102,
      entryTime: 1, entryIndex: 0, exitTime: 2, exitIndex: 1, exitPrice: 102,
      outcome: 'win', rMultiple: 2, pips: 2 },
    { id: 2, direction: 'SELL', entry: 100, stopLoss: 101, takeProfit: 98,
      entryTime: 3, entryIndex: 2, exitTime: null, exitIndex: null, exitPrice: null,
      outcome: null, rMultiple: null, pips: null },
  ]);
  assert.strictEqual(s.getClosedTrades().length, 1);
  assert.ok(s.getOpenTrade(), 'otvoren trejd mora biti vraćen');
  assert.strictEqual(s.getOpenTrade().id, 2);
});

test('posle restore novi trejd dobija id iznad najvišeg', () => {
  const s = new TradeSimulator();
  s.setCandles([
    { time: 1, high: 2, low: 0, close: 1 },
    { time: 2, high: 2, low: 0, close: 1 },
  ]);
  s.restore([
    { id: 7, direction: 'BUY', entry: 100, stopLoss: 99, takeProfit: 102,
      entryTime: 1, entryIndex: 0, exitTime: 2, exitIndex: 1, exitPrice: 102,
      outcome: 'win', rMultiple: 2, pips: 2 },
  ]);
  const res = s.openTrade({ direction: 'BUY', entry: 1, stopLoss: 0.5, takeProfit: 2, entryTime: 2, entryIndex: 1 });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.trade.id, 8, 'id mora nastaviti od 8');
});

test('restore sa praznom listom čisti stanje', () => {
  const s = new TradeSimulator();
  s.setCandles([{ time: 1, high: 2, low: 0, close: 1 }]);
  s.openTrade({ direction: 'BUY', entry: 1, stopLoss: 0.5, takeProfit: 2, entryTime: 1, entryIndex: 0 });
  s.restore([]);
  assert.strictEqual(s.getOpenTrade(), null);
  assert.strictEqual(s.getClosedTrades().length, 0);
});

// ============================================================
// E) REPLAY ENGINE seek
// ============================================================
test('seek skače na indeks i pauzira playback', () => {
  const e = new ReplayEngine();
  e.load(100);
  e.play();
  e.seek(50);
  assert.strictEqual(e.getState().cursor, 50);
  assert.strictEqual(e.getState().playing, false, 'seek mora da pauzira');
});

test('seek clamp-uje u granice', () => {
  const e = new ReplayEngine();
  e.load(10);
  e.seek(999);
  assert.strictEqual(e.getState().cursor, 9, 'clamp na poslednju');
  e.seek(-5);
  assert.strictEqual(e.getState().cursor, 0, 'clamp na prvu');
});
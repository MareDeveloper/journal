'use strict';
/**
 * REPLAY ENGINE — čista logika kretanja kroz istoriju (Korak 2).
 *
 * Engine ne zna za DOM ni Angular, samo za niz sveća. Zato se brzina, pauza,
 * step i kraj mogu proveriti deterministički, bez browsera.
 *
 * POKRETANJE
 * ----------
 * Angular build ne emituje Node-importable JS, pa se ovaj modul kompajlira
 * izolovano pre testa:
 *
 *   npx tsc src/app/components/backtest/replay-engine.ts \
 *     --outDir /tmp/replaybuild --target ES2022 --module commonjs --skipLibCheck
 *   node --test test/replay-engine.test.js
 *
 * (skripta `npm run test:replay` radi oboje)
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const BUILT = process.env.REPLAY_ENGINE_BUILD
  || path.join('/tmp', 'replaybuild', 'replay-engine.js');

let ReplayEngine, REPLAY_SPEEDS, centeredLogicalRange, replayBarsForWidth;
try {
  ({ ReplayEngine, REPLAY_SPEEDS, centeredLogicalRange, replayBarsForWidth } = require(BUILT));
} catch {
  throw new Error(
    `replay-engine.js not found at ${BUILT}. Build it first:\n` +
    `  npx tsc src/app/components/backtest/replay-engine.ts --outDir /tmp/replaybuild --target ES2022 --module commonjs --skipLibCheck`,
  );
}

/** Napravi engine sa N sveća i vrati [engine, states]. */
function makeEngine(total, speed) {
  const engine = new ReplayEngine();
  const states = [];
  engine.onChange = (s) => states.push({ ...s });
  engine.load(total);
  if (speed) engine.setSpeed(speed);
  states.length = 0;   // ignoriši initial load/setSpeed emisije
  return { engine, states };
}

// ============================================================
// A) INICIJALNO STANJE
// ============================================================
test('load postavlja cursor na 0 (jedna vidljiva sveća, kao TV replay)', () => {
  const engine = new ReplayEngine();
  engine.load(100);
  const s = engine.getState();
  assert.strictEqual(s.cursor, 0, 'start sa 1 vidljivom svećom');
  assert.strictEqual(s.total, 100);
  assert.strictEqual(s.playing, false);
  assert.strictEqual(engine.visibleCount(), 1);
  assert.strictEqual(engine.isAtEnd(), false);
});

test('load(0) ne pravi duha — cursor je -1 i play ne radi', () => {
  const engine = new ReplayEngine();
  engine.load(0);
  assert.strictEqual(engine.getState().cursor, -1);
  assert.strictEqual(engine.visibleCount(), 0);
  assert.strictEqual(engine.isAtEnd(), true);
  engine.play();
  assert.strictEqual(engine.getState().playing, false, 'play bez sveća ne sme da krene');
});

// ============================================================
// B) STEP
// ============================================================
test('step pomera cursor napred i povećava broj vidljivih sveća', () => {
  const { engine } = makeEngine(50);
  engine.step();
  engine.step();
  assert.strictEqual(engine.getState().cursor, 2);
  assert.strictEqual(engine.visibleCount(), 3);
});

test('step na kraju se zaustavlja i okida onEnd', () => {
  const { engine } = makeEngine(3);
  let ended = 0;
  engine.onEnd = () => { ended++; };
  engine.step();   // 1
  engine.step();   // 2 (kraj)
  assert.strictEqual(engine.getState().cursor, 2);
  assert.strictEqual(engine.isAtEnd(), true);
  assert.strictEqual(ended, 1, 'onEnd mora se pozvati tačno jednom na kraju');
  engine.step();   // preko kraja
  assert.strictEqual(engine.getState().cursor, 2, 'ne sme preko poslednje sveće');
});

test('stepBack vraća jednu sveću, ali ne ispod 0', () => {
  const { engine } = makeEngine(10);
  engine.step();
  engine.step();
  engine.stepBack();
  assert.strictEqual(engine.getState().cursor, 1);
  engine.stepBack();
  engine.stepBack();   // već na 0
  assert.strictEqual(engine.getState().cursor, 0, 'ne sme ispod nule');
});

// ============================================================
// C) PLAY / PAUSE / RESET
// ============================================================
test('play postavlja playing=true, pause ga gasi', () => {
  const { engine } = makeEngine(100);
  engine.play();
  assert.strictEqual(engine.getState().playing, true);
  engine.pause();
  assert.strictEqual(engine.getState().playing, false);
});

test('toggle menja stanje', () => {
  const { engine } = makeEngine(100);
  engine.toggle();
  assert.strictEqual(engine.getState().playing, true);
  engine.toggle();
  assert.strictEqual(engine.getState().playing, false);
});

test('play sa kraja ponovo kreće od početka', () => {
  const engine = new ReplayEngine();
  engine.load(5);
  for (let i = 0; i < 10; i++) engine.step();   // dođi do kraja
  assert.strictEqual(engine.isAtEnd(), true);
  engine.play();
  assert.strictEqual(engine.getState().cursor, 0, 'play na kraju = restart');
  assert.strictEqual(engine.getState().playing, true);
  engine.pause();
});

test('reset vraća na početak i zaustavlja playback', () => {
  const { engine } = makeEngine(20);
  engine.step();
  engine.step();
  engine.play();
  engine.reset();
  assert.strictEqual(engine.getState().cursor, 0);
  assert.strictEqual(engine.getState().playing, false);
});

// ============================================================
// D) BRZINA
// ============================================================
test('dostupne brzine su 1,2,5,10,50', () => {
  assert.deepStrictEqual(REPLAY_SPEEDS, [1, 2, 5, 10, 50]);
});

test('setSpeed menja brzinu i emituje stanje', () => {
  const { engine, states } = makeEngine(100);
  engine.setSpeed(50);
  assert.strictEqual(engine.getSpeed(), 50);
  assert.strictEqual(states.length, 1, 'promena brzine mora da emituje onChange');
  assert.strictEqual(states[0].speed, 50);
});

test('default brzina je 2', () => {
  const engine = new ReplayEngine();
  assert.strictEqual(engine.getSpeed(), 2);
});

// ============================================================
// E) TIMER — napredak u realnom vremenu
// ============================================================
test('play pomera cursor s vremenom (timer radi)', async () => {
  const engine = new ReplayEngine();
  engine.load(1000);
  engine.setSpeed(50);        // 50 sveća/s → 20 ms po sveći
  engine.play();
  await new Promise((r) => setTimeout(r, 130));
  engine.pause();
  const advanced = engine.getState().cursor;
  assert.ok(advanced > 2, `cursor je napredovao samo do ${advanced} — timer ne radi`);
  engine.dispose();
});

test('dispose zaustavlja timer', async () => {
  const engine = new ReplayEngine();
  engine.load(1000);
  engine.setSpeed(50);
  engine.play();
  engine.dispose();
  const at = engine.getState().cursor;
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(engine.getState().cursor, at, 'posle dispose cursor ne sme da se menja');
});

// ============================================================
// F) onChange emisije
// ============================================================
test('svaki step emituje tačno jedno stanje sa novim cursorom', () => {
  const { engine, states } = makeEngine(10);
  engine.step();
  engine.step();
  assert.strictEqual(states.length, 2);
  assert.deepStrictEqual(states.map((s) => s.cursor), [1, 2]);
});
// ============================================================
// E) REPLAY VIEWPORT — kursor u SREDINI, ne na desnoj ivici
// ============================================================
test('centeredLogicalRange drži kursor u sredini prozora', () => {
  const bars = 100;
  const r = centeredLogicalRange(500, bars, 1000);
  assert.deepStrictEqual(r, { from: 450, to: 550 });
  // Kursor je tačno na sredini: (from + to) / 2 === cursor
  assert.strictEqual((r.from + r.to) / 2, 500);
});

test('centeredLogicalRange: prozor je FIKSNE širine dok kursor raste', () => {
  // Ovo je suština bug-a: ranije je scrollToRealTime() gurao kursor na DESNU ivicu,
  // pa je opseg bio [cursor-N, cursor] i sveće su „bežale" udesno.
  const bars = 120;
  const widths = [];
  const centers = [];
  for (const cursor of [100, 150, 200, 500]) {
    const r = centeredLogicalRange(cursor, bars, 1000);
    widths.push(r.to - r.from);
    centers.push((r.from + r.to) / 2);
  }
  assert.deepStrictEqual(widths, [120, 120, 120, 120], 'širina se ne menja');
  assert.deepStrictEqual(centers, [100, 150, 200, 500], 'kursor ostaje u centru');
});

test('centeredLogicalRange ostavlja prazan prostor DESNO od kursora (budućnost)', () => {
  const r = centeredLogicalRange(300, 100, 1000);
  assert.ok(r.to > 300, 'desna ivica je iznad kursora → vidi se kako se sveća formira');
  assert.strictEqual(r.to - 300, 50, 'pola prozora je budućnost');
});

test('centeredLogicalRange ne ide levo od nulte sveće', () => {
  // Na početku replay-a nema istorije — chart ne sme da prikaže prazno levo.
  const r = centeredLogicalRange(3, 100, 1000);
  assert.strictEqual(r.from, 0);
  assert.strictEqual(r.to, 100, 'širina ostaje ista');
});

test('centeredLogicalRange vraća null pre prve sveće', () => {
  assert.strictEqual(centeredLogicalRange(-1, 100, 1000), null);
});

test('replayBarsForWidth: čitljiv broj sveća uz clamp', () => {
  assert.strictEqual(replayBarsForWidth(800), 100);
  assert.strictEqual(replayBarsForWidth(1600), 200);
  // Clamp: preusko / preširoko ne sme da razbije prikaz.
  assert.strictEqual(replayBarsForWidth(100), 40);
  assert.strictEqual(replayBarsForWidth(10000), 400);
  // Nepoznata širina (0 / undefined) → razuman default.
  assert.strictEqual(replayBarsForWidth(0), 100);
});

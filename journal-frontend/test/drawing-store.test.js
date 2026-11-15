'use strict';
/**
 * DRAWING MODEL + STORE (Faza 2).
 *
 * Bez DOM-a: model drži geometriju, store drži kolekciju/alat/undo. Render je
 * odvojen u `drawing-layer.ts` (canvas), pa se sve pravilo može proveriti ovde.
 *
 * POKRETANJE: npm run test:replay
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const BUILD = process.env.REPLAY_ENGINE_BUILD || '/tmp/replaybuild';

let model, storeMod;
try {
  model = require(path.join(BUILD, 'drawing-model.js'));
  storeMod = require(path.join(BUILD, 'drawing-store.js'));
} catch {
  throw new Error(`Build the modules first (npm run test:replay). Looked in ${BUILD}`);
}

const { pointsRequired, zoneBounds, drawingHitTest, newDrawingId } = model;
const { DrawingStore, DEFAULT_DRAWING_COLOR } = storeMod;

const P = (time, price) => ({ time, price });

// ============================================================
// A) MODEL — osnovna pravila
// ============================================================
test('pointsRequired po alatu', () => {
  assert.strictEqual(pointsRequired('hline'), 1);
  assert.strictEqual(pointsRequired('zone'), 2);
  assert.strictEqual(pointsRequired('trend'), 2);
  assert.strictEqual(pointsRequired('triangle'), 3);
});

test('zoneBounds normalizuje bez obzira na redosled crtanja', () => {
  const z = { kind: 'zone', a: P(200, 1.20), b: P(100, 1.10) };
  const b = zoneBounds(z);
  assert.deepStrictEqual(b, { fromTime: 100, toTime: 200, minPrice: 1.10, maxPrice: 1.20 });
});

test('generisan id je jedinstven i prefiksovan', () => {
  const ids = new Set(Array.from({ length: 200 }, () => newDrawingId()));
  assert.strictEqual(ids.size, 200, 'id-evi moraju biti jedinstveni');
  for (const id of ids) assert.match(id, /^d_/);
});

// ============================================================
// B) HIT TEST
// ============================================================
test('hit test: zona hvata tačke unutar opsega, ne spolja', () => {
  const z = { kind: 'zone', a: P(100, 1.10), b: P(200, 1.20) };
  assert.strictEqual(drawingHitTest(z, 150, 1.15, 0, 0.001), true, 'unutar');
  assert.strictEqual(drawingHitTest(z, 250, 1.15, 0, 0.001), false, 'vreme van');
  assert.strictEqual(drawingHitTest(z, 150, 1.30, 0, 0.001), false, 'cena van');
});

test('hit test: hline hvata po ceni, ignorše vreme', () => {
  const h = { kind: 'hline', price: 1.15 };
  assert.strictEqual(drawingHitTest(h, 0, 1.1505, 0, 0.002), true);
  assert.strictEqual(drawingHitTest(h, 999999, 1.1505, 0, 0.002), true, 'vreme nije bitno');
  assert.strictEqual(drawingHitTest(h, 0, 1.20, 0, 0.001), false);
});

test('hit test: trend linija hvata tačku na liniji, ne van', () => {
  const t = { kind: 'trend', a: P(100, 1.0), b: P(200, 2.0) };
  // Sredina linije: vreme 150, cena 1.5
  assert.strictEqual(drawingHitTest(t, 150, 1.5, 100, 0.1), true);
  assert.strictEqual(drawingHitTest(t, 150, 1.9, 100, 0.1), false);
});

test('hit test: trougao hvata unutrašnjost', () => {
  const tri = { kind: 'triangle', a: P(0, 0), b: P(100, 0), c: P(50, 100) };
  assert.strictEqual(drawingHitTest(tri, 50, 30, 5, 5), true, 'unutar');
  assert.strictEqual(drawingHitTest(tri, 5, 90, 5, 5), false, 'izvan');
});

// ============================================================
// C) STORE — tok crtanja
// ============================================================
test('extendRight: crtež se prvo formira pa PRODUŽUJE udesno', () => {
  // INCIDENT: korisnik nacrta zonu, ona stane na drugoj tački i "gleda u prošlost".
  // Traži se TradingView ponašanje: formiraj, pa produži koliko želiš.
  const s = new DrawingStore();
  s.setTool('zone');
  s.addPoint(P(100, 1.10));
  s.addPoint(P(200, 1.20));
  const d = s.getDrawings()[0];
  assert.strictEqual(d.extendRight, undefined, 'novi crtež nije produžen po defaultu');

  s.select(d.id);
  assert.strictEqual(s.toggleExtendRight(), true, 'toggle uspeva');
  assert.strictEqual(s.getDrawings()[0].extendRight, true, 'produžen udesno');

  assert.strictEqual(s.toggleExtendRight(), true);
  assert.strictEqual(s.getDrawings()[0].extendRight, false, 'toggle nazad');
});

test('extendRight: nivo (hline) se ne produžuje — ionako je preko celog charta', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(100, 1.10));
  const d = s.getDrawings()[0];
  s.select(d.id);
  assert.strictEqual(s.toggleExtendRight(), false, 'hline se ne menja');
});

test('extendRight: bez selekcije ne radi ništa', () => {
  const s = new DrawingStore();
  s.setTool('zone');
  s.addPoint(P(100, 1.10));
  s.addPoint(P(200, 1.20));
  s.select(null);
  assert.strictEqual(s.toggleExtendRight(), false);
  assert.strictEqual(s.getDrawings()[0].extendRight, undefined);
});

test('zone: dve tačke kompletiraju crtež', () => {
  const s = new DrawingStore();
  s.setTool('zone');
  assert.strictEqual(s.addPoint(P(100, 1.10)), false, 'posle prve tačke nije gotovo');
  assert.strictEqual(s.getPending().length, 1);
  assert.strictEqual(s.addPoint(P(200, 1.20)), true, 'posle druge jeste');
  assert.strictEqual(s.getDrawings().length, 1);
  assert.strictEqual(s.getDrawings()[0].kind, 'zone');
  assert.strictEqual(s.getPending().length, 0, 'pending se čisti');
});

test('triangle traži TRI tačke', () => {
  const s = new DrawingStore();
  s.setTool('triangle');
  assert.strictEqual(s.addPoint(P(1, 1)), false);
  assert.strictEqual(s.addPoint(P(2, 2)), false);
  assert.strictEqual(s.addPoint(P(3, 3)), true);
  assert.strictEqual(s.getDrawings()[0].kind, 'triangle');
});

test('hline se kompletira jednom tačkom', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  assert.strictEqual(s.addPoint(P(100, 1.155)), true);
  assert.strictEqual(s.getDrawings()[0].kind, 'hline');
  assert.strictEqual(s.getDrawings()[0].price, 1.155);
});

test('alat ostaje aktivan za sledeći crtež', () => {
  const s = new DrawingStore();
  s.setTool('zone');
  s.addPoint(P(1, 1)); s.addPoint(P(2, 2));
  assert.strictEqual(s.getTool(), 'zone', 'alat ostaje aktivan');
  s.addPoint(P(3, 3)); s.addPoint(P(4, 4));
  assert.strictEqual(s.getDrawings().length, 2);
});

test('bez alata addPoint ne radi ništa', () => {
  const s = new DrawingStore();
  assert.strictEqual(s.addPoint(P(1, 1)), false);
  assert.strictEqual(s.getDrawings().length, 0);
});

test('nevalidne koordinate se ignorišu', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  assert.strictEqual(s.addPoint(P(Number.NaN, 1)), false);
  assert.strictEqual(s.addPoint(P(1, Number.NaN)), false);
  assert.strictEqual(s.getDrawings().length, 0);
});

test('cancelPending prekida nedovršen crtež, alat ostaje', () => {
  const s = new DrawingStore();
  s.setTool('triangle');
  s.addPoint(P(1, 1));
  s.cancelPending();
  assert.strictEqual(s.getPending().length, 0);
  assert.strictEqual(s.getTool(), 'triangle', 'alat i dalje aktivan');
  assert.strictEqual(s.getDrawings().length, 0, 'ništa nije sačuvano');
});

// ============================================================
// D) STORE — undo / brisanje
// ============================================================
test('undo vraća prethodno stanje', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  s.addPoint(P(2, 2));
  assert.strictEqual(s.getDrawings().length, 2);
  assert.strictEqual(s.undo(), true);
  assert.strictEqual(s.getDrawings().length, 1, 'undo skida poslednji');
  assert.strictEqual(s.undo(), true);
  assert.strictEqual(s.getDrawings().length, 0);
  assert.strictEqual(s.undo(), false, 'nema više za undo');
});

test('removeById briše konkretan crtež i može se poništiti', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  s.addPoint(P(2, 2));
  const id = s.getDrawings()[0].id;
  assert.strictEqual(s.removeById(id), true);
  assert.strictEqual(s.getDrawings().length, 1);
  assert.strictEqual(s.removeById('nepostoji'), false);
  s.undo();
  assert.strictEqual(s.getDrawings().length, 2, 'undo vraća obrisani');
});

test('clear briše sve i undo-abilno je', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  s.addPoint(P(2, 2));
  s.clear();
  assert.strictEqual(s.getDrawings().length, 0);
  s.undo();
  assert.strictEqual(s.getDrawings().length, 2);
});

test('replaceAll učitava sesiju i čisti undo istoriju', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  s.replaceAll([
    { id: 'a', kind: 'hline', color: '#fff', width: 2, price: 1.5 },
    { id: 'b', kind: 'zone', color: '#fff', width: 2, a: P(1, 1), b: P(2, 2) },
  ]);
  assert.strictEqual(s.getDrawings().length, 2);
  assert.strictEqual(s.undo(), false, 'undo istorija je očišćena');
});

test('replaceAll sa nevalidnim ulazom ne ruši store', () => {
  const s = new DrawingStore();
  s.replaceAll(null);
  assert.strictEqual(s.getDrawings().length, 0);
  s.replaceAll([{ kind: 'zone' }]);   // bez id-a
  assert.strictEqual(s.getDrawings().length, 0, 'crteži bez id-a se odbacuju');
});

test('setStyle menja boju budućih crteža', () => {
  const s = new DrawingStore();
  assert.strictEqual(s.getStyle().color, DEFAULT_DRAWING_COLOR);
  s.setStyle({ color: '#ff0000', width: 3 });
  s.setTool('hline');
  s.addPoint(P(1, 1));
  const d = s.getDrawings()[0];
  assert.strictEqual(d.color, '#ff0000');
  assert.strictEqual(d.width, 3);
});

test('zona dobija default fill, hline ne', () => {
  const s = new DrawingStore();
  s.setTool('zone');
  s.addPoint(P(1, 1)); s.addPoint(P(2, 2));
  const zone = s.getDrawings()[0];
  assert.ok(zone.fill, 'zona mora imati fill');

  s.setTool('hline');
  s.addPoint(P(3, 3));
  const hline = s.getDrawings()[1];
  assert.strictEqual(hline.fill, undefined, 'hline ne dobija fill');
});

test('onChange se emituje pri svakoj promeni', () => {
  const s = new DrawingStore();
  let calls = 0;
  s.onChange = () => { calls++; };
  s.setTool('zone');      // 1
  s.addPoint(P(1, 1));    // 2
  s.addPoint(P(2, 2));    // 3
  s.undo();               // 4
  assert.strictEqual(calls, 4);
});

test('undo istorija je ograničena na 50 stanja', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  for (let i = 0; i < 60; i++) s.addPoint(P(i, i));
  let undos = 0;
  while (s.undo()) undos++;
  assert.ok(undos <= 50, `undo je vratio ${undos} stanja, mora biti ≤ 50`);
});

// ============================================================
// E) HORIZONTALNO CRTANJE — interpolacija preko logičkog indeksa
// ============================================================
/**
 * INCIDENT: "crteži mogu samo vertikalno da se crtaju, horizontalno ne".
 *
 * Uzrok: `coordinateToTime(x)` vraća `null` kada x nije TAČNO na sveći ("if there
 * are no bars found on that coordinate"). Klik između sveća = null = tačka se
 * nikad ne postavi, pa je crtež radio samo kad se klikne u centar sveće.
 *
 * Rešenje: `coordinateToLogical(x)` daje frakcioni indeks (radi za svaki x), a
 * vreme se interpolira između susednih sveća.
 *
 * Ovde testiramo interpolacionu matematiku kroz mock time-scale.
 */
const { DrawingLayer } = require(path.join(BUILD, 'drawing-layer.js'));

/** Mock chart: coordinateToLogical vraća zadati logički indeks. */
function mockChart(logical, xFor) {
  return {
    timeScale: () => ({
      coordinateToLogical: () => logical,
      logicalToCoordinate: (l) => (xFor ? xFor(l) : l * 10),
    }),
  };
}

test('xToTime interpolira između dve sveće (klik IZMEĐU sveća)', () => {
  const times = [1000, 2000, 3000, 4000];
  // logički indeks 1.5 = tačno između sveće 1 (t=2000) i 2 (t=3000)
  const t = DrawingLayer.xToTime(mockChart(1.5), 15, times);
  assert.strictEqual(t, 2500, 'mora biti sredina između dve sveće');
});

test('xToTime na sveći vraća tačno to vreme', () => {
  const times = [1000, 2000, 3000];
  assert.strictEqual(DrawingLayer.xToTime(mockChart(2), 20, times), 3000);
  assert.strictEqual(DrawingLayer.xToTime(mockChart(0), 0, times), 1000);
});

test('xToTime radi za 0.25 frakciju (klik blizu sveće)', () => {
  const times = [1000, 2000];
  assert.strictEqual(DrawingLayer.xToTime(mockChart(0.25), 2, times), 1250);
});

test('xToTime ekstrapolira desno od poslednje sveće (budući prostor)', () => {
  const times = [1000, 2000, 3000];   // last = 2
  // logički 3 = jedna sveća desno od poslednje (korak 1000) → 3000 + 1*1000
  assert.strictEqual(DrawingLayer.xToTime(mockChart(3), 30, times), 4000);
  // logički 4 = dve sveće desno → 3000 + 2*1000
  assert.strictEqual(DrawingLayer.xToTime(mockChart(4), 40, times), 5000);
});

test('xToTime ekstrapolira levo od prve sveće', () => {
  const times = [2000, 3000, 4000];
  const t = DrawingLayer.xToTime(mockChart(-1), -10, times);
  assert.strictEqual(t, 1000, 'jedan korak levo');
});

test('xToTime bez sveća vraća null', () => {
  assert.strictEqual(DrawingLayer.xToTime(mockChart(1.5), 15, []), null);
  assert.strictEqual(DrawingLayer.xToTime(mockChart(1.5), 15, null), null);
});

test('xToTime vraća null kada chart nema podataka', () => {
  assert.strictEqual(DrawingLayer.xToTime(mockChart(null), 0, [1000, 2000]), null);
});

test('vremena uvek monotono rastu (bez NaN u crtežu)', () => {
  const times = [1000, 2000, 3000, 4000];
  let prev = -Infinity;
  for (let logical = 0; logical <= 3; logical += 0.1) {
    const t = DrawingLayer.xToTime(mockChart(logical), logical * 10, times);
    assert.ok(Number.isFinite(t), `logical=${logical} mora dati konačan broj`);
    assert.ok(t >= prev, 'vreme mora monotono rasti');
    prev = t;
  }
});

// ============================================================
// F) KORAK 5: pomeranje, ručke, selekcija, oznake
// ============================================================
const { drawingHandles, moveDrawing, moveHandle, setDrawingLabel } = model;

test('drawingHandles vraća tačan broj ručki po tipu', () => {
  assert.strictEqual(drawingHandles({ kind: 'zone', a: P(1, 1), b: P(2, 2) }).length, 2);
  assert.strictEqual(drawingHandles({ kind: 'trend', a: P(1, 1), b: P(2, 2) }).length, 2);
  assert.strictEqual(
    drawingHandles({ kind: 'triangle', a: P(1, 1), b: P(2, 2), c: P(3, 3) }).length, 3,
  );
  const h = drawingHandles({ kind: 'hline', price: 1.5 });
  assert.strictEqual(h.length, 1);
  assert.strictEqual(h[0].id, 'price');
});

test('moveDrawing pomera zonu po vremenu I ceni', () => {
  const z = { id: 'z', kind: 'zone', color: '#fff', width: 2, a: P(100, 1.10), b: P(200, 1.20) };
  const moved = moveDrawing(z, 50, 0.01);
  assert.deepStrictEqual(moved.a, P(150, 1.11));
  assert.deepStrictEqual(moved.b, P(250, 1.21));
  // Original ostaje netaknut (vraća NOVI objekat).
  assert.deepStrictEqual(z.a, P(100, 1.10));
});

test('moveDrawing pomera hline SAMO po ceni (vreme je ne definiše)', () => {
  const h = { id: 'h', kind: 'hline', color: '#fff', width: 2, price: 1.15 };
  const moved = moveDrawing(h, 9999, 0.05);
  assert.strictEqual(moved.price, 1.2, 'cena se pomera');
  assert.strictEqual(moved.kind, 'hline');
});

test('moveHandle pomera samo jedno teme', () => {
  const z = { id: 'z', kind: 'zone', color: '#fff', width: 2, a: P(100, 1.10), b: P(200, 1.20) };
  const moved = moveHandle(z, 'a', P(150, 1.30));
  assert.deepStrictEqual(moved.a, P(150, 1.30), 'teme a je pomereno');
  assert.deepStrictEqual(moved.b, P(200, 1.20), 'teme b je netaknuto');
});

test('moveHandle za trougao pomera treće teme', () => {
  const t = { id: 't', kind: 'triangle', color: '#fff', width: 2, a: P(1, 1), b: P(2, 2), c: P(3, 3) };
  const moved = moveHandle(t, 'c', P(9, 9));
  assert.deepStrictEqual(moved.c, P(9, 9));
  assert.deepStrictEqual(moved.a, P(1, 1));
});

test('setDrawingLabel trimuje i briše praznu oznaku', () => {
  const z = { id: 'z', kind: 'hline', color: '#fff', width: 2, price: 1 };
  assert.strictEqual(setDrawingLabel(z, '  Demand  ').label, 'Demand');
  assert.strictEqual(setDrawingLabel(z, '   ').label, undefined, 'prazno = bez oznake');
  assert.strictEqual(setDrawingLabel(z, undefined).label, undefined);
});

test('store: selekcija se pamti i menja', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  s.addPoint(P(2, 2));
  const [d1, d2] = s.getDrawings();

  s.select(d1.id);
  assert.strictEqual(s.getSelected()?.id, d1.id);
  s.select(d2.id);
  assert.strictEqual(s.getSelected()?.id, d2.id);
  s.select(null);
  assert.strictEqual(s.getSelected(), null);
});

test('store: selekcija nepostojećeg id-a se ignoriše', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  s.select('nepostoji');
  assert.strictEqual(s.getSelectedId(), null, 'selekcija ostaje nepromenjena');
});

test('store: brisanje izabranog crteža čisti selekciju', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  const id = s.getDrawings()[0].id;
  s.select(id);
  s.removeById(id);
  assert.strictEqual(s.getSelectedId(), null, 'selekcija mora biti očišćena');
});

test('store: uklanjanje selekcije posle undo-a koji je briše', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  const id = s.getDrawings()[0].id;
  s.select(id);
  s.clear();                       // undo snapshot čuva crtež
  assert.strictEqual(s.getSelectedId(), null, 'clear čisti selekciju');
  s.undo();                        // crtež se vraća
  assert.strictEqual(s.getDrawings().length, 1);
});

test('store: updateDrawing menja crtež i može da upiše undo', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  const d = s.getDrawings()[0];

  const moved = moveDrawing(d, 0, 0.5);
  s.updateDrawing(moved, false);
  assert.strictEqual(s.getDrawings()[0].price, d.price + 0.5);

  // Bez undo zapisa — undo vraća stanje PRE dodavanja crteža (nema ga).
  const moved2 = moveDrawing(s.getDrawings()[0], 0, 0.5);
  s.updateDrawing(moved2, true);
  assert.strictEqual(s.undo(), true);
  assert.strictEqual(s.getDrawings()[0].price, d.price + 0.5, 'undo vraća stanje pre drugog pomeranja');
});

test('store: pushUndoSnapshot čuva original za undo posle drag-a', () => {
  const s = new DrawingStore();
  s.setTool('hline');
  s.addPoint(P(1, 1));
  const original = JSON.parse(JSON.stringify(s.getDrawings()[0]));

  // Simuliraj drag: mnogo update-a bez undo-a, pa jedan snapshot na kraju.
  for (let i = 1; i <= 5; i++) {
    s.updateDrawing(moveDrawing(original, 0, i * 0.1) /* svaki put od originala */, false);
  }
  const finalPrice = s.getDrawings()[0].price;
  s.pushUndoSnapshot(original);

  assert.strictEqual(s.undo(), true);
  assert.strictEqual(s.getDrawings()[0].price, original.price, 'undo vraća cenu pre drag-a');
  assert.notStrictEqual(original.price, finalPrice, 'drag je zaista pomerio crtež');
});
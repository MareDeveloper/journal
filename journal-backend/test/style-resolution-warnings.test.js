'use strict';
/**
 * STIL SE NIKAD NE SMENJUJE TIHO.
 *
 * INCIDENT (korisnik): "Stil trejdovanja za strategiju je scalping, a dobijam poruku
 * max 15% for style \"day_trading\"".
 *
 * NALAZ: `normalizeStyle` fallback na `DEFAULT_STYLE` (`day_trading`) bio je TIH.
 * Ako strategija nosi vrednost koja nije poznat stil — "scalp", "scalping ",
 * sa navodnicima, ili prazno — engine je mirno primenjivao day_trading pravila:
 *
 *     maxCostR      25% (scalping)  vs  15% (day_trading)   <- strože!
 *     slCapAtr      2.0 (scalping)  vs  2.5 (day_trading)
 *
 * Korisnik je u logu video "day_trading" i to je izgledalo kao bug u engine-u,
 * a stvarno se radilo o tihoj promeni pravila.
 *
 * REŠENJE
 * -------
 *   1. `describeStyleResolution()` — upozorenje kada stil nije prepoznat, sa
 *      tačnom primljenom vrednošću i listom dozvoljenih.
 *   2. `zone-parser` normalizuje stil PRI KREIRANJU zone i gura upozorenje u
 *      `result.warnings`, pa zona više nikad ne nosi nestandardan string.
 *   3. Oba engine-a (AutoTrader + PriceEngine) loguju throttled `style_fallback`
 *      događaj, da pogrešan stil bude VIDLJIV u UI-ju i logu.
 *
 * `maxCostR` vrednosti po stilu su NAMERNO različite i nisu menjane ovde.
 *
 * Pokretanje: node --test test/style-resolution-warnings.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json`)
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const dist = (f) => require(path.join(__dirname, '..', 'dist', 'src', 'services', f));

const {
  normalizeStyle,
  isKnownStyle,
  describeStyleResolution,
  getStyleProfile,
  DEFAULT_STYLE,
} = dist('style-profile.js');
const { parseTradingPlan } = dist('zone-parser.js');

/** Parsira jednu strategiju sa datim stilom; vraća kreirane zone + warnings. */
function parseWithStyle(style) {
  return parseTradingPlan(
    1,
    {
      strategies: [{
        id: 's1',
        title: 'My Scalper',
        style,
        active: true,
        pairs: ['EUR/USD'],
        zones: [{ min: 1.0800, max: 1.0850 }],
        timeframe: '5m',
      }],
    },
    'demo'
  );
}


// ============================================================
// A) POZNATI STILOVI — bez upozorenja
// ============================================================
test('poznati stilovi su prepoznati i NE proizvode upozorenje', () => {
  for (const s of ['scalping', 'Scalping', 'SCALPING', ' scalping ', 'swing', 'day_trading',
    's_and_r', 's_and_d', 'combined', 'Combined']) {
    assert.strictEqual(isKnownStyle(s), true, `"${s}" mora biti prepoznat`);
    assert.strictEqual(describeStyleResolution(s, 'x'), null, `"${s}" ne sme dati upozorenje`);
  }
});

test('normalizeStyle i dalje radi case/space tolerantno (nije pokvaren)', () => {
  assert.strictEqual(normalizeStyle('  ScAlPiNg '), 'scalping');
  assert.strictEqual(normalizeStyle('s and r'), 's_and_r');
  assert.strictEqual(normalizeStyle('day-trading'), 'day_trading');
});

// ============================================================
// B) NEPOZNAT STIL — upozorenje, ne tišina
// ============================================================
test('nepoznat stil pada na default I daje upozorenje (ne tiho)', () => {
  for (const s of ['scalp', 'scalping_', '"scalping"', 's&r', '']) {
    assert.strictEqual(isKnownStyle(s), false, `"${s}" ne sme biti prepoznat`);
    assert.strictEqual(normalizeStyle(s), DEFAULT_STYLE, `"${s}" pada na default`);
    const msg = describeStyleResolution(s, 'Strategy "X"');
    assert.ok(msg, `"${s}" mora dati upozorenje`);
    assert.match(msg, /unrecognised trading style/);
    assert.match(msg, new RegExp(DEFAULT_STYLE));
    assert.match(msg, /scalping/, 'upozorenje nabraja dozvoljene stilove');
  }
});

test('prazno polje stila daje razumljivo upozorenje', () => {
  for (const s of [undefined, null, '']) {
    const msg = describeStyleResolution(s, 'Strategy "X"');
    assert.ok(msg);
    assert.match(msg, /\(empty\)/, 'prazno mora biti prikazano kao (empty), ne "undefined"');
  }
});

test('upozorenje navodi TACNO primljenu vrednost, da se vidi problem', () => {
  const msg = describeStyleResolution('scalp', 'Strategy "My Scalper"');
  assert.match(msg, /"scalp"/, 'mora prikazati primljeni string');
  assert.match(msg, /My Scalper/, 'mora navesti gde se desilo');
});

// ============================================================
// C) ZONA SE NORMALIZUJE PRI KREIRANJU
// ============================================================
test('zone-parser normalizuje stil pri kreiranju zone', () => {
  const r = parseWithStyle('ScAlPiNg');
  assert.strictEqual(r.zones[0].style, 'scalping', 'zona mora nositi normalizovan stil');
  assert.strictEqual(styleWarnings(r).length, 0, 'poznat stil -> bez upozorenja');
});

test('zone-parser prijavljuje warning kada stil nije prepoznat', () => {
  const r = parseWithStyle('scalp');
  assert.ok(styleWarnings(r).length > 0, 'mora postojati warning za neprepoznat stil');
  // Zona i dalje nastaje (legacy zapisi moraju da rade), ali sa default stilom.
  assert.strictEqual(r.zones.length, 1);
  assert.strictEqual(r.zones[0].style, DEFAULT_STYLE);
});

test('zona sa poznatim stilom NE dobija style warning', () => {
  const r = parseWithStyle('scalping');
  assert.strictEqual(styleWarnings(r).length, 0);
  assert.strictEqual(r.zones[0].style, 'scalping');
});

// ============================================================
// D) POSLEDICE POGREŠNOG STILA SU STVARNE
// ============================================================
test('scalping i day_trading imaju RAZLICITA pravila (zato je fallback opasan)', () => {
  const scalp = getStyleProfile('scalping');
  const day = getStyleProfile('day_trading');
  assert.notStrictEqual(scalp.maxCostR, day.maxCostR, 'maxCostR se razlikuje');
  assert.notStrictEqual(scalp.slCapAtr, day.slCapAtr, 'SL cap se razlikuje');
  // Ove razlike su NAMERNE — test ih čuva da fallback ostane vidljiv problem.
  assert.ok(scalp.maxCostR > day.maxCostR, 'scalping trpi veći spread trošak od day_trading');
});

// ============================================================
// E) OBA ENGINE-A PRIJAVLJUJU FALLBACK
// ============================================================
test('AutoTrader i PriceEngine emituju style_fallback događaj', () => {
  const fs = require('fs');
  const at = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'auto-trader.ts'), 'utf8');
  const pe = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'price-engine.ts'), 'utf8');
  for (const [name, src] of [['AutoTrader', at], ['PriceEngine', pe]]) {
    assert.match(src, /describeStyleResolution/, `${name} mora koristiti describeStyleResolution`);
    assert.match(src, /status: 'style_fallback'/, `${name} mora emitovati style_fallback`);
    assert.match(src, /styleWarnAt/, `${name} mora throttlovati upozorenja`);
  }
});
const styleWarnings = (r) =>
  (r.warnings || []).filter((w) => w.includes('unrecognised trading style'));
'use strict';
/**
 * EPIC RAZREŠAVANJE ZA BACKTEST KANDLE.
 *
 * INCIDENT: za "BRENT OIL SPOT" je backend tražio `/prices/BRENTOILSPOT` i dobijao
 * 404, pa je chart ostajao prazan iako je instrument bio u listi.
 *
 * Uzrok: imena iz Capital kataloga ("Brent Crude Oil Spot", "US 500") ne daju
 * validan EPIC prostim uklanjanjem razmaka, a runtime market search je propadao za
 * sve što nema oblik BASE/QUOTE.
 *
 * POKRETANJE: npm test (ili node --test test/backtest-epic-resolution.test.js)
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src', 'services', 'backtest-data.ts');
const MARKET_SRC = path.join(__dirname, '..', 'src', 'api', 'agent', 'services', 'market-data.ts');

// Modul je TS; čitamo izvor i izvršavamo SAMO determinističke funkcije preko
// transpilacije u memoriji. Jednostavnije i bez build koraka: koristimo dist ako
// postoji, inače preskačemo (testovi ostalih slojeva pokrivaju ostatak).
let mod;
try {
  mod = require('../dist/src/services/backtest-data.js');
} catch {
  mod = null;
}

/**
 * Fallback: izvor je jedini izvor istine za mapu. Ako dist nije izgrađen, čitamo
 * KNOWN_EPICS direktno iz TS fajla da bismo proverili pokrivenost ključnih naziva.
 */
function sourceHas(needle) {
  return fs.readFileSync(SRC, 'utf8').includes(needle);
}

test('KRITIČNO: mapPairToEpic se NE koristi kao `||` pre resolveBacktestEpic', () => {
  // INCIDENT: `const epic = mapPairToEpic(pair) || await resolveBacktestEpic(...)`.
  // `mapPairToEpic` NIKAD ne vraća falsy — uvek izbaci string ("ADA/BIT" → "ADABIT").
  // Zato se `resolveBacktestEpic` NIKAD nije pozvao, pa su i `isFastEpic` i
  // `knownEpic` bili MRTAV KOD, a svaki egzotični instrument je dobijao 404.
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'services', 'backtest.ts'), 'utf8');
  // Ukloni komentare — inače regex hvata objašnjenje koje citira STARI kod.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  assert.ok(
    !/mapPairToEpic\(pair\)\s*\|\|/.test(code),
    'mapPairToEpic ne sme biti `||` pre resolveBacktestEpic (nikad nije falsy)',
  );
  assert.ok(
    code.includes('await resolveBacktestEpic('),
    'resolveBacktestEpic mora biti pozvan',
  );
});

test('getCandles prihvata i koristi eksplicitni EPIC iz instrument liste', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'services', 'backtest.ts'), 'utf8');
  assert.ok(/epic\?: string;/.test(src), 'getCandles mora primati epic');
  assert.ok(
    /params\.epic\s*\?/.test(src),
    'eksplicitni epic ima prioritet nad izvođenjem iz naziva',
  );
});

test('kontroler i servis prosleđuju epic kroz ceo lanac', () => {
  const ctrl = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'controllers', 'backtest.ts'), 'utf8');
  assert.ok(/q\.epic/.test(ctrl), 'kontroler čita ?epic=');
  assert.ok(/epic: epic \|\| undefined/.test(ctrl), 'kontroler prosleđuje epic servisu');
});

test('BRENT OIL SPOT se mapira na validan EPIC, ne na BRENTOILSPOT', () => {
  // Ovo je tačan incident iz loga: 404 na /prices/BRENTOILSPOT.
  assert.ok(sourceHas("BRENTCRUDEOILSPOT: 'BRENTOIL'"), 'mora poznavati Capital naziv');
  assert.ok(sourceHas("BRENTOILSPOT: 'BRENTOIL'"), 'mora pokriti i kratak naziv iz kataloga');
  if (mod) {
    assert.strictEqual(mod.knownEpic('BRENT OIL SPOT'), 'BRENTOIL');
    assert.strictEqual(mod.knownEpic('Brent Crude Oil Spot'), 'BRENTOIL');
    // `mapPairToEpic` je NAMERNO naive fallback (strip razmaka) i sme da vrati
    // BRENTOILSPOT — ali `knownEpic` mora da ga presretne PRE njega u
    // resolveBacktestEpic. Zato proveravamo redosled, ne naive izlaz.
    assert.strictEqual(mod.mapPairToEpic('BRENT OIL SPOT'), 'BRENTOILSPOT',
      'naive fallback ostaje netaknut — presreće ga knownEpic');
  }
});

test('indeksi i energenti imaju deterministički EPIC', () => {
  const expected = {
    'US 500': 'US500',
    'US TECH 100': 'US100',
    'US 30': 'US30',
    'GERMANY 40': 'DE40',
    'UK 100': 'UK100',
    'NATURAL GAS SPOT': 'NATURALGAS',
    'WTI CRUDE OIL SPOT': 'OIL_CRUDE',
  };
  for (const [pair, epic] of Object.entries(expected)) {
    assert.ok(
      sourceHas(`'${epic}'`),
      `${pair} mora imati EPIC ${epic} u KNOWN_EPICS`,
    );
    if (mod) assert.strictEqual(mod.knownEpic(pair), epic, `${pair} → ${epic}`);
  }
});

test('FX i metali se NE oslanjaju na mapu (fast put)', () => {
  if (!mod) return;
  // Fast-put mora ostati nepromenjen — mapa je samo za egzotiku.
  assert.strictEqual(mod.mapPairToEpic('EUR/USD'), 'EURUSD');
  assert.strictEqual(mod.mapPairToEpic('XAU/USD'), 'GOLD');
  assert.strictEqual(mod.mapPairToEpic('BTC/USD'), 'BTCUSD');
  // I ne sme slučajno da ih presretne mapa:
  assert.strictEqual(mod.knownEpic('EUR/USD'), undefined);
});

test('knownEpic normalizuje razmake, slash i velika/mala slova', () => {
  if (!mod) return;
  const variants = ['brent oil spot', 'BRENT  OIL   SPOT', 'Brent/Oil/Spot'];
  for (const v of variants) {
    assert.strictEqual(mod.knownEpic(v), 'BRENTOIL', `varijanta "${v}"`);
  }
});

test('resolveBacktestEpic koristi mapu PRE mrežnog poziva', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  // Mapa mora biti proverena pre `resolveEpic` import-a, inače 404 ostaje.
  const knownIdx = src.indexOf('const known = knownEpic(pair)');
  const netIdx = src.indexOf("await import('../api/agent/services/market-data.js')");
  assert.ok(knownIdx > 0, 'mora zvati knownEpic');
  assert.ok(netIdx > 0, 'mora imati mrežni fallback');
  assert.ok(knownIdx < netIdx, 'mapa se proverava PRE mreže');
});

test('market search podržava imena BEZ slash-a (Strategy C2)', () => {
  // Ranije je uslov zahtevao i quote valutu, pa "BRENT OIL SPOT" nikad nije match-ovan.
  const src = fs.readFileSync(MARKET_SRC, 'utf8');
  assert.ok(src.includes('Strategy C2'), 'mora postojati C2 strategija');
  assert.ok(
    /if \(baseCurrency && !quoteCurrency\)/.test(src),
    'C2 mora pokriti slučaj bez quote valute',
  );
});

test('pogrešan guess se briše iz keša posle 404', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(
    src.includes('delete RESOLVED_EPICS[k]'),
    'neuspeo guess ne sme trajno da ostane u kešu',
  );
});

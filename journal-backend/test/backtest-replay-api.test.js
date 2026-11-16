'use strict';
/**
 * BACKTEST REPLAY — backend API (Korak 1).
 *
 * DVE STVARI KOJE OVAJ TEST ČUVA
 * ------------------------------
 * 1. PER-USER GATE. Bilo je `setBacktestGate()` — JEDAN globalni bool koji je gasio
 *    Auto-Trader i Price Engine SVIM korisnicima kad jedan pokrene backtest.
 *    Korisnik je izričito tražio: "ne želim da globalno gasi autotrader i PE svim
 *    userima, već samo meni". Testovi ispod dokazuju da backtest korisnika A ne
 *    dira korisnika B.
 *
 * 2. REQUEST BUDGET. `days` se clamp-uje na Capital limit za timeframe, vreme je u
 *    UNIX sekundama (lightweight-charts), a nepoznat par daje jasnu grešku.
 *
 * Pokretanje: node --test test/backtest-replay-api.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json`)
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const dist = (f) => require(path.join(__dirname, '..', 'dist', 'src', 'services', f));
const distApi = (f) => require(path.join(__dirname, '..', 'dist', 'src', 'api', 'backtest', 'services', f));

const bd = dist('backtest-data.js');
const api = distApi('backtest.js');

// ============================================================
// A) PER-USER GATE — korisnik A ne dira korisnika B
// ============================================================
test('backtest korisnika A NE pauzira engine-e korisnika B', () => {
  const A = 101;
  const B = 202;

  bd.setUserBacktestActive(A, true, 'A is fetching candles');

  assert.strictEqual(bd.isUserBacktesting(A), true, 'A mora biti u backtestu');
  assert.strictEqual(bd.isUserBacktesting(B), false, 'B NE SME biti pogodjen');

  // Isto i kroz gate koji engine-i pitaju (per-user argument).
  assert.strictEqual(bd.checkBacktestGate(A).busy, true, 'A-ov trejd treba da čeka');
  assert.strictEqual(bd.checkBacktestGate(B).busy, false, 'B-ov trejd mora da prođe');

  bd.setUserBacktestActive(A, false);
  assert.strictEqual(bd.isUserBacktesting(A), false);
});

test('globalni setBacktestGate je no-op (ne može više da pauzira sve)', () => {
  const C = 303;
  bd.setBacktestGate(true, 'legacy global call');
  assert.strictEqual(
    bd.checkBacktestGate(C).busy, false,
    'globalni gate je uklonjen — ne sme da blokira nikoga',
  );
  bd.setBacktestGate(false);
});

test('checkBacktestGate bez userId je fail-open (nikad ne blokira)', () => {
  bd.setUserBacktestActive(404, true);
  assert.strictEqual(bd.checkBacktestGate().busy, false, 'bez userId → ne blokiraj');
  bd.setUserBacktestActive(404, false);
});

test('setBacktestActive je per-user', () => {
  bd.setBacktestActive(true, 501);
  assert.strictEqual(bd.getBacktestActive(501), true);
  assert.strictEqual(bd.getBacktestActive(502), false, 'drugi korisnik nije aktivan');
  assert.strictEqual(bd.getBacktestActive(), false, 'bez userId → false');
  bd.setBacktestActive(false, 501);
});

test('nevalidan userId se ignoriše (ne pravi duhove u mapi)', () => {
  for (const bad of [0, -5]) {
    bd.setUserBacktestActive(bad, true);
    assert.strictEqual(bd.isUserBacktesting(bad), false, `userId=${bad} ne sme ući u mapu`);
    assert.strictEqual(bd.checkBacktestGate(bad).busy, false, `userId=${bad} ne sme blokirati`);
  }
  // NaN: `Number.isFinite(NaN)` je false → odbija se pre nego što dođe do Map.
  bd.setUserBacktestActive(Number.NaN, true);
  assert.strictEqual(bd.isUserBacktesting(Number.NaN), false, 'NaN ne sme ući u mapu');
});

// ============================================================
// B) CAPABILITIES — limit dubine po timeframe-u
// ============================================================
test('capabilities vraća Capital limite dubine po timeframe-u', () => {
  const caps = api.getCapabilities();
  const byTf = Object.fromEntries(caps.timeframes.map((t) => [t.timeframe, t]));

  assert.deepStrictEqual(Object.keys(byTf).sort(), ['15m', '1D', '1H', '4H', '5m'].sort());

  // Capital-ova stvarna ograničenja (vidi backtest-data.resolutionPolicy).
  assert.strictEqual(byTf['5m'].maxDays, 2, '5m: 2 dana');
  assert.strictEqual(byTf['15m'].maxDays, 7, '15m: 7 dana — day-trader limit');
  assert.strictEqual(byTf['1H'].maxDays, 90, '1H: 90 dana');
  assert.strictEqual(byTf['4H'].maxDays, 90);
  assert.strictEqual(byTf['1D'].maxDays, 90);

  // approxCandles pomaže UI-ju da pokaže koliko sveća korisnik dobija.
  assert.ok(byTf['15m'].approxCandles > 600 && byTf['15m'].approxCandles < 700,
    `15m/7d treba ~672 sveće, dobijeno ${byTf['15m'].approxCandles}`);
});

// ============================================================
// C) TIMEFRAME NORMALIZACIJA
// ============================================================
test('normalizeTimeframe prihvata varijante i defaultuje na 15m', () => {
  const cases = [
    ['15m', '15m'], ['15', '15m'], ['15M', '15m'],
    ['5m', '5m'], ['5', '5m'],
    ['1h', '1H'], ['60', '1H'], ['H1', '1H'],
    ['4h', '4H'], ['240', '4H'],
    ['1d', '1D'], ['daily', '1D'],
    [undefined, '15m'], ['', '15m'], ['garbage', '15m'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(api.normalizeTimeframe(input), expected, `"${input}" → ${expected}`);
  }
});

// ============================================================
// D) RUTE
// ============================================================
test('rute postoje i nemaju dodatne permisije (dostupno svakom useru)', () => {
  const routes = require(
    path.join(__dirname, '..', 'dist', 'src', 'api', 'backtest', 'routes', 'backtest.js')
  ).default;
  const paths = routes.routes.map((r) => r.path).sort();
  assert.deepStrictEqual(paths, ['/backtest/candles', '/backtest/capabilities', '/backtest/instruments']);
  for (const r of routes.routes) {
    assert.strictEqual(r.method, 'GET');
    // Feature je dostupan svakom registrovanom korisniku — nema policies/ACL.
    assert.deepStrictEqual(r.config.policies, []);
  }
});

// ============================================================
// E) GREŠKE
// ============================================================
test('BacktestError nosi status i kod (za jasan odgovor klijentu)', () => {
  const err = new api.BacktestError('Unknown instrument "XXX"', 400, 'UNKNOWN_INSTRUMENT');
  assert.strictEqual(err.status, 400);
  assert.strictEqual(err.code, 'UNKNOWN_INSTRUMENT');
  assert.ok(err instanceof Error);
});
// ============================================================
// G) PERMISIJE — Strapi ne auto-grantuje nove endpointe
// ============================================================
test('backtest akcije su grantovane u index.ts bootstrap-u', () => {
  // Strapi NIKAD ne auto-grantuje nove endpointe: bez reda u `permissionsToGrant`
  // ruta vraća 403 i UI ostane prazan ("no instruments", timeframe "forbidden").
  // Ovaj test je nastao iz tog tačno incidenta.
  const fs = require('fs');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8');

  const actionFor = (method) => `'api::backtest.backtest.${method}'`;
  for (const method of ['capabilities', 'instruments', 'candles']) {
    assert.ok(
      src.includes(actionFor(method)),
      `nedostaje grant za ${method} — ruta bi vratila 403`,
    );
  }

  // Format akcije mora biti `api::<folder>.<controllerFile>.<method>` — kebab-case
  // varijante plugin briše kao "dead" pri svakom bootu.
  assert.doesNotMatch(src, /api::backtest\.backtest\.[a-z]+-[a-z]+/,
    'kebab-case akcije se brišu pri bootu — koristi camelCase imena metoda');
});

test('kontroler vraća `{ data }` omotač (frontend čita r.data)', () => {
  // `ctx.send(payload)` bi vratio payload BEZ `data` omotača → klijent bi pročitao
  // `undefined` i UI bi ostao prazan iako je HTTP 200.
  const fs = require('fs');
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'controllers', 'backtest.ts'), 'utf8');
  // Ukloni komentare pre provere — `ctx.send` se pominje u objašnjenju zašto ga
  // NE koristimo, pa bi naivna provera lažno pala.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /ctx\.send\(/, 'kontroler ne sme koristiti ctx.send (nema data omotača)');
  // Jedan `return {` po handleru koji uvodi `data:` (i jednolinijski i višelinijski).
  const dataWraps = (code.match(/return \{\s*\n?\s*data:/g) || []).length;
  assert.ok(dataWraps >= 3, `sva tri handlera moraju vraćati { data: ... }, nađeno ${dataWraps}`);
});

test('kontroler koristi GLOBALNI `strapi`, ne `ctx.strapi`', () => {
  // INCIDENT: `ctx.strapi` je `undefined` u ovoj Strapi verziji, pa je prosleđivanje
  // u getCandles dovodilo do "Cannot read properties of undefined (reading 'db')"
  // pri SVAKOM pozivu sa parametrima (load candles / promena timeframe-a).
  const fs = require('fs');
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'controllers', 'backtest.ts'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /ctx\.strapi/, '`ctx.strapi` je undefined — koristi globalni `strapi`');
  assert.match(code, /getCandles\(strapi,/, 'servis mora dobiti globalni strapi');
});

test('instruments koriste ISTI izvor kao Trading Settings (availablePairs)', () => {
  // Ranije je lista bila hardkodovana (9 parova) i razišla se sa Settings-om.
  // Sada `listInstruments` delegira na `ai-trader.availablePairs`.
  const fs = require('fs');
  const svc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'services', 'backtest.ts'), 'utf8');
  assert.match(svc, /availablePairs/, 'mora koristiti availablePairs (izvor Trading Settings)');
  assert.match(svc, /ai-trader\/controllers\/ai-trader/, 'mora pozivati taj kontroler');

  // Fallback mora postojati da dropdown nikad ne bude prazan.
  const api = distApi('backtest.js');
  assert.ok(typeof api.listInstruments === 'function');
});

test('fallback lista instrumenata nije prazna (nikad mrtav dropdown)', async () => {
  const api = distApi('backtest.js');
  const res = await api.listInstruments({ log: { warn() {} } }, {}, 'demo', { fallbackOnly: true });
  assert.ok(res.pairs.length >= 4, `fallback mora imati parove, ima ${res.pairs.length}`);
  assert.ok(res.instruments.every((i) => i.pair && i.epic), 'svaki fallback instrument mora imati pair+epic');
});
test('listInstruments rešava factory kroz SVE interop oblike', () => {
  // INCIDENT: u produkciji je log govorio
  //   "ai-trader controller has no availablePairs method — using defaults"
  // iako je `dist` imao ispravan kod. Uzrok: oblik modula zavisi od interop-a
  // (mod.default / mod.default.default), pa se ne sme pretpostaviti jedan oblik.
  const fs = require('fs');
  const svc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'services', 'backtest.ts'), 'utf8');
  assert.match(svc, /const candidates: any\[\]/, 'mora probati više kandidata');
  assert.match(svc, /mod\?\.default\?\.default/, 'mora pokriti dupli default (ESM interop)');
  assert.match(svc, /typeof cand === 'function'/, 'mora zvati factory');
});

test('ai-trader kontroler je FACTORY — mora se pozvati sa { strapi }', () => {
  // INCIDENT: `controller.availablePairs is not a function` → pad na 4 default para.
  // `ai-trader` koristi `export default ({ strapi }) => ({...})`, pa je `mod.default`
  // FUNKCIJA. Bez poziva nema `.availablePairs` metoda.
  const aiTrader = require(
    path.join(__dirname, '..', 'dist', 'src', 'api', 'ai-trader', 'controllers', 'ai-trader.js'));
  assert.strictEqual(typeof aiTrader.default, 'function',
    'ai-trader mora biti factory oblik — ako se promeni, listInstruments mora da se ažurira');

  // Posle poziva sa { strapi } metode postoje.
  const controller = aiTrader.default({ strapi: {} });
  assert.strictEqual(typeof controller.availablePairs, 'function',
    'factory({ strapi }) mora vratiti objekat sa availablePairs');
});

test('listInstruments poziva factory pre korišćenja kontrolera', () => {
  const fs = require('fs');
  const svc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'services', 'backtest.ts'), 'utf8');
  // Mora probati sve oblike modula i jasno pasti ako nijedan ne radi.
  assert.match(svc, /const candidates: any\[\]/, 'mora probati više kandidata za modul');
  assert.match(svc, /could not be resolved to an object with availablePairs/,
    'mora jasno pasti umesto tihog pada na default-e');
});

test('listInstruments prosleđuje PUNOG korisnika (numerički id), ne documentId', () => {
  // INCIDENT: `availablePairs` je tiho vraćao 4 default para iako je
  // GET /api/ai-trader/available-pairs vraćao punu listu. Uzrok: Strapi v5 daje
  // `ctx.state.user.id` kao documentId (UUID); `resolveUserId()` tada radi DB
  // lookup i, ako padne, kontroler tiho vrati DEFAULT_PAIRS.
  //
  // Rešenje: pre poziva dohvatimo korisnika iz baze (po id ILI documentId) i
  // prosledimo ga sa numeričkim `id`.
  const fs = require('fs');
  const svc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'services', 'backtest.ts'), 'utf8');

  assert.match(svc, /documentId/, 'mora obrađivati documentId (Strapi v5)');
  assert.match(svc, /fullUser/, 'mora proslediti punog korisnika u ctx');
  assert.match(svc, /internalServerError/,
    'ctx mora imati internalServerError — ai-trader ga koristi u catch-u');
});

test('listInstruments loguje koliko je parova stiglo (da se vidi default fallback)', () => {
  // Bez ovog loga "4 para" izgleda isto kao "radi ali malo parova" i ne može se
  // razlikovati od tihe default zamene.
  const fs = require('fs');
  const svc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'api', 'backtest', 'services', 'backtest.ts'), 'utf8');
  assert.match(svc, /availablePairs returned/, 'mora logovati broj vraćenih parova');
});
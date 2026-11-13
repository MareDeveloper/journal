'use strict';
/**
 * SESIJSKI PROZOR STILA = PREPORUKA, NE VETO
 *
 * INCIDENT (prijava korisnika):
 *   "Kada se selektuju pojedini stilovi trejdovanja, oni samostalno isključuju sesije
 *    — npr. scalping prestane da radi kada se zatvori New York sesija. Želim da korisnik
 *    ručno čekira koje sesije želi da isključi, nezavisno od stilova."
 *
 * NALAZ:
 *   `STYLE_PROFILES.scalping.sessions = ['london','newyork']` se primenjivao kao HARD
 *   VETO u oba engine-a, i to PRE nego što se pročita korisnikov `inactiveSessions`:
 *
 *       // auto-trader.ts
 *       if (styleSessions.length > 0 && !isWithinStyleSessions(config.style)) { ... continue; }
 *
 *   Pa checkbox-ovi u UI-ju nisu radili ništa za scalping, a strategija se zaustavljala
 *   u 21:00 UTC bez ikakvog izlaza. UI je to i priznavao ("this window cannot be toggled
 *   off — it follows the style").
 *
 * ISPRAVKA:
 *   Stil nosi `sessionsAdvisory: true`. Njegov prozor važi SAMO dok korisnik nije
 *   izrazio sopstveni izbor; eksplicitna lista uvek pobeđuje.
 *
 * Pokretanje: node --test test/session-advisory-override.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json`)
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const {
  isWithinStyleSessions,
  isStyleSessionWindowMandatory,
  getStylePreset,
} = require(path.join(__dirname, '..', 'dist', 'src', 'services', 'style-profile.js'));

/** 21:30 UTC — New York (12:00-21:00 UTC) je upravo zatvorio. */
const AFTER_NY = new Date(Date.UTC(2026, 10, 13, 21, 30, 0));
/** 03:00 UTC — Asia sesija. */
const ASIA = new Date(Date.UTC(2026, 10, 13, 3, 0, 0));
/** 10:00 UTC — London, unutar scalping prozora. */
const LONDON = new Date(Date.UTC(2026, 10, 13, 10, 0, 0));

test('scalping prozor je ADVISORY (korisnik ga može nadjačati)', () => {
  assert.strictEqual(isStyleSessionWindowMandatory('scalping'), false, 'scalping mora biti advisory');
  const preset = getStylePreset('scalping');
  assert.strictEqual(preset.styleSessionWindowMandatory, false);
  // Informativna lista i dalje postoji (UI je prikazuje kao preporuku).
  assert.deepStrictEqual(preset.styleBlockedSessions.sort(), ['asia', 'australia']);
});

test('bez korisnikovog izbora stil i dalje štiti: preskače nelikvidne sate', () => {
  // Ovo čuva originalnu nameru — novi scalping ne trguje u 3 ujutru.
  assert.strictEqual(isWithinStyleSessions('scalping', [], ASIA), false);
  assert.strictEqual(isWithinStyleSessions('scalping', undefined, ASIA), false);
  assert.strictEqual(isWithinStyleSessions('scalping', null, AFTER_NY), false, 'posle NY = van prozora');
  // Unutar Londona prolazi.
  assert.strictEqual(isWithinStyleSessions('scalping', [], LONDON), true);
});

test('REGRESIJA: korisnikov izbor pobeđuje stilski prozor', () => {
  // Korisnik je čekirao nešto -> stilski prozor se NE primenjuje.
  assert.strictEqual(
    isWithinStyleSessions('scalping', ['asia'], AFTER_NY), true,
    'korisnik koji je izabrao sesije mora trgovati i posle NY zatvaranja',
  );
  assert.strictEqual(
    isWithinStyleSessions('scalping', ['london'], ASIA), true,
    'korisnik koji je izabrao sesije mora trgovati i u Aziji',
  );
});

test('stilovi bez sesijskog prozora nikad ne blokiraju', () => {
  for (const style of ['day_trading', 's_and_r', 's_and_d', 'combined', 'swing']) {
    assert.strictEqual(isWithinStyleSessions(style, [], ASIA), true, `${style} ne sme blokirati`);
    assert.strictEqual(isStyleSessionWindowMandatory(style), false, `${style} nema prozor`);
  }
});

test('preset summary kaže da je prozor samo default (ne "skips ranging"-style veto)', () => {
  assert.match(getStylePreset('scalping').summary, /default — your own choice wins/);
});

test('oba engine-a prosleđuju korisnikovu listu u isWithinStyleSessions', () => {
  const fs = require('fs');
  const at = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'auto-trader.ts'), 'utf8');
  const pe = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'price-engine.ts'), 'utf8');
  // Bez drugog argumenta stilski veto bi opet gasio korisnikov izbor.
  assert.match(at, /isWithinStyleSessions\(config\.style,\s*config\.inactiveSessions\)/);
  assert.match(pe, /isWithinStyleSessions\(z\.style,\s*styleUserList\)/);
  assert.match(pe, /isWithinStyleSessions\(z\.style,\s*inactive\)/);
});
'use strict';
/**
 * MOBILNI LOGIN — 401 "Invalid identifier or password" sa ISPRAVNIM kredencijalima.
 *
 * INCIDENT: isti kredencijali rade na desktopu, a na telefonu Strapi vrati 401.
 * Server log je pokazao `POST /api/auth/local (44 ms) 401` — dakle zahtev JE prošao
 * CAPTCHA i AuthGuard, a bcrypt je odbio lozinku. Uzrok: mobilni autofill upiše
 * nevidljive znakove (NBSP U+00A0, zero-width U+200B, BOM U+FEFF) ili završni "\n"
 * u vrednost polja, pa payload više nije ono što je korisnik otkucao.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const BE = path.join(ROOT, 'journal-backend', 'src');
const FE = path.join(ROOT, 'journal-frontend', 'src');

const read = (base, rel) => fs.readFileSync(path.join(base, rel), 'utf8');

const autofill = read(FE, 'app/core/utils/autofill-sync.ts');
const loginTs = read(FE, 'app/components/login/login.component.ts');
const loginHtml = read(FE, 'app/components/login/login.component.html');
const authGuard = read(BE, 'middlewares/auth-guard.ts');
const stream = read(BE, 'services/capital-stream.ts');
const autoTrader = read(BE, 'services/auto-trader.ts');

/**
 * Replika `sanitizeAuthValue` (jedan izvor istine je u autofill-sync.ts).
 * Držimo je ovde da testiramo PONAŠANJE, ne samo postojanje regex-a.
 */
const sanitizeAuthValue = (raw) => {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u200B-\u200D\uFEFF\u2028\u2029]/g, '')
    .replace(/[\u00A0\u2007\u202F\u2009\u200A]/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
};

// ============================================================
// A + B) SANITIZACIJA
// ============================================================
test('sanitizacija uklanja nevidljive znakove koje mobilni autofill ubacuje', () => {
  const real = 'MyPass123!';
  const dirty = [
    real + '\n',              // "Enter" u polju
    real + '\r\n',            // paste iz clipboard-a
    '\uFEFF' + real,          // BOM
    'My\u200BPass123!',       // zero-width space
    real + '\u2028',          // line separator
    '   ' + real + '   ',     // autofill padding
  ];
  for (const value of dirty) {
    assert.strictEqual(
      sanitizeAuthValue(value),
      real,
      `mora se svesti na "${real}", dobijeno: ${JSON.stringify(sanitizeAuthValue(value))}`,
    );
  }
});

test('NBSP iz iOS autofill-a postaje OBIČAN razmak (ne nestaje)', () => {
  // Autofill ume da zameni razmak neprelomljivim razmakom. Rezultat mora biti ono
  // što je korisnik otkucao — jedan običan razmak — a ne spojena reč.
  assert.strictEqual(sanitizeAuthValue('MyPass\u00A0123!'), 'MyPass 123!');
});

test('sanitizacija NE menja legitimnu lozinku', () => {
  for (const pw of [
    'MyPass123!',
    'with space inside',
    'UPPERlower123',
    'p@$$w0rd#2024',
    'un-còde-ñ',
    'emoji 😀 pass',
  ]) {
    assert.strictEqual(sanitizeAuthValue(pw), pw, `lozinka "${pw}" ne sme da se menja`);
  }
});

test('syncFormFromDom prosleđuje vrednosti kroz sanitizaciju', () => {
  assert.match(autofill, /export function sanitizeAuthValue\(raw: unknown\): string/);
  const fnStart = autofill.indexOf('export function syncFormFromDom');
  const body = autofill.slice(fnStart);
  assert.match(body, /sanitizeAuthValue\(raw\)/);
  // Element mora biti vraćen u čisto stanje, inače sledeći sync vrati prljavu vrednost.
  assert.match(body, /el\.value = next/);
});

test('login onSubmit sanitizuje i vrednosti koje Angular već drži', () => {
  const fnStart = loginTs.indexOf('onSubmit(): void');
  const body = loginTs.slice(fnStart, fnStart + 1400);
  assert.match(body, /sanitizeAuthValue\(this\.loginForm\.get\('identifier'\)\?\.value\)/);
  assert.match(body, /sanitizeAuthValue\(this\.loginForm\.get\('password'\)\?\.value\)/);

  // Sanitizacija mora biti PRE provere validnosti.
  const sanitizePos = body.indexOf('sanitizeAuthValue');
  const invalidPos = body.indexOf('this.loginForm.invalid');
  assert.ok(sanitizePos > -1 && invalidPos > sanitizePos,
    'sanitizacija mora biti pre provere validnosti');
});

test('email identifikator se normalizuje u mala slova', () => {
  assert.match(
    loginTs,
    /sanitizeAuthValue\(this\.loginForm\.get\('identifier'\)\?\.value\)\.toLowerCase\(\)/,
  );
});

// ============================================================
// C) MOBILNA TASTATURA NE SME DA "POMAŽE"
// ============================================================
test('login polja imaju atribute protiv autocorrect/autocapitalize', () => {
  for (const attr of ['autocapitalize="none"', 'autocorrect="off"', 'spellcheck="false"']) {
    assert.ok(loginHtml.includes(attr), `login polja moraju imati ${attr}`);
  }
  assert.match(loginHtml, /id="identifier"[\s\S]{0,200}autocomplete="username"/);
  assert.match(loginHtml, /id="password"[\s\S]{0,200}autocomplete="current-password"/);
  assert.match(loginHtml, /inputmode="email"/, 'email polje treba email tastaturu');
});

// ============================================================
// D) PORUKA MORA DA KAŽE PRAVI RAZLOG
// ============================================================
test('401 → poruka o kredencijalima; 400 NE sme da tvrdi da su kredencijali problem', () => {
  const fnStart = loginTs.indexOf('private mapError(');
  const body = loginTs.slice(fnStart);

  assert.match(body, /if \(err\?\.status === 401\)/);
  assert.match(body, /if \(err\?\.status === 429\)/);
  assert.match(body, /if \(err\?\.status === 400\)/);

  // 400 (CAPTCHA/validacija) ne sme da se prikaže kao pogrešna lozinka.
  const i400 = body.indexOf('err?.status === 400');
  const branch400 = body.slice(i400, i400 + 300);
  assert.ok(
    !/Invalid email or password/.test(branch400),
    '400 (CAPTCHA/validacija) ne sme da se prikaže kao pogrešna lozinka',
  );
});

// ============================================================
// E) RATE LIMIT IZA PROXY-JA
// ============================================================
test('auth-guard ne koristi loopback IP kao klijentski (svi bi delili bucket)', () => {
  assert.match(authGuard, /function resolveClientIp\(ctx: any\): string/);
  assert.match(authGuard, /x-forwarded-for/);
  assert.match(authGuard, /x-real-ip/);
  // Loopback se odbacuje umesto da postane zajednički ključ za sve korisnike.
  assert.ok(
    /127\\?\./.test(authGuard) && /::1/.test(authGuard),
    'loopback adrese moraju biti prepoznate i odbačene',
  );
});

test('bez pouzdanog IP-a rate limit se preskače (ne spaja korisnike)', () => {
  assert.match(authGuard, /const rateLimitable = ip !== '';/);
  const fnStart = authGuard.indexOf('const rateLimitable');
  const body = authGuard.slice(fnStart, fnStart + 900);
  assert.match(body, /if \(rateLimitable\)/, 'limit se primenjuje samo uz pouzdan IP');
  assert.match(body, /No client IP for/, 'preskakanje mora biti logovano');
  assert.match(body, /per-IP rate limit/, 'log mora objasniti da je limit preskočen');
});

test('CAPTCHA neuspeh se loguje sa oznakom da li je token stigao', () => {
  assert.match(authGuard, /CAPTCHA failed for \$\{path\}/);
  assert.match(authGuard, /token \$\{captchaToken \? 'present' : 'MISSING'\}/);
});

// ============================================================
// F) VIKEND NIJE KVAR FEED-A
// ============================================================
test('stream ne alarmira "no ticks" kada su sva tržišta zatvorena', () => {
  assert.match(stream, /hasOpenMarketSubscription\(\): boolean/);
  assert.match(stream, /if \(!this\.hasOpenMarketSubscription\(\)\)/);
  assert.match(stream, /not a fault/);
});

test('AutoTrader watchdog ne restartuje stream kada je tržište zatvoreno', () => {
  assert.match(autoTrader, /hasAnyOpenMarketSubscription\(\): boolean/);
  assert.match(autoTrader, /if \(!this\.hasAnyOpenMarketSubscription\(\)\)/);
  assert.match(autoTrader, /no restart needed/);
});

test('guard za zatvoreno tržište je fail-safe: nepoznato = OPEN', () => {
  // Ako market-hours nije dostupan, bolje je pokušati recovery nego ostati nem.
  const fnStart = stream.indexOf('hasOpenMarketSubscription(): boolean');
  assert.ok(fnStart > -1, 'metoda mora postojati');
  const body = stream.slice(fnStart, fnStart + 1200);
  assert.match(body, /return true;/, 'nepoznato stanje mora da vrati "open"');
  assert.match(body, /assume open/, 'komentar mora objasniti fail-safe odluku');
});


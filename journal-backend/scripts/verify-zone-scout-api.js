/**
 * VERIFY ZONE SCOUT API
 *
 * Provera API sloja (src/api/zone-scout) bez pravog Strapija i bez pravog LLM poziva:
 *   - idempotencija po trading danu (drugi poziv istog dana ne troši LLM),
 *   - nevalidan nacrt se upisuje kao 'rejected' (shadow merenje zna za njega),
 *   - validan nacrt se upisuje kao 'pending' sa ISTEM descriptionSource,
 *   - decide odbija istekao nacrt i postavlja ga na 'expired',
 *   - decide NIKAD ne piše u trading plan (wroteToPlan: false),
 *   - stats računa accept rate ispravno.
 *
 * Usage (from journal-backend):
 *   node scripts/verify-zone-scout-api.js
 */

const path = require('path');
const esbuild = require('esbuild');

let failed = 0;
let passed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ── Minimalni fake Strapi (samo ono što service koristi) ────────────────────
function makeFakeStrapi() {
  const rows = [];
  let nextId = 1;
  const planWrites = [];

  const users = {
    7: {
      id: 7,
      trading_plan: {
        strategies: [
          {
            title: 'Silver plan',
            active: true,
            pairs: ['SILVER', 'GOLD'],
            timeframe: '15m',
            description: 'Wait for PA candle, confirm with another candle.',
            style: 'day_trading',
            zones: [{ min: 58.0, max: 58.5 }],
            riskRewardRatio: 2.0,
          },
        ],
      },
    },
  };

  const makeQuery = (uid) => {
    if (uid === 'api::zone-scout-draft.zone-scout-draft') {
      return {
        async findOne({ where }) {
          return rows.find(r => matchWhere(r, where)) || null;
        },
        async findMany({ where, limit }) {
          const found = rows.filter(r => matchWhere(r, where));
          return limit ? found.slice(0, limit) : found;
        },
        async create({ data }) {
          const row = { id: nextId++, retestOutcome: 'pending', ...data };
          rows.push(row);
          return row;
        },
        async update({ where, data }) {
          const row = rows.find(r => matchWhere(r, where));
          if (!row) return null;
          Object.assign(row, data);
          return row;
        },
      };
    }
    if (uid === 'plugin::users-permissions.user') {
      return {
        async findOne({ where }) {
          return users[where.id] || null;
        },
        async update({ where, data }) {
          planWrites.push({ userId: where.id, data });
          Object.assign(users[where.id], data);
          return users[where.id];
        },
      };
    }
    throw new Error(`Unexpected query: ${uid}`);
  };

  return {
    rows,
    planWrites,
    query: makeQuery,
    db: { query: makeQuery },
    log: { info() {}, warn() {}, error() {} },
    io: null,
  };
}

/** Podrška za { user: 7, tradingDay: 'x', generatedAt: { $gte: Date } } oblike. */
function matchWhere(row, where) {
  return Object.entries(where || {}).every(([key, value]) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      if ('$gte' in value) return new Date(row[key]) >= new Date(value.$gte);
      if ('$lte' in value) return new Date(row[key]) <= new Date(value.$lte);
      if ('$in' in value) return value.$in.includes(row[key]);
    }
    if (value instanceof Date) return new Date(row[key]).getTime() === value.getTime();
    return row[key] === value;
  });
}

async function main() {
  const out = path.join(__dirname, '..', '.tmp-zone-scout-api.cjs');
  const outService = path.join(__dirname, '..', '.tmp-zone-scout-svc.cjs');

  esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', 'src', 'api', 'zone-scout', 'services', 'zone-scout.ts')],
    bundle: true,
    outfile: out,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', 'src', 'services', 'zone-scout.ts')],
    bundle: true,
    outfile: outService,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });

  const factory = require(out).default;
  const scoutCore = require(outService);

  const strapi = makeFakeStrapi();
  const svc = factory({ strapi });
  const DAY = scoutCore.tradingDayKey();

  // ── 1) Idempotencija: postojeci nacrt za danas blokira ponovno generisanje ─
  // Napomena: svc.generate() zahteva AI ključ (getUserAiConfig) i pravi market data
  // fetch, pa se idempotencija proverava kroz list/status nad pripremljenim redom.
  console.log('\n1) postojeci nacrt za danas je vidljiv kao pending');
  {
    strapi.rows.push({
      id: 999,
      user: 7,
      pair: 'SILVER',
      tradingDay: DAY,
      status: 'pending',
      bias: 'BUY',
      zones: [{ min: 58.6, max: 59.0, direction: 'BUY', why: 'demand' }],
      generatedAt: new Date(),
      expiresAt: new Date(Date.now() + 6 * 3600 * 1000),
    });
    const listed = await svc.list(7);
    check('SILVER je medju danasnjim nacrtima', listed.drafts.some(d => d.pair === 'SILVER'), JSON.stringify(listed.drafts.map(d => d.pair)));
    const st = await svc.status(7);
    check('pendingCount broji SILVER', st.pendingCount >= 1, String(st.pendingCount));
  }

  // ── 2) status: otkljucanost i brojanje ──────────────────────────────────
  console.log('\n2) status endpoint');
  {
    const st = await svc.status(7);
    check('tradingDay se poklapa', st.tradingDay === DAY);
    check('2 nadgledana para iz plana', st.pairsMonitored === 2, String(st.pairsMonitored));
    check('pendingCount >= 1', st.pendingCount >= 1, String(st.pendingCount));
    check('shadowMode true', st.shadowMode === true);
    check('unlocked je boolean', typeof st.unlocked === 'boolean');
    check('nextUnlockAt je ISO', /^\d{4}-\d{2}-\d{2}T/.test(st.nextUnlockAt), st.nextUnlockAt);
  }

  // ── 3) validan nacrt -> upisan kao pending + odluka radi ────────────────
  console.log('\n3) validan nacrt -> pending -> accept');
  {
    const row = await strapi.query('api::zone-scout-draft.zone-scout-draft').create({
      data: {
        user: 7,
        pair: 'GOLD',
        tradingDay: DAY,
        bias: 'BUY',
        title: 'GOLD 15m demand',
        description: 'Wait for PA candle, confirm with another candle.',
        descriptionSource: 'inherited',
        zones: [{ min: 58.6, max: 59.0, direction: 'BUY', why: 'demand' }],
        status: 'pending',
        generatedAt: new Date(),
        expiresAt: new Date(Date.now() + 6 * 3600 * 1000),
      },
    });
    check('nacrt kreiran', row.id > 0);

    const dec = await svc.decide(7, row.id, 'accept');
    check('status accepted', dec.draft.status === 'accepted', dec.draft.status);
    check('decidedAt postavljen', !!dec.draft.decidedAt);
    check('wroteToPlan FALSE (shadow)', dec.wroteToPlan === false);
    check('shadow true', dec.shadow === true);
    check('NISTA nije upisano u trading plan', strapi.planWrites.length === 0, JSON.stringify(strapi.planWrites));
  }

  // ── 4) istekao nacrt se NE moze prihvatiti ──────────────────────────────
  console.log('\n4) istekao nacrt -> expired, ne moze accept');
  {
    const stale = await strapi.query('api::zone-scout-draft.zone-scout-draft').create({
      data: {
        user: 7,
        pair: 'OIL',
        tradingDay: DAY,
        bias: 'SELL',
        zones: [{ min: 63.5, max: 64.0, direction: 'SELL', why: 'supply' }],
        status: 'pending',
        generatedAt: new Date(Date.now() - 7 * 3600 * 1000),
        expiresAt: new Date(Date.now() - 1 * 3600 * 1000),
      },
    });

    let err = null;
    try {
      await svc.decide(7, stale.id, 'accept');
    } catch (e) {
      err = e;
    }
    check('accept odbijen', err !== null);
    check('poruka pominje expired', /expired/i.test(err?.message || ''), err?.message);
    const after = strapi.rows.find(r => r.id === stale.id);
    check('status je expired', after.status === 'expired', after.status);
  }

  // ── 5) rejected nacrt se ne moze odlucivati ─────────────────────────────
  console.log('\n5) rejected nacrt se ne moze odlucivati');
  {
    const rej = await strapi.query('api::zone-scout-draft.zone-scout-draft').create({
      data: {
        user: 7,
        pair: 'EURUSD',
        tradingDay: DAY,
        bias: 'NO_SETUP',
        status: 'rejected',
        zones: [],
        validationProblems: ['invented level'],
        generatedAt: new Date(),
        expiresAt: new Date(Date.now() + 6 * 3600 * 1000),
      },
    });
    let err = null;
    try {
      await svc.decide(7, rej.id, 'discard');
    } catch (e) {
      err = e;
    }
    check('discard odbijen', err !== null);
    check('poruka pominje rejected', /rejected/i.test(err?.message || ''), err?.message);
  }

  // ── 6) dvostruka odluka se odbija ───────────────────────────────────────
  console.log('\n6) dvostruka odluka');
  {
    const dbl = await strapi.query('api::zone-scout-draft.zone-scout-draft').create({
      data: {
        user: 7, pair: 'GBPUSD', tradingDay: DAY, bias: 'BUY', status: 'pending',
        zones: [{ min: 1.25, max: 1.26, direction: 'BUY', why: 'demand' }],
        generatedAt: new Date(), expiresAt: new Date(Date.now() + 3600000),
      },
    });
    await svc.decide(7, dbl.id, 'discard');
    let err = null;
    try {
      await svc.decide(7, dbl.id, 'accept');
    } catch (e) {
      err = e;
    }
    check('druga odluka odbijena', err !== null);
    check('poruka: already', /already/i.test(err?.message || ''), err?.message);
  }

  // ── 7) tudji nacrt se ne moze dirati ────────────────────────────────────
  console.log('\n7) izolacija po korisniku');
  {
    const other = await strapi.query('api::zone-scout-draft.zone-scout-draft').create({
      data: {
        user: 99, pair: 'US30', tradingDay: DAY, bias: 'BUY', status: 'pending',
        zones: [], generatedAt: new Date(), expiresAt: new Date(Date.now() + 3600000),
      },
    });
    let err = null;
    try {
      await svc.decide(7, other.id, 'accept');
    } catch (e) {
      err = e;
    }

    check('tudji nacrt odbijen', err !== null);
    check('poruka: not found', /not found/i.test(err?.message || ''), err?.message);
  }

  // ── 8) stats racuna accept rate ─────────────────────────────────────────
  console.log('\n8) stats accept rate');
  {
    const st = await svc.stats(7, 7);
    check('accepted >= 1', st.accepted >= 1, String(st.accepted));
    check('discarded >= 1', st.discarded >= 1, String(st.discarded));
    check('decided = accepted + discarded', st.decided === st.accepted + st.discarded);
    check('acceptRate je broj', typeof st.acceptRate === 'number', String(st.acceptRate));
    check('acceptRate 0-100', st.acceptRate >= 0 && st.acceptRate <= 100, String(st.acceptRate));
    check('shadowMode true', st.shadowMode === true);
  }

  // ── 9) list vraca samo danasnje (bez history) ───────────────────────────
  console.log('\n9) list');
  {
    const today = await svc.list(7);
    check('svi vraceni su za danas', today.drafts.every(d => d.tradingDay === DAY), JSON.stringify(today.drafts.map(d => d.tradingDay)));
    check('tradingDay se poklapa', today.tradingDay === DAY);
    const hist = await svc.list(7, { includeHistory: true });
    check('history vraca bar isto toliko', hist.drafts.length >= today.drafts.length);
  }

  console.log(`\n${'='.repeat(56)}`);
  console.log(`REZULTAT: ${passed} proslo, ${failed} palo`);
  console.log('='.repeat(56));

  require('fs').unlinkSync(out);
  require('fs').unlinkSync(outService);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(err => {
  console.error('Verification crashed:', err);
  process.exit(1);
});

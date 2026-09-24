/**
 * VERIFY ZONE SCOUT
 *
 * Provera da node validacija nacrta (src/services/zone-scout.ts) zaista odbija ono što
 * mora da odbije — ovo je jedina barijera između LLM-a i traderovog trading plan-a.
 *
 * Usage (from journal-backend):
 *   node scripts/verify-zone-scout.js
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

async function main() {
  const out = path.join(__dirname, '..', '.tmp-zone-scout.cjs');
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', 'src', 'services', 'zone-scout.ts')],
    bundle: true,
    outfile: out,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });

  const svc = require(out);

  // ── Market facts: cena 60.00, ATR 1.00 → zona 0.15..2.00 širine ────────
  const facts = {
    pair: 'SILVER',
    timeframe: '15m',
    price: 60.0,
    trend: 'bullish',
    higherTrend: 'bullish',
    higherTimeframe: '1H',
    ema20: 59.5,
    ema50: 59.0,
    vwap: 59.8,
    rsi14: 55,
    atr: 1.0,
    atrPercent: 1.67,
    supplyZones: [{ min: 63.5, max: 64.2, strength: 'strong' }],
    demandZones: [{ min: 58.6, max: 59.0, strength: 'strong' }],
    supportLevels: [58.8],
    resistanceLevels: [63.8],
    volatility: 'high',
    detectedStyle: 'day_trading',
  };

  const baseDraft = {
    bias: 'BUY',
    title: 'SILVER 15m — demand retest',
    description: 'Wait for PA candle, confirm with another candle.',
    style: 'day_trading',
    timeframe: '15m',
    zones: [{ min: 58.6, max: 59.0, direction: 'BUY', why: 'demand zone on the 15m' }],
    riskRewardRatio: 2.0,
    trendMode: 'soft',
    avoidRangingMarket: true,
    requireConfirmationCandle: true,
    inactiveSessions: ['asia'],
    summary: 'Waiting for a demand retest.',
    invalidations: ['15m close below 58.6'],
    confidence: 65,
    descriptionSource: 'inherited',
  };

  console.log('\n1) validan BUY nacrt na demand zoni');
  {
    const r = svc.validateDraft(baseDraft, facts);
    check('valid', r.valid === true, JSON.stringify(r.problems));
    check('zona zadrzana', r.normalized?.zones?.length === 1);
    check('RRR 2.0', r.normalized?.riskRewardRatio === 2);
    check('opis nasledjen', r.normalized?.descriptionSource === 'inherited');
  }

  console.log('\n2) izmisljen nivo (nema ga u facts)');
  {
    const r = svc.validateDraft({ ...baseDraft, zones: [{ min: 61.2, max: 61.6, direction: 'BUY', why: 'invented' }] }, facts);
    check('odbijen', r.valid === false, JSON.stringify(r.normalized));
    check('razlog: invented level', r.problems.some(p => /invented level/i.test(p)), r.problems.join(' | '));
  }

  console.log('\n3) demand zona sa SELL smerom (smer vs tip zone)');
  {
    const r = svc.validateDraft({ ...baseDraft, bias: 'SELL', zones: [{ min: 58.6, max: 59.0, direction: 'SELL', why: 'demand but selling' }] }, facts);
    check('odbijen', r.valid === false, JSON.stringify(r.normalized));
    check('razlog: implies BUY', r.problems.some(p => /implies BUY/i.test(p)), r.problems.join(' | '));
  }

  console.log('\n4) preuska zona (< 0.15 x ATR = 0.15)');
  {
    const r = svc.validateDraft({ ...baseDraft, zones: [{ min: 58.9, max: 58.95, direction: 'BUY', why: 'too thin' }] }, facts);
    check('odbijen', r.valid === false, JSON.stringify(r.normalized));
    check('razlog: too narrow', r.problems.some(p => /too narrow/i.test(p)), r.problems.join(' | '));
  }

  console.log('\n5) presiroka zona (> 2.0 x ATR = 2.0)');
  {
    const r = svc.validateDraft({ ...baseDraft, zones: [{ min: 57.0, max: 60.0, direction: 'BUY', why: 'way too wide' }] }, facts);
    check('odbijen', r.valid === false, JSON.stringify(r.normalized));
    check('razlog: too wide', r.problems.some(p => /too wide/i.test(p)), r.problems.join(' | '));
  }

  console.log('\n6) RRR van opsega se klampuje');
  {
    const low = svc.validateDraft({ ...baseDraft, riskRewardRatio: 0.8 }, facts);
    check('RRR 0.8 -> 1.5', low.normalized?.riskRewardRatio === 1.5, String(low.normalized?.riskRewardRatio));
    const high = svc.validateDraft({ ...baseDraft, riskRewardRatio: 9 }, facts);
    check('RRR 9 -> 4.0', high.normalized?.riskRewardRatio === 4, String(high.normalized?.riskRewardRatio));
  }

  console.log('\n7) NO_SETUP je validan i ne nosi zone');
  {
    const r = svc.validateDraft({ bias: 'NO_SETUP', title: '', description: '', zones: [{ min: 58.6, max: 59.0, direction: 'BUY', why: 'x' }], summary: '' }, facts);
    check('valid', r.valid === true, JSON.stringify(r.problems));
    check('zone uklonjene', Array.isArray(r.normalized?.zones) && r.normalized.zones.length === 0);
    check('RRR null', r.normalized?.riskRewardRatio === null);
    check('napomena o zonama', r.problems.some(p => /NO_SETUP draft carried/i.test(p)));
  }

  console.log('\n8) bias bez zona');
  {
    const r = svc.validateDraft({ ...baseDraft, zones: [] }, facts);
    check('odbijen', r.valid === false);
    check('razlog: no zones', r.problems.some(p => /no zones/i.test(p)), r.problems.join(' | '));
  }

  console.log('\n9) nevalidan bias / nevalidan objekat');
  {
    const bad = svc.validateDraft({ ...baseDraft, bias: 'MAYBE' }, facts);
    check('bias MAYBE odbijen', bad.valid === false);
    const notObj = svc.validateDraft(null, facts);
    check('null odbijen', notObj.valid === false);
  }


  console.log('\n10) expiry + trading day (07:00 UTC)');
  {
    const now = new Date('2026-09-24T12:00:00Z');
    check('svez nacrt nije istekao', svc.isDraftExpired(new Date(now.getTime() - 60 * 60 * 1000), now) === false);
    check('5h star nije istekao', svc.isDraftExpired(new Date(now.getTime() - 5 * 3600 * 1000), now) === false);
    check('7h star je istekao', svc.isDraftExpired(new Date(now.getTime() - 7 * 3600 * 1000), now) === true);
    check('null je istekao', svc.isDraftExpired(null, now) === true);
    check('TTL je 6h', svc.DRAFT_TTL_MS === 6 * 3600 * 1000);
    check('unlock je 07:00 UTC', svc.DAILY_UNLOCK_HOUR_UTC === 7);

    const beforeUnlock = new Date('2026-09-24T06:30:00Z');
    const justAfterUnlock = new Date('2026-09-24T07:30:00Z');
    const lateNight = new Date('2026-09-24T23:30:00Z');
    const nextMorning = new Date('2026-09-25T06:30:00Z');
    // 07:30 i 23:30 istog dana su isti trading dan (dan je počeo u 07:00)
    check('07:30 i 23:30 su isti trading dan', svc.tradingDayKey(justAfterUnlock) === svc.tradingDayKey(lateNight), `${svc.tradingDayKey(justAfterUnlock)} vs ${svc.tradingDayKey(lateNight)}`);
    // 06:30 je PRE 07:00, pa pripada PRETHODNOM trading danu
    check('06:30 pripada prethodnom trading danu', svc.tradingDayKey(beforeUnlock) === svc.tradingDayKey(new Date('2026-09-23T23:30:00Z')), svc.tradingDayKey(beforeUnlock));
    // 23:30 (dan N) i 06:30 sledećeg jutra = ISTI trading dan (dan traje 07:00 → 07:00)
    check('23:30 i 06:30 sledeceg jutra su isti trading dan', svc.tradingDayKey(lateNight) === svc.tradingDayKey(nextMorning), `${svc.tradingDayKey(lateNight)} vs ${svc.tradingDayKey(nextMorning)}`);
    // a 06:30 i 07:30 istog jutra su RAZLIČITI trading dani (granica je 07:00)
    check('06:30 i 07:30 istog jutra su razliciti dani', svc.tradingDayKey(nextMorning) !== svc.tradingDayKey(new Date('2026-09-25T07:30:00Z')), `${svc.tradingDayKey(nextMorning)} vs ${svc.tradingDayKey(new Date('2026-09-25T07:30:00Z'))}`);
    check('next unlock posle 06:30 je isti dan 07:00', svc.nextUnlockAt(beforeUnlock) === '2026-09-24T07:00:00.000Z', svc.nextUnlockAt(beforeUnlock));
    check('next unlock posle 07:30 je sledeci dan', svc.nextUnlockAt(justAfterUnlock) === '2026-09-25T07:00:00.000Z', svc.nextUnlockAt(justAfterUnlock));
    check('msUntilExpiry 1h star ~ 5h', Math.round(svc.msUntilExpiry(new Date(now.getTime() - 3600 * 1000), now) / 3600000) === 5);
  }

  console.log(`\n${'='.repeat(56)}`);
  console.log(`REZULTAT: ${passed} proslo, ${failed} palo`);
  console.log('='.repeat(56));

  require('fs').unlinkSync(out);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(err => {
  console.error('Verification crashed:', err);
  process.exit(1);
});

/**
 * One-off backfill: attach a MANUAL setup snapshot to journal trades that have
 * none, so the post-trade AI review / per-trade chat finally has context
 * (account balance, contract spec, and the entry candle window).
 *
 * The approving THESIS cannot be recovered for these trades (it was never
 * captured), so the snapshot is marked `source: 'manual'` with a clear note —
 * which is exactly what it is: a hand-opened trade with no engine approval.
 *
 * Usage (from journal-backend/):
 *   node scripts/backfill-trade-snapshots.js            # dry run (no writes)
 *   node scripts/backfill-trade-snapshots.js --apply    # actually write
 *
 * Safe to re-run: it only touches trades whose setup_snapshot is null/empty.
 */
'use strict';
require('dotenv/config');
const path = require('path');
const { createStrapi } = require('@strapi/strapi');

const APP_DIR = __dirname + '/..';
const DIST_DIR = path.join(APP_DIR, 'dist');
const APPLY = process.argv.includes('--apply');

(async () => {
  const strapi = await createStrapi({ appDir: APP_DIR, distDir: DIST_DIR }).load();
  const { buildManualTradeSnapshot } = require(path.join(DIST_DIR, 'src', 'services', 'setup-snapshot.js'));

  try {
    const trades = await strapi.db.query('api::trade.trade').findMany({
      orderBy: { id: 'asc' },
      populate: { owner: true },
    });

    let considered = 0;
    let built = 0;
    let skipped = 0;

    for (const t of trades) {
      const has = t.setup_snapshot && typeof t.setup_snapshot === 'object' &&
        Object.keys(t.setup_snapshot).length > 0;
      if (has) continue;
      considered++;

      // Owner id (trades may store it as a number or a relation object).
      const ownerId = typeof t.owner === 'number' ? t.owner : t.owner?.id;
      if (!ownerId) { skipped++; continue; }

      const environment = t.account_type === 'real' ? 'real' : 'demo';

      try {
        const snapshot = await buildManualTradeSnapshot(strapi, {
          userId: ownerId,
          environment,
          pair: t.instrument_name,
          direction: t.direction || null,
          entryPrice: t.entry_price ?? null,
          stopLoss: t.stop_loss ?? null,
          takeProfit: t.take_profit ?? null,
          size: t.lot_size ?? null,
          entryTime: t.entry_time ? new Date(t.entry_time) : null,
          timeframe: '15m',
        });

        if (!snapshot) { skipped++; continue; }
        built++;

        if (APPLY) {
          await strapi.db.query('api::trade.trade').update({
            where: { id: t.id },
            data: { setup_snapshot: snapshot },
          });
        }
        console.log(
          `[${APPLY ? 'WROTE' : 'DRY'}] #${t.id} ${t.instrument_name} ` +
          `candles=${snapshot.entryCandles ? snapshot.entryCandles.count : 0} ` +
          `bal=${snapshot.accountBalance ?? 'n/a'} spec=${snapshot.contractSpec ? 'yes' : 'no'}`
        );
      } catch (err) {
        skipped++;
        console.warn(`[SKIP] #${t.id} ${t.instrument_name}: ${err.message}`);
      }
    }

    console.log(`\nDone. considered=${considered} built=${built} skipped=${skipped} apply=${APPLY}`);
    if (!APPLY) console.log('Dry run — re-run with --apply to write.');
  } finally {
    await strapi.destroy();
  }
})().catch((e) => {
  console.error('FAILED:', e && e.message ? e.message : e);
  process.exit(1);
});

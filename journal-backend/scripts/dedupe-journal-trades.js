/**
 * DEDUPE JOURNAL TRADES
 *
 * Capital.com can return more than one TRADE record for the same position in a single
 * sync batch (an open and a close record can share the deal reference). The sync's
 * duplicate lookup runs BEFORE its transaction loop, so each occurrence created its own
 * journal row: in this database 73 groups of rows exist that are identical down to the
 * millisecond (same entry/exit/levels/P&L) and 2 groups where a legacy instrument-name
 * match merged two different positions.
 *
 * This script removes ONLY the provably redundant rows:
 *   - it groups rows by (owner, account_type, external_id);
 *   - a group is merged only when every row in it describes the SAME position: identical
 *     instrument/direction/entry/exit levels/size/P&L, with timestamps equal or shifted by
 *     a WHOLE number of hours (an older build parsed Capital's UTC timestamps as local
 *     time, so the same instant can be stored 2h apart);
 *   - within a group, a row may also be removed when it carries nothing the keeper lacks
 *     (e.g. an entry-less duplicate), which never loses information;
 *   - the row with the most information is kept (ai_review / setup_snapshot / SL / TP /
 *     strategy / R / lessons, plus 'closed' status + exit data), ties resolved by lowest id;
 *   - groups that are NOT the same trade (e.g. two different positions that ended up with
 *     the same id) are never touched — they are reported for manual review.
 *
 * Usage (from journal-backend):
 *   node scripts/dedupe-journal-trades.js                  # DRY RUN (default, no writes)
 *   node scripts/dedupe-journal-trades.js --user you@mail  # limit to one owner
 *   node scripts/dedupe-journal-trades.js --verbose        # print every group
 *   node scripts/dedupe-journal-trades.js --apply          # DELETE the redundant rows
 *
 * The script talks to Postgres directly (no Strapi boot), so it is safe to run while the
 * backend is up: it never touches relations (trades_owner_lnk / tags_trades_lnk are
 * ON DELETE CASCADE) and only executes a DELETE when --apply is passed.
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

/** Minimal .env reader (the scripts run outside Strapi, which normally does this). */
function loadEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key || process.env[key] !== undefined) continue; // real env always wins
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const VERBOSE = args.includes('--verbose');
const userArgIndex = args.indexOf('--user');
const USER_EMAIL = userArgIndex !== -1 ? args[userArgIndex + 1] : null;

/** Fields that must be identical for rows to be considered the same trade. */
const IDENTITY_FIELDS = [
  'instrument_name', 'account_type', 'direction',
  'entry_price', 'exit_price', 'lot_size', 'profit_loss',
];

const HOUR_MS = 60 * 60 * 1000;

/**
 * Compare two timestamps, tolerating the known clock artifact: older builds wrote
 * Capital.com's UTC timestamps with `new Date()` (no timezone designator) while other
 * paths appended 'Z', so the SAME instant can be stored shifted by a whole number of
 * hours (2h in Croatia). Only an exact whole-hour offset (±1s, for the milliseconds of
 * two different activity reads) is accepted — a genuinely different trade never lands
 * within a second of an exact hour boundary.
 */
function isSameClockShifted(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (sameValue(a, b)) return true;

  const delta = Math.abs(new Date(a).getTime() - new Date(b).getTime());
  if (!Number.isFinite(delta) || delta > 3 * HOUR_MS) return false;

  const remainder = delta % HOUR_MS;
  return remainder < 1000 || remainder > HOUR_MS - 1000;
}

/** True when both rows describe the same position (identity fields + clock-tolerant times). */
function isSameTrade(a, b) {
  for (const field of IDENTITY_FIELDS) {
    if (!sameValue(a[field], b[field])) return false;
  }
  return isSameClockShifted(a.entry_time, b.entry_time) && isSameClockShifted(a.exit_time, b.exit_time);
}

/**
 * True when `row` carries NOTHING that `keeper` lacks: every identity field is either
 * identical or empty on `row`, and the timestamps are clock-compatible. Such a row can be
 * removed without losing information (e.g. a duplicate that was journaled before the
 * entry/exit levels were known).
 */
function isRedundantSubset(row, keeper) {
  for (const field of IDENTITY_FIELDS) {
    const value = row[field];
    const isEmpty = value === null || value === undefined || value === '';
    if (!isEmpty && !sameValue(value, keeper[field])) return false;
  }
  return isSameClockShifted(row.entry_time, keeper.entry_time) && isSameClockShifted(row.exit_time, keeper.exit_time);
}

/** Fields that make a row preferable to keep (info richness). */
const RICHNESS_FIELDS = [
  ['ai_review', 2], ['setup_snapshot', 2], ['exit_price', 1], ['close_reason', 1],
  ['stop_loss', 1], ['take_profit', 1], ['strategy_name', 1], ['r_multiple', 1],
  ['lessons_learned', 1], ['mistakes', 1],
];

const sameValue = (a, b) => {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (a instanceof Date || b instanceof Date) {
    return new Date(a).getTime() === new Date(b).getTime();
  }
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return String(a) === String(b);
};

function richness(row) {
  let score = 0;
  for (const [field, weight] of RICHNESS_FIELDS) {
    const value = row[field];
    if (value !== null && value !== undefined && value !== '') score += weight;
  }
  // Prefer the row the journal treats as a FINISHED trade ('closed' + exit data) over the
  // rows written from Capital's raw transaction status ('PROCESSED' / 'ACCEPTED').
  if (row.status_type === 'closed') score += 1;
  if (row.exit_time) score += 1;
  return score;
}

const short = (value) => (value === null || value === undefined ? '-' : String(value));

async function main() {
  loadEnv();

  const pool = new Pool({
    host: process.env.DATABASE_HOST || '127.0.0.1',
    port: Number(process.env.DATABASE_PORT || 5432),
    database: process.env.DATABASE_NAME,
    user: process.env.DATABASE_USERNAME,
    password: process.env.DATABASE_PASSWORD || '',
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  });

  console.log(`[dedupe] mode=${APPLY ? 'APPLY (will DELETE)' : 'DRY RUN (no writes)'} db=${process.env.DATABASE_NAME}`);
  if (USER_EMAIL) console.log(`[dedupe] owner filter: ${USER_EMAIL}`);

  try {
    const params = [];
    let ownerFilter = '';
    if (USER_EMAIL) {
      params.push(USER_EMAIL);
      ownerFilter = `and u.email = $${params.length}`;
    }

    const groups = await pool.query(
      `
      select l.user_id as owner_id, t.account_type, t.external_id, array_agg(t.id order by t.id) as ids
      from trades t
      join trades_owner_lnk l on l.trade_id = t.id
      join up_users u on u.id = l.user_id
      where t.external_id is not null and t.external_id <> ''
      ${ownerFilter}
      group by 1, 2, 3
      having count(*) > 1
      order by min(t.created_at)
      `,
      params,
    );

    console.log(`[dedupe] duplicate groups found: ${groups.rows.length}`);

    const toDelete = [];
    let ambiguousGroups = 0;

    for (const group of groups.rows) {
      const rows = await pool.query(
        `select * from trades where id = any($1::int[]) order by id`,
        [group.ids],
      );
      const tradeRows = rows.rows;

      const identical = tradeRows.every(row => isSameTrade(row, tradeRows[0]));

      const ranked = [...tradeRows].sort((a, b) => {
        const diff = richness(b) - richness(a);
        return diff !== 0 ? diff : a.id - b.id;
      });
      const keep = ranked[0];
      const others = ranked.slice(1);

      // Only rows that are the SAME trade (or add no information) may be removed. Anything
      // else (e.g. two different positions that ended up sharing an external_id) is held.
      const removable = identical ? others : others.filter(row => isRedundantSubset(row, keep));

      if (removable.length !== others.length) {
        ambiguousGroups++;
        const held = others.filter(row => !removable.includes(row));
        console.log(
          `\n[dedupe] ⚠️  HOLD (manual review) external_id=${group.external_id} owner=${group.owner_id} ` +
          `rows=${tradeRows.map(r => r.id).join(',')} — not the same trade ` +
          `(entry: ${tradeRows.map(r => short(r.entry_price)).join(' / ')}, ` +
          `exit: ${tradeRows.map(r => short(r.exit_price)).join(' / ')}, ` +
          `P&L: ${tradeRows.map(r => short(r.profit_loss)).join(' / ')}) — keeping #${keep.id}, ` +
          `needs a decision on ${held.map(r => `#${r.id}`).join(',')}`,
        );
        continue;
      }

      if (VERBOSE || removable.length > 1) {
        console.log(
          `\n[dedupe] external_id=${group.external_id} owner=${group.owner_id} ` +
          `keep=#${keep.id} (score ${richness(keep)}) delete=${removable.map(r => `#${r.id}`).join(',')}`,
        );
      }
      toDelete.push(...removable.map(r => r.id));
    }

    console.log(
      `\n[dedupe] summary: groups=${groups.rows.length} merged_groups=${groups.rows.length - ambiguousGroups} ` +
      `rows_to_delete=${toDelete.length} held_for_review=${ambiguousGroups}`,
    );

    if (toDelete.length === 0) {
      console.log('[dedupe] nothing to do.');
      return;
    }

    console.log(`[dedupe] ids: ${toDelete.join(',')}`);

    if (!APPLY) {
      console.log('[dedupe] DRY RUN — re-run with --apply to delete the redundant rows.');
      return;
    }

    const client = await pool.connect();
    try {
      await client.query('begin');
      const deleted = await client.query('delete from trades where id = any($1::int[]) returning id', [toDelete]);
      await client.query('commit');
      console.log(`[dedupe] ✅ deleted ${deleted.rowCount} redundant row(s): ${deleted.rows.map(r => r.id).join(',')}`);
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error('[dedupe] ❌ failed:', err.message);
  process.exit(1);
});

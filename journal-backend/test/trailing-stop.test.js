'use strict';
/**
 * nextTrailStop() — post-1R trailing model: ONE step, then it STOPS.
 *
 *   entry ─50%─ BE ─75%─ SL→25% ───────── TP
 *                       ↑ moved here once, never again
 *
 * The old ATR trail (`price − ATR×mult` on every tick, unbounded) was removed: it walked
 * the stop up behind price until the broker dropped `profitLevel`, which is how the
 * take-profit silently disappeared on a live trade.
 *
 * Run: npm test   (loads from dist/ — run `npx tsc` first)
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { nextTrailStop } = require(
  path.join(__dirname, '..', 'dist', 'src', 'services', 'trade-manager-monitor.js')
);

const buy = { direction: 'BUY', entryLevel: 4170.05, stopLoss: 4157.16, takeProfit: 4194 };

test('below 75% of profit: no move', () => {
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 1 }, 4182.03), null);
});

test('at 75% of profit: SL to 25% of the entry->TP distance', () => {
  const d = nextTrailStop({ ...buy, trailStage: 1 }, 4188.02);
  assert.ok(d);
  assert.ok(Math.abs(d.level - 4176.0375) < 1e-6);
  assert.strictEqual(d.nextStage, 2);
});

test('stage 2 (already moved): NEVER moves again, even at or through TP', () => {
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 2 }, 4190), null);
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 2 }, 4194), null); // at TP
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 2 }, 4250), null); // beyond TP
});

test('never fires before breakeven is confirmed (stage 0)', () => {
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 0 }, 4250), null);
});

test('ATR fields no longer change the decision (trail is not ATR-based)', () => {
  const noAtr = nextTrailStop({ ...buy, trailStage: 1 }, 4188.02);
  const withAtr = nextTrailStop({ ...buy, trailStage: 1, atr: 50, atrTrailMultiplier: 3 }, 4188.02);
  assert.deepStrictEqual(withAtr, noAtr);
});

test('SELL: at 75% of profit -> SL to 25% toward entry', () => {
  const sell = { direction: 'SELL', entryLevel: 100, stopLoss: 103, takeProfit: 94 };
  assert.strictEqual(nextTrailStop({ ...sell, trailStage: 1 }, 95.6), null);
  const d = nextTrailStop({ ...sell, trailStage: 1 }, 95.4);
  assert.ok(d);
  assert.ok(Math.abs(d.level - 98.5) < 1e-9, 'SL = entry - 25% of distance');
  assert.strictEqual(d.nextStage, 2);
  assert.strictEqual(nextTrailStop({ ...sell, trailStage: 2 }, 90), null);
});

test('no usable TP -> no trailing', () => {
  assert.strictEqual(
    nextTrailStop({ direction: 'BUY', entryLevel: 100, stopLoss: 99, takeProfit: 0, trailStage: 1 }, 200),
    null,
  );
  assert.strictEqual(
    nextTrailStop({ direction: 'BUY', entryLevel: 100, stopLoss: 99, takeProfit: 100, trailStage: 1 }, 200),
    null,
  );
});

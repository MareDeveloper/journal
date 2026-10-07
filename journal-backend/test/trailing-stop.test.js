'use strict';
/**
 * Unit tests for nextTrailStop() — the post-1R trailing model:
 *   at 75% of the entry→TP distance → SL to 25% of that distance (fired once).
 *
 * Uses the real numbers from the trade that motivated the looser model:
 *   BUY entry 4170.05, SL 4157.16 (risk 12.89), TP 4194 (profit distance 23.95).
 *
 * Run: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { nextTrailStop } = require(
  path.join(__dirname, '..', 'dist', 'src', 'services', 'trade-manager-monitor.js')
);

const buy = { direction: 'BUY', entryLevel: 4170.05, takeProfit: 4194 };
// 75% of 23.95 = 17.9625 → 4188.0125 ; 25% = 5.9875 → 4176.0375

test('BUY: does nothing at 50% of profit (the removed early step)', () => {
  // 50% of profit = 4182.025 — previously this moved the SL and got shaken out.
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 1 }, 4182.03), null);
});

test('BUY: at 75% of profit → SL to 25% of profit', () => {
  const d = nextTrailStop({ ...buy, trailStage: 1 }, 4188.02);
  assert.ok(d);
  assert.strictEqual(d.nextStage, 2);
  assert.ok(Math.abs(d.level - 4176.0375) < 1e-6);
});

test('BUY: fires even if price gaps straight past 75% in one tick', () => {
  const d = nextTrailStop({ ...buy, trailStage: 1 }, 4193.5);
  assert.ok(d);
  assert.ok(Math.abs(d.level - 4176.0375) < 1e-6);
});

test('BUY: never fires before breakeven is confirmed (stage 0)', () => {
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 0 }, 4194), null);
});

test('BUY: fires at most once (stage already 2 → null)', () => {
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 2 }, 4200), null);
});

test('SELL: mirrors the logic (75% below → SL to 25%)', () => {
  const sell = { direction: 'SELL', entryLevel: 4170, takeProfit: 4146 }; // profit 24
  // 75% = 4152 ; 25% = 4164
  assert.strictEqual(nextTrailStop({ ...sell, trailStage: 1 }, 4153), null);
  const d = nextTrailStop({ ...sell, trailStage: 1 }, 4152);
  assert.ok(d);
  assert.strictEqual(d.level, 4164);
});

test('missing/zero TP → no trailing', () => {
  assert.strictEqual(nextTrailStop({ direction: 'BUY', entryLevel: 100, takeProfit: 0, trailStage: 1 }, 200), null);
});

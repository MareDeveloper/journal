'use strict';
/**
 * Unit tests for nextTrailStop() — the post-1R trailing model.
 *
 *   Preferred: ATR buffer behind price (price − ATR×mult for BUY).
 *   Fallback:  no ATR → fixed step (75% of profit → SL to 25%).
 *
 * Run: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { nextTrailStop } = require(
  path.join(__dirname, '..', 'dist', 'src', 'services', 'trade-manager-monitor.js')
);

const buy = { direction: 'BUY', entryLevel: 4170.05, stopLoss: 4157.16, takeProfit: 4194 };

// ---------------------------------------------------------------------------
// ATR mode (preferred)
// ---------------------------------------------------------------------------

test('BUY: SL trails at price - ATR*multiplier', () => {
  const d = nextTrailStop({ ...buy, trailStage: 1, atr: 5, atrTrailMultiplier: 1 }, 4200);
  assert.ok(d);
  assert.strictEqual(d.level, 4195); // 4200 - 5*1
  assert.strictEqual(d.nextStage, 2);
});

test('BUY: wider multiplier -> looser stop', () => {
  const d = nextTrailStop({ ...buy, trailStage: 1, atr: 5, atrTrailMultiplier: 2 }, 4200);
  assert.strictEqual(d.level, 4190); // 4200 - 5*2
});

test('SELL: SL trails at price + ATR*multiplier', () => {
  const sell = { direction: 'SELL', entryLevel: 4170, stopLoss: 4185, takeProfit: 4140 };
  const d = nextTrailStop({ ...sell, trailStage: 1, atr: 5, atrTrailMultiplier: 1 }, 4150);
  assert.ok(d);
  assert.strictEqual(d.level, 4155); // 4150 + 5
});

test('ATR mode keeps trailing on later ticks (does not stop at stage 2)', () => {
  const a = nextTrailStop({ ...buy, trailStage: 2, atr: 5, atrTrailMultiplier: 1 }, 4210);
  assert.ok(a);
  assert.strictEqual(a.level, 4205);
});

test('ATR mode never fires before breakeven is confirmed (stage 0)', () => {
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 0, atr: 5 }, 4200), null);
});

// ---------------------------------------------------------------------------
// Fallback (no ATR) — previous fixed-% behaviour must be preserved
// ---------------------------------------------------------------------------

test('fallback: nothing at 50% of profit', () => {
  assert.strictEqual(nextTrailStop({ ...buy, trailStage: 1 }, 4182.03), null);
});

test('fallback: at 75% of profit -> SL to 25% of profit', () => {
  const d = nextTrailStop({ ...buy, trailStage: 1 }, 4188.02);
  assert.ok(d);
  assert.ok(Math.abs(d.level - 4176.0375) < 1e-6);
});

test('fallback: no TP -> no trailing', () => {
  assert.strictEqual(
    nextTrailStop({ direction: 'BUY', entryLevel: 100, stopLoss: 99, takeProfit: 0, trailStage: 1 }, 200),
    null
  );
});

test('zero/invalid ATR falls back to the fixed step', () => {
  const d = nextTrailStop({ ...buy, trailStage: 1, atr: 0 }, 4188.02);
  assert.ok(d);
  assert.ok(Math.abs(d.level - 4176.0375) < 1e-6);
});

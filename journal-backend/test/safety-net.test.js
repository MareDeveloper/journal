'use strict';
/**
 * Unit tests for the Trade Manager safety-net helpers:
 *   - deriveCurrentPrice(): current price from the broker's upl/size (no quote call)
 *   - hasHitFirstTarget():  has price reached the rule's 1R entry target?
 *
 * Run: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { deriveCurrentPrice, hasHitFirstTarget } = require(
  path.join(__dirname, '..', 'dist', 'src', 'services', 'trade-manager-monitor.js')
);

test('deriveCurrentPrice: BUY, price up → entry + upl/size', () => {
  // entry 4170.05, size 15.1, upl +174.254 → price ≈ 4181.59
  const p = deriveCurrentPrice({ direction: 'BUY', entryLevel: 4170.05, size: 15.1, upl: 174.254 });
  assert.ok(Math.abs(p - 4181.59) < 0.02, `got ${p}`);
});

test('deriveCurrentPrice: SELL inverts the sign', () => {
  // SELL entry 100, size 2, upl +10 → price moved DOWN by 5 → 95
  const p = deriveCurrentPrice({ direction: 'SELL', entryLevel: 100, size: 2, upl: 10 });
  assert.strictEqual(p, 95);
});

test('deriveCurrentPrice: missing/size<=0 → null', () => {
  assert.strictEqual(deriveCurrentPrice({ direction: 'BUY', entryLevel: 100, size: 0, upl: 5 }), null);
  assert.strictEqual(deriveCurrentPrice({ direction: 'BUY', entryLevel: 100, size: 2, upl: null }), null);
});

test('hasHitFirstTarget: BUY hits at entry+risk', () => {
  const rule = { direction: 'BUY', entryLevel: 4170.05, stopLoss: 4157.16 }; // risk 12.89 → 1R 4182.94
  assert.strictEqual(hasHitFirstTarget(rule, 4182.93), false);
  assert.strictEqual(hasHitFirstTarget(rule, 4182.94), true);
  assert.strictEqual(hasHitFirstTarget(rule, 4190), true);
});

test('hasHitFirstTarget: SELL hits at entry-risk', () => {
  const rule = { direction: 'SELL', entryLevel: 4170, stopLoss: 4185 }; // risk 15 → 1R 4155
  assert.strictEqual(hasHitFirstTarget(rule, 4155.01), false);
  assert.strictEqual(hasHitFirstTarget(rule, 4155), true);
  assert.strictEqual(hasHitFirstTarget(rule, 4150), true);
});

test('hasHitFirstTarget: zero risk → never fires', () => {
  assert.strictEqual(hasHitFirstTarget({ direction: 'BUY', entryLevel: 100, stopLoss: 100 }, 200), false);
});

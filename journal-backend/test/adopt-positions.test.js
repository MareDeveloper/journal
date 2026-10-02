'use strict';
/**
 * Unit tests for isAdoptablePosition() — the guard used by the Trade Manager's
 * auto-adopt sweep to decide whether a broker position can be tracked.
 *
 * Run: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { isAdoptablePosition } = require(
  path.join(__dirname, '..', 'dist', 'src', 'services', 'trade-manager-monitor.js')
);

test('valid position (entry + different SL) → adoptable', () => {
  const r = isAdoptablePosition({ entryLevel: 4170.05, stopLoss: 4157.16 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.entry, 4170.05);
  assert.strictEqual(r.stopLoss, 4157.16);
});

test('missing SL → not adoptable', () => {
  assert.strictEqual(isAdoptablePosition({ entryLevel: 4170.05, stopLoss: null }).ok, false);
  assert.strictEqual(isAdoptablePosition({ entryLevel: 4170.05, stopLoss: 0 }).ok, false);
});

test('zero/invalid entry → not adoptable', () => {
  assert.strictEqual(isAdoptablePosition({ entryLevel: 0, stopLoss: 4157 }).ok, false);
  assert.strictEqual(isAdoptablePosition({ entryLevel: 'x', stopLoss: 4157 }).ok, false);
});

test('entry equals SL → not adoptable (no risk baseline)', () => {
  assert.strictEqual(isAdoptablePosition({ entryLevel: 4170, stopLoss: 4170 }).ok, false);
});

test('sell position (SL above entry) → adoptable', () => {
  assert.strictEqual(isAdoptablePosition({ entryLevel: 4170, stopLoss: 4185 }).ok, true);
});

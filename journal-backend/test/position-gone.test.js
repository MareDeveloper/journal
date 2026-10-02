'use strict';
/**
 * Unit tests for isPositionGoneCode() — the Trade Manager's "position no longer
 * exists" detector, which stops the 5s retry loop from hammering a dead dealId.
 *
 * Run: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { isPositionGoneCode } = require(
  path.join(__dirname, '..', 'dist', 'src', 'services', 'trade-manager-monitor.js')
);

test('detects error.not-found.dealId', () => {
  assert.strictEqual(isPositionGoneCode('error.not-found.dealId'), true);
});

test('is case-insensitive and tolerant of separators', () => {
  assert.strictEqual(isPositionGoneCode('ERROR.NOT_FOUND.DEALID'), true);
  assert.strictEqual(isPositionGoneCode('error.notFound.dealId'), true);
});

test('does NOT treat other errors as gone', () => {
  assert.strictEqual(isPositionGoneCode('error.invalid.stoploss'), false);
  assert.strictEqual(isPositionGoneCode('error.too-many.requests'), false);
  assert.strictEqual(isPositionGoneCode(''), false);
  assert.strictEqual(isPositionGoneCode(undefined), false);
});

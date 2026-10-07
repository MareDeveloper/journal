'use strict';
/**
 * Unit tests for buildEntryCandles() — the entry-context candle window stored on
 * the trade snapshot at the TRADE'S OWN timeframe (never a fixed 15m).
 *
 * Run: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { buildEntryCandles } = require(
  path.join(__dirname, '..', 'dist', 'src', 'services', 'setup-snapshot.js')
);

const bar = (o, h, l, c, v) => ({ open: o, high: h, low: l, close: c, volume: v });

test('tags the window with the trade timeframe and bounds the bar count', () => {
  const candles = Array.from({ length: 200 }, (_, i) => bar(100 + i, 101 + i, 99 + i, 100.5 + i, 0));
  const ec = buildEntryCandles(candles, '4H', 'HOUR', 40, 2);
  assert.strictEqual(ec.timeframe, '4H');
  assert.strictEqual(ec.resolution, 'HOUR');
  assert.strictEqual(ec.count, 40);
  assert.strictEqual(ec.bars.length, 40);
  // Keeps the NEWEST bars (last 40) → last bar closes at 100.5+199 = 299.5
  assert.strictEqual(ec.bars[ec.bars.length - 1].c, 299.5);
});

test('rounds prices to the given precision and drops zero volume', () => {
  const ec = buildEntryCandles([bar(4170.05678, 4171.12, 4169.98, 4170.99, 0)], '15m', undefined, 40, 2);
  assert.deepStrictEqual(ec.bars[0], { o: 4170.06, h: 4171.12, l: 4169.98, c: 4170.99 });
});

test('keeps positive volume when present', () => {
  const ec = buildEntryCandles([bar(1, 2, 0.5, 1.5, 1234)], '1H', undefined, 40, 5);
  assert.strictEqual(ec.bars[0].v, 1234);
});

test('returns null for empty / malformed input', () => {
  assert.strictEqual(buildEntryCandles([], '15m'), null);
  assert.strictEqual(buildEntryCandles(null, '15m'), null);
  assert.strictEqual(buildEntryCandles([{ foo: 1 }], '15m'), null);
});

test('accepts shorthand o/h/l/c field names too', () => {
  const ec = buildEntryCandles([{ o: 1.1, h: 2.2, l: 0.9, c: 1.8 }], '1D', 'DAY', 40, 5);
  assert.deepStrictEqual(ec.bars[0], { o: 1.1, h: 2.2, l: 0.9, c: 1.8 });
});

test('describeSetupSource labels a manual trade', () => {
  const { describeSetupSource } = require(
    path.join(__dirname, '..', 'dist', 'src', 'services', 'setup-snapshot.js')
  );
  assert.match(describeSetupSource({ source: 'manual' }), /Manual/);
});

test('buildSetupSnapshot keeps a snapshot when only the source is present', () => {
  const { buildSetupSnapshot } = require(
    path.join(__dirname, '..', 'dist', 'src', 'services', 'setup-snapshot.js')
  );
  // A manual snapshot carries `source`, so it is kept (the AI can still see the
  // provenance even without a thesis).
  const snap = buildSetupSnapshot({ source: 'manual', reasoning: '' });
  assert.ok(snap && snap.source === 'manual');
});

test('buildSetupSnapshot returns null when there is neither source nor reasoning', () => {
  const { buildSetupSnapshot } = require(
    path.join(__dirname, '..', 'dist', 'src', 'services', 'setup-snapshot.js')
  );
  assert.strictEqual(buildSetupSnapshot({ reasoning: '' }), null);
});

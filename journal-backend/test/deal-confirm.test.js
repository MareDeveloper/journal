'use strict';
/**
 * Unit tests for mapDealConfirm() — the Capital.com /confirms mapping that
 * supplies the real positionId the Trade Manager needs.
 *
 * Run: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { mapDealConfirm } = require(
  path.join(__dirname, '..', 'dist', 'src', 'api', 'ai-trader', 'services', 'ai-trader.js')
);

test('accepted confirm → positionId + fill level from dealId/level', () => {
  const r = mapDealConfirm({
    dealStatus: 'ACCEPTED',
    status: 'OPEN',
    dealReference: 'o_ed77',
    dealId: '00000000-6767-4aa7-0444-c1ce0055311e',
    level: 4174.34,
    size: 0.1,
  });
  assert.strictEqual(r.rejected, false);
  assert.strictEqual(r.positionId, '00000000-6767-4aa7-0444-c1ce0055311e');
  assert.strictEqual(r.fillLevel, 4174.34);
  assert.strictEqual(r.size, 0.1);
});

test('rejected confirm → no positionId, rejected=true', () => {
  const r = mapDealConfirm({ dealStatus: 'REJECTED', reason: 'error.insufficient.funds' });
  assert.strictEqual(r.rejected, true);
  assert.strictEqual(r.positionId, '');
});

test('accepted but missing dealId → empty positionId (caller warns)', () => {
  const r = mapDealConfirm({ dealStatus: 'ACCEPTED', status: 'OPEN' });
  assert.strictEqual(r.rejected, false);
  assert.strictEqual(r.positionId, '');
});

test('empty/undefined body → empty positionId', () => {
  assert.strictEqual(mapDealConfirm(undefined).positionId, '');
  assert.strictEqual(mapDealConfirm({}).positionId, '');
});

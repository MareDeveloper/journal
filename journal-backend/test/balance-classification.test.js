'use strict';
/**
 * Unit tests for the balance-glitch classification logic.
 *
 * These cover the case behind
 *   "[Auto] ⛔ Trade NOT placed … account balance is $0.00 (deposit 19467.59)"
 * where Capital.com intermittently reports a funded account as wiped out.
 *
 * Run: npm test   (uses node's built-in test runner, no extra deps)
 *
 * Imports the COMPILED module (dist/) so we test exactly what ships.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { classifyBalanceReads } = require(
  path.join(__dirname, '..', 'dist', 'src', 'api', 'ai-trader', 'services', 'ai-trader.js')
);

const snap = (balance, deposit, profitLoss) => ({
  balance,
  deposit,
  profitLoss: profitLoss ?? 0,
  available: balance,
  currency: 'USD',
  accountId: 'A1',
});

// The exact bogus snapshot Capital.com returns for a funded account.
const glitch = () => snap(0, 19467.59, -19467.59);

test('positive first read → used, not depleted', () => {
  const r = classifyBalanceReads(snap(19467.59, 19467.59), []);
  assert.strictEqual(r.chosen.balance, 19467.59);
  assert.strictEqual(r.depletedConfirmed, false);
});

test('zero with NO deposit → confirmed depleted (no re-read needed)', () => {
  const r = classifyBalanceReads(snap(0, 0), []);
  assert.strictEqual(r.chosen.balance, 0);
  assert.strictEqual(r.depletedConfirmed, true);
});

test('glitch then real (0 → real) → real used, NOT depleted', () => {
  const r = classifyBalanceReads(glitch(), [{ snap: snap(19467.59, 19467.59) }]);
  assert.strictEqual(r.chosen.balance, 19467.59);
  assert.strictEqual(r.depletedConfirmed, false);
});

test('glitch for 3 reads then real (0,0,0 → real) → real used, NOT depleted', () => {
  const r = classifyBalanceReads(glitch(), [
    { snap: glitch() },
    { snap: glitch() },
    { snap: glitch() },
    { snap: snap(19467.59, 19467.59) },
  ]);
  assert.strictEqual(r.chosen.balance, 19467.59);
  assert.strictEqual(r.depletedConfirmed, false);
});

test('EVERY read agrees on 0 (with deposit) → CONFIRMED depleted', () => {
  // The engine passes exactly `backoffMs.length` reads; all zero ⇒ confirmed.
  const r = classifyBalanceReads(glitch(), [
    { snap: glitch() },
    { snap: glitch() },
    { snap: glitch() },
    { snap: glitch() },
  ]);
  assert.strictEqual(r.chosen.balance, 0);
  assert.strictEqual(r.depletedConfirmed, true);
});

test('all zero BUT one read errored → NOT confirmed (transient)', () => {
  const r = classifyBalanceReads(glitch(), [
    { snap: glitch() },
    { error: 'timeout' },
    { snap: glitch() },
    { snap: glitch() },
  ]);
  assert.strictEqual(r.chosen.balance, 0);
  assert.strictEqual(r.depletedConfirmed, false);
});

test('SHORT schedule (fewer reads than planned) does NOT confirm', () => {
  // Only 2 verdicts but 4 were expected (simulated by padding) → not confirmed.
  const full = [
    { snap: glitch() },
    { snap: glitch() },
    { error: 'not-attempted' },
    { error: 'not-attempted' },
  ];
  const r = classifyBalanceReads(glitch(), full);
  assert.strictEqual(r.chosen.balance, 0);
  assert.strictEqual(r.depletedConfirmed, false);
});

test('negative balance with positive deposit is treated as the glitch signature', () => {
  // Defensive: a negative balance (shouldn't happen) still goes through re-read.
  const r = classifyBalanceReads(snap(-5, 19467.59), [{ snap: snap(19467.59, 19467.59) }]);
  assert.strictEqual(r.chosen.balance, 19467.59);
  assert.strictEqual(r.depletedConfirmed, false);
});

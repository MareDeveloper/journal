/**
 * Verifikacija filtera za futures/wallet kripto varijante.
 *
 * Spot kripto (BTC/USD) MORA proći; futures (BTCF/USD) i wallet (BTCW/USD)
 * MORAJU biti odbačeni. Legitimne kovanice sa F/W u imenu (npr. "FIL/USD",
 * "WIF/USD", "FLOW/USD") MORAJU proći.
 *
 * Pokretanje: node --test test/crypto-epic-filter.test.js
 * (zahteva prethodno `npx tsc -p tsconfig.json` da bi dist/ bio svež)
 */

const test = require('node:test');
const assert = require('node:assert');

const { isFuturesOrWalletCrypto } = require('../dist/src/api/agent/services/market-hours.js');

test('spot crypto passes (not filtered)', () => {
  assert.strictEqual(isFuturesOrWalletCrypto('BTC/USD', 'BTCUSD', 'cryptocurrencies'), false);
  assert.strictEqual(isFuturesOrWalletCrypto('ETH/USD', 'ETHUSD', 'cryptocurrencies'), false);
  assert.strictEqual(isFuturesOrWalletCrypto('Bitcoin/USD', 'BTCUSD', 'cryptocurrencies'), false);
  assert.strictEqual(isFuturesOrWalletCrypto('SOL/USD', 'SOLUSD', 'cryptocurrencies'), false);
});

test('futures/wallet crypto is filtered out', () => {
  assert.strictEqual(isFuturesOrWalletCrypto('BTCF/USD', 'BTCFUSD', 'cryptocurrencies'), true);
  assert.strictEqual(isFuturesOrWalletCrypto('BTCW/USD', 'BTCWUSD', 'cryptocurrencies'), true);
  assert.strictEqual(isFuturesOrWalletCrypto('ETHF/USD', 'ETHFUSD', 'cryptocurrencies'), true);
  // Capital.com full epic format
  assert.strictEqual(isFuturesOrWalletCrypto('BTCF/USD', 'CS.D.BTCFUSD.TODAY.IP', 'cryptocurrencies'), true);
  assert.strictEqual(isFuturesOrWalletCrypto('BTCW/USD', 'CS.D.BTCWUSD.TODAY.IP', 'cryptocurrencies'), true);
  // Explicit display-name markers
  assert.strictEqual(isFuturesOrWalletCrypto('BITCOIN / US DOLLAR (WALLET)', 'BTCWUSD', 'cryptocurrencies'), true);
  assert.strictEqual(isFuturesOrWalletCrypto('BITCOIN / US DOLLAR FUTURES', 'BTCFUSD', 'cryptocurrencies'), true);
});

test('legit coins containing F/W are NOT filtered', () => {
  // FIL i WIF su prave kovanice — ne smeju biti odbačene.
  assert.strictEqual(isFuturesOrWalletCrypto('FIL/USD', 'FILUSD', 'cryptocurrencies'), false);
  assert.strictEqual(isFuturesOrWalletCrypto('WIF/USD', 'WIFUSD', 'cryptocurrencies'), false);
  assert.strictEqual(isFuturesOrWalletCrypto('FLOW/USD', 'FLOWUSD', 'cryptocurrencies'), false);
});

test('non-crypto instruments are never flagged', () => {
  // Forex / commodities / indices moraju proći bez obzira na obrazac.
  assert.strictEqual(isFuturesOrWalletCrypto('EUR/USD', 'EURUSD', 'forex'), false);
  assert.strictEqual(isFuturesOrWalletCrypto('XAU/USD', 'GOLD', 'commodities'), false);
  assert.strictEqual(isFuturesOrWalletCrypto('US500', 'US500', 'indices'), false);
});

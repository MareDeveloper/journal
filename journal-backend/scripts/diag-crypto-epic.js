/**
 * DIJAGNOSTIKA — koji epic Capital.com vraća za "BTC/USD"?
 *
 * Pokreće se sa:  node scripts/diag-crypto-epic.js
 *
 * Zašto: `resolveEpic("BTC/USD")` u market-data.ts ne postoji u statičkoj mapi,
 * pa ide na Capital.com search po baseCurrency = "BTC". Search vraća VIŠE
 * instrumenata (BTC/USD spot, BTCF/USD futures, BTCW/USD wallet...) i prvi match
 * pobedi. Ova skripta ispisuje SVE rezultate + njihove cene, da vidimo tačno
 * šta bot povlači i zašto cena "ne odgovara" spot BTC-u koji korisnik vidi.
 */

require('dotenv/config');
const axios = require('axios');

const BASE = (process.env.CAPITAL_DEMO_URL || process.env.CAPITAL_API_BASE_URL) + 'api/v1';

async function login() {
  const res = await axios.post(
    `${BASE}/session`,
    {
      identifier: process.env.CAPITAL_API_IDENTIFIER,
      password: process.env.CAPITAL_API_PASSWORD,
      encryptedPassword: false,
    },
    { headers: { 'X-CAP-API-KEY': process.env.CAPITAL_API_KEY, 'Content-Type': 'application/json' } },
  );
  return {
    securityToken: res.headers['x-security-token'],
    cstToken: res.headers['cst'],
  };
}

function makeClient(authTokens) {
  return axios.create({
    baseURL: BASE,
    headers: {
      'X-CAP-API-KEY': process.env.CAPITAL_API_KEY,
      'X-SECURITY-TOKEN': authTokens.securityToken,
      CST: authTokens.cstToken,
      'Content-Type': 'application/json',
    },
    timeout: 15000,
  });
}

async function searchMarket(c, term) {
  const res = await c.get('/markets', { params: { searchTerm: term, size: 20 } });
  return res.data.markets || res.data.instruments || [];
}

async function priceOf(c, epic) {
  try {
    const res = await c.get(`/markets/${epic}`);
    const s = res.data.snapshot || {};
    return { bid: s.bid, ask: s.offer, mid: ((s.bid || 0) + (s.offer || 0)) / 2 };
  } catch (e) {
    return { error: e.response?.status ? `HTTP ${e.response.status}` : e.message };
  }
}

(async () => {
  try {
    const authTokens = await login();
    const c = makeClient(authTokens);

    for (const term of ['BTC', 'BTC/USD']) {
      console.log(`\n================ SEARCH: "${term}" ================`);
      const markets = await searchMarket(c, term);
      for (const m of markets) {
        const name = m.instrumentName || m.name || '';
        const type = m.instrumentType || m.marketType || '';
        console.log(`  epic=${m.epic} | type=${type} | name="${name}"`);
      }

      console.log(`  --- cene za rezultate "${term}" ---`);
      for (const m of markets.slice(0, 20)) {
        const p = await priceOf(c, m.epic);
        console.log(`  ${m.epic} (${m.instrumentName || m.name}) -> ${JSON.stringify(p)}`);
      }
    }

    console.log('\n\n================ DIREKTNI CHECK ================');
    for (const guess of ['BTCUSD', 'BTCFUSD', 'BTCWUSD']) {
      const p = await priceOf(c, guess);
      console.log(`  /markets/${guess} -> ${JSON.stringify(p)}`);
    }

    process.exit(0);
  } catch (e) {
    console.error('FAILED:', e.response?.status, e.response?.data || e.message);
    process.exit(1);
  }
})();

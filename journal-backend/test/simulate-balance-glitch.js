'use strict';
/**
 * Deterministic simulation of the Capital.com "funded account reports $0"
 * glitch, exercised through the REAL getAccountInfo() guard.
 *
 * Unlike the live API (which only glitches in unpredictable bursts), this fakes
 * the Capital HTTP layer so you can watch the fix react identically every run.
 * The real retry/backoff + classification code in ai-trader.ts runs unchanged —
 * only `axios` is replaced.
 *
 * Run:
 *   npm run sim:glitch            # recover from a 2-read glitch  → PROCEEDS
 *   npm run sim:glitch -- 3       # recover from a 3-read glitch  → PROCEEDS
 *   npm run sim:glitch -- 99      # never recovers                → HARD-BLOCKS
 */
const path = require('path');
const Module = require('module');

const ZERO_READS = parseInt(process.argv[2] || '2', 10);
const APP = path.join(__dirname, '..');
const REAL_BALANCE = 19467.59;
let accountCalls = 0;

// ---- Install a fake `axios` into the module cache BEFORE anything loads it. ----
function installFakeAxios() {
  const axiosPath = require.resolve('axios', { paths: [APP] });

  function accountPayload() {
    accountCalls++;
    const glitchy = accountCalls <= ZERO_READS;
    const balance = glitchy
      ? { balance: 0, available: 0, deposit: REAL_BALANCE, profitLoss: -REAL_BALANCE }
      : { balance: REAL_BALANCE, available: REAL_BALANCE, deposit: REAL_BALANCE, profitLoss: 0 };
    return { data: { accounts: [{ accountId: 'SIM', status: 'ENABLED', preferred: true, currency: 'USD', balance }] } };
  }

  function makeClient() {
    return {
      defaults: { baseURL: 'https://demo-api-capital.backend-capital.com/api/v1' },
      get: async (url) => {
        if (String(url).includes('/accounts')) return accountPayload();
        throw new Error(`sim: unexpected GET ${url}`);
      },
      post: async () => ({}),
    };
  }

  const fake = {
    create: () => makeClient(),
    // authenticateWithCapital() does axios.post(`${base}/session`, ...) and reads headers
    post: async () => ({ headers: { 'x-security-token': 'SIM-TOKEN', cst: 'SIM-CST' }, data: {} }),
    get: makeClient().get,
    isAxiosError: () => false,
  };
  fake.default = fake;

  const m = new Module(axiosPath, null);
  m.filename = axiosPath;
  m.loaded = true;
  m.exports = fake;
  require.cache[axiosPath] = m;
}

installFakeAxios();

const { getAccountInfo } = require(path.join(APP, 'dist', 'src', 'api', 'ai-trader', 'services', 'ai-trader.js'));

const fakeStrapi = {
  log: {
    info: () => {},
    warn: (m) => console.error('  warn:  ' + m),
    error: (m) => console.error('  error: ' + m),
    debug: () => {},
  },
  // authenticateWithCapital() -> strapi.db.query('plugin::users-permissions.user').findOne()
  db: {
    query: () => ({
      findOne: async () => ({
        id: 1,
        api_key: 'SIM_KEY',
        api_identifier: 'sim@example.com',
        api_password: 'sim-pass',
      }),
    }),
  },
};

(async () => {
  console.error(`\n=== SIMULATION: ${ZERO_READS} bogus $0 read(s), then the real balance ===\n`);
  const info = await getAccountInfo(fakeStrapi, 1, 'demo');

  console.error('\n--- RESULT ---');
  console.error(`balance           = ${info.balance}`);
  console.error(`deposit           = ${info.deposit}`);
  console.error(`depletedConfirmed = ${info.depletedConfirmed}`);
  console.error(`/accounts reads   = ${accountCalls}`);

  const expectBlock = ZERO_READS >= 99;
  const okBalance = expectBlock ? info.balance === 0 : info.balance === REAL_BALANCE;
  const okFlag = info.depletedConfirmed === expectBlock;
  const pass = okBalance && okFlag;

  console.error(pass
    ? `\n✅ PASS — engine would ${expectBlock ? 'HARD-BLOCK (confirmed empty)' : 'PROCEED (funded)'}`
    : `\n❌ FAIL — expected balance=${expectBlock ? 0 : REAL_BALANCE}, depletedConfirmed=${expectBlock}`);
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });

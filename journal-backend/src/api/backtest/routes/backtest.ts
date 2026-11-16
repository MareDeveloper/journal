/**
 * Backtest Replay rute.
 *
 * `authGuard` je globalno primenjen na /api/* osim javnih ruta, pa su ove rute
 * automatski zaštićene — dostupne svakom registrovanom korisniku, bez dodatnih
 * permisija (feature je namerno otvoren za sve naloge).
 */
export default {
  routes: [
    {
      method: 'GET',
      path: '/backtest/capabilities',
      handler: 'backtest.capabilities',
      config: { policies: [], middlewares: [] },
    },
    {
      method: 'GET',
      path: '/backtest/instruments',
      handler: 'backtest.instruments',
      config: { policies: [], middlewares: [] },
    },
    {
      method: 'GET',
      path: '/backtest/candles',
      handler: 'backtest.candles',
      config: { policies: [], middlewares: [] },
    },
  ],
};
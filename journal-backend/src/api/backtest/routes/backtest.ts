/**
 * backtest routes
 */

export default {
  routes: [
    {
      method: 'GET',
      path: '/backtest/pairs',
      handler: 'backtest.getPairs',
      config: { policies: [] },
    },
    {
      method: 'GET',
      path: '/backtest/result',
      handler: 'backtest.getResult',
      config: { policies: [] },
    },
    {
      method: 'POST',
      path: '/backtest/run',
      handler: 'backtest.run',
      config: { policies: [] },
    },
    {
      method: 'POST',
      path: '/backtest/stop',
      handler: 'backtest.stop',
      config: { policies: [] },
    },
    {
      method: 'GET',
      path: '/backtest/live-status',
      handler: 'backtest.liveStatus',
      config: { policies: [] },
    },
    {
      method: 'POST',
      path: '/backtest/pause-live',
      handler: 'backtest.pauseLive',
      config: { policies: [] },
    },
    {
      method: 'POST',
      path: '/backtest/resume-live',
      handler: 'backtest.resumeLive',
      config: { policies: [] },
    },
  ],
};

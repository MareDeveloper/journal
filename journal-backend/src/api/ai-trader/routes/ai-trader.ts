export default {
  routes: [
    {
      method: 'GET',
      path: '/ai-trader/account-info',
      handler: 'ai-trader.accountInfo',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    {
      method: 'POST',
      path: '/ai-trader/execute',
      handler: 'ai-trader.execute',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    {
      method: 'GET',
      path: '/ai-trader/positions',
      handler: 'ai-trader.positions',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    {
      method: 'POST',
      path: '/ai-trader/close/:positionId',
      handler: 'ai-trader.close',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    {
      method: 'PUT',
      path: '/ai-trader/modify/:positionId',
      handler: 'ai-trader.modify',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    {
      method: 'GET',
      path: '/ai-trader/available-pairs',
      handler: 'ai-trader.availablePairs',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
  ],
};


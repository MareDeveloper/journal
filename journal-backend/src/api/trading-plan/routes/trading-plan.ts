export default {
  routes: [
    {
      method: 'GET',
      path: '/trading-plan/mine',
      handler: 'trading-plan.getMine',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'PUT',
      path: '/trading-plan/mine',
      handler: 'trading-plan.saveMine',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/trading-plan/analyze',
      handler: 'trading-plan.analyze',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/trading-plan/validate-zones',
      handler: 'trading-plan.validateZones',
      config: {
        policies: [],
        middlewares: [],
      },
    },
  ],
};

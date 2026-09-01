export default {
  routes: [
    {
      method: 'GET',
      path: '/user-settings/me',
      handler: 'user-settings.getMe',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'PUT',
      path: '/user-settings/me',
      handler: 'user-settings.updateMe',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    // Owner-only: Get all registered users
    {
      method: 'GET',
      path: '/user-settings/users',
      handler: 'user-settings.getAllUsers',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    // Owner-only: Toggle auto-execute for a user
    {
      method: 'POST',
      path: '/user-settings/toggle-auto-execute',
      handler: 'user-settings.toggleAutoExecute',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    // Owner-only: Toggle AI Trader access for a user
    {
      method: 'POST',
      path: '/user-settings/toggle-ai-trader-access',
      handler: 'user-settings.toggleAiTraderAccess',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    // Owner-only: Toggle Auto-Trade access for a user
    {
      method: 'POST',
      path: '/user-settings/toggle-auto-trade-access',
      handler: 'user-settings.toggleAutoTradeAccess',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    // Owner-only: Toggle Learning Engine access for a user
    {
      method: 'POST',
      path: '/user-settings/toggle-learning-engine-access',
      handler: 'user-settings.toggleLearningEngineAccess',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
  ],
};


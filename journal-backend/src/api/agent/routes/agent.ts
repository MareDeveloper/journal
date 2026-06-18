/**
 * AI Trading Mentor Agent — Routes
 */

export default {
  routes: [
    {
      method: 'POST',
      path: '/agent/analyze',
      handler: 'agent.analyze',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/agent/market-overview',
      handler: 'agent.marketOverview',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/agent/chat-history',
      handler: 'agent.chatHistory',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/agent/save-chat',
      handler: 'agent.saveChat',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/agent/clear-cache',
      handler: 'agent.clearCache',
      config: {
        policies: [],
        middlewares: [],
      },
    },
  ],
};

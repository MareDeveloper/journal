export default {
  routes: [
    {
      method: 'POST',
      path: '/agent/analyze',
      handler: 'agent.analyze',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
      },
    },
    {
      method: 'POST',
      path: '/agent/llm',
      handler: 'agent.callLlm',
      config: {
        policies: [],
        middlewares: ['global::rate-limiter'],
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
    {
      method: 'DELETE',
      path: '/agent/setups',
      handler: 'agent.clearSetups',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/agent/ai-reasoning',
      handler: 'agent.aiReasoning',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/agent/ai-reasoning/save',
      handler: 'agent.saveAiReasoning',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'DELETE',
      path: '/agent/ai-reasoning',
      handler: 'agent.clearAiReasoning',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/agent/engine-logs',
      handler: 'agent.engineLogs',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'DELETE',
      path: '/agent/engine-logs',
      handler: 'agent.clearEngineLogs',
      config: {
        policies: [],
        middlewares: [],
      },
    },
  ],
};

/**
 * AI Monitor Routes
 */

export default {
  routes: [
    {
      method: 'GET',
      path: '/ai-monitor/settings',
      handler: 'ai-monitor.getSettings',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'PUT',
      path: '/ai-monitor/settings',
      handler: 'ai-monitor.updateSettings',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/ai-monitor/alerts',
      handler: 'ai-monitor.getAlerts',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/ai-monitor/alerts/:id',
      handler: 'ai-monitor.updateAlert',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/ai-monitor/clear-all',
      handler: 'ai-monitor.clearAllAlerts',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/ai-monitor/check',
      handler: 'ai-monitor.triggerCheck',
      config: {
        policies: [],
        middlewares: [],
      },
    },
  ],
};

export default {
  routes: [
    {
      method: 'GET',
      path: '/ai-config/me',
      handler: 'ai-config.getConfig',
      config: {
        policies: [],
        middlewares: [],
      },
    },
  ],
};

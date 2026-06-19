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
  ],
};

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
  ],
};

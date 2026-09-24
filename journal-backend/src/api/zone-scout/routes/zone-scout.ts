export default {
  routes: [
    {
      method: 'POST',
      path: '/zone-scout/generate',
      handler: 'zone-scout.generate',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/zone-scout/drafts',
      handler: 'zone-scout.list',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/zone-scout/drafts/:id/decide',
      handler: 'zone-scout.decide',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/zone-scout/status',
      handler: 'zone-scout.status',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/zone-scout/stats',
      handler: 'zone-scout.stats',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/zone-scout/check-retests',
      handler: 'zone-scout.checkRetests',
      config: {
        policies: [],
        middlewares: [],
      },
    },
  ],
};

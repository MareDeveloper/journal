export default {
  routes: [
    {
      // Preseti po trading stilu — source of truth je style-profile.ts, pa UI auto-fill
      // i backend runtime ne mogu da se raziđu. Javno (bez auth) jer nema korisničkih podataka.
      method: 'GET',
      path: '/trading-plan/style-presets',
      handler: 'trading-plan.stylePresets',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/trading-plan/draft-strategy',
      handler: 'trading-plan.draftStrategy',
      config: {
        policies: [],
        middlewares: [],
      },
    },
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
      // One-off repair: uklanja iz `inactiveSessions` samo sesije koje strategijin stil
      // ionako blokira (stari preset ih je upisivao u strategiju).
      method: 'POST',
      path: '/trading-plan/cleanup-sessions',
      handler: 'trading-plan.cleanupSessions',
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

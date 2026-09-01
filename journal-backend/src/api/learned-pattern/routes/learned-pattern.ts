/**
 * learned-pattern routes
 */

export default {
  routes: [
    {
      method: 'GET',
      path: '/learned-pattern/mine',
      handler: 'learned-pattern.getMine',
      config: {
        policies: [],
      },
    },
    {
      method: 'GET',
      path: '/learned-pattern/pending',
      handler: 'learned-pattern.getPending',
      config: {
        policies: [],
      },
    },
    {
      method: 'POST',
      path: '/learned-pattern',
      handler: 'learned-pattern.create',
      config: {
        policies: [],
      },
    },
    {
      method: 'PUT',
      path: '/learned-pattern/:id',
      handler: 'learned-pattern.update',
      config: {
        policies: [],
      },
    },
    {
      method: 'DELETE',
      path: '/learned-pattern/:id',
      handler: 'learned-pattern.delete',
      config: {
        policies: [],
      },
    },
    {
      method: 'DELETE',
      path: '/learned-pattern/reset',
      handler: 'learned-pattern.reset',
      config: {
        policies: [],
      },
    },
    {
      method: 'POST',
      path: '/learned-pattern/refresh',
      handler: 'learned-pattern.refresh',
      config: {
        policies: [],
      },
    },
  ],
};


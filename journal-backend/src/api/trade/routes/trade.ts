export default {
    routes: [
      {
        method: 'GET',
        path: '/trades',
        handler: 'trade.find',
        config: {
          middlewares: ['global::is-owner'],
        },
      },
      {
        method: 'GET',
        path: '/trades/:id',
        handler: 'trade.findOne',
        config: {
          middlewares: ['global::is-owner'],
        },
      },
      {
        method: 'POST',
        path: '/trades',
        handler: 'trade.create',
        config: {},
      },
      {
        method: 'PUT',
        path: '/trades/:id',
        handler: 'trade.update',
        config: {
          middlewares: ['global::is-owner'],
        },
      },
      {
        method: 'DELETE',
        path: '/trades/:id',
        handler: 'trade.delete',
        config: {
          middlewares: ['global::is-owner'],
        },
      },
    ],
  };

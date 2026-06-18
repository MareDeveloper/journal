export default {
    routes: [
      {
        method: 'GET',
        path: '/tags',
        handler: 'tag.find',
        config: {
          middlewares: ['global::is-owner'],
        },
      },
      {
        method: 'GET',
        path: '/tags/:id',
        handler: 'tag.findOne',
        config: {
          middlewares: ['global::is-owner'],
        },
      },
      {
        method: 'POST',
        path: '/tags',
        handler: 'tag.create',
        config: {},
      },
      {
        method: 'PUT',
        path: '/tags/:id',
        handler: 'tag.update',
        config: {
          middlewares: ['global::is-owner'],
        },
      },
      {
        method: 'DELETE',
        path: '/tags/:id',
        handler: 'tag.delete',
        config: {
          middlewares: ['global::is-owner'],
        },
      },
    ],
  };

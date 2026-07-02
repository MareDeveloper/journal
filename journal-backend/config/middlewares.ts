export default [
  'strapi::logger',
  'strapi::errors',
  {
    name: 'strapi::security',
    config: {
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'connect-src': [
            "'self'",
            'https:',
            process.env.ALLOWED_ORIGIN_localhost,
            process.env.ALLOWED_ORIGIN_STABLE,
            process.env.ALLOWED_ORIGIN_ANGULAR,
            process.env.ALLOWED_ORIGIN_PROD,
          ].filter(Boolean),
          'img-src': ["'self'", 'data:', 'blob:', 'https://market-assets.strapi.io'],
          'media-src': ["'self'", 'data:', 'blob:', 'https://market-assets.strapi.io'],
          upgradeInsecureRequests: null,
          'frame-ancestors': ["'none'"],
        },
      },
      xssProtection: '1; mode=block',
      nosniff: true,
      frameguard: { action: 'deny' },
    },
  },
  {
    name: 'strapi::cors',
    config: {
      origin: [
        process.env.ALLOWED_ORIGIN_localhost,
        process.env.ALLOWED_ORIGIN_STABLE,
        process.env.ALLOWED_ORIGIN_ANGULAR,
        process.env.ALLOWED_ORIGIN_PROD,
        'http://localhost:1337',
      ],
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
      headers: ['Content-Type', 'Authorization', 'Origin', 'Accept'],
      keepHeaderOnError: true,
    },
  },
  'strapi::poweredBy',
  'strapi::query',
  'strapi::body',
  'strapi::session',
  'strapi::favicon',
  'strapi::public',
];


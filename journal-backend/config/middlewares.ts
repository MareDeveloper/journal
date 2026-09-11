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
        process.env.ALLOWED_ORIGIN_PROD,
      ],
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
      headers: ['Content-Type', 'Authorization', 'Origin', 'Accept'],
      keepHeaderOnError: true,
    },
  },
  'strapi::poweredBy',
  'strapi::query',
  'strapi::body',
  // Protects Strapi's built-in /auth/* routes (rate limit + captcha + password policy).
  // Must run AFTER strapi::body so the request body is parsed.
  'global::auth-guard',
  'strapi::session',
  'strapi::favicon',
  'strapi::public',
];


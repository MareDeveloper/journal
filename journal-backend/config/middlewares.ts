import { getAllowedOrigins } from './allowed-origins';

// Origins allowed to call this API — shared with the Socket.io server (see
// config/allowed-origins.ts). Add hosts there via ALLOWED_ORIGINS / ALLOWED_ORIGIN_*.
const allowedOrigins = getAllowedOrigins();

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
            ...allowedOrigins,
          ],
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
      origin: allowedOrigins,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
      headers: ['Content-Type', 'Authorization', 'Origin', 'Accept'],
      keepHeaderOnError: true,
      // Cache the preflight result so the browser stops sending an OPTIONS request for
      // every single API call (each one is a full round-trip to the VPS).
      maxAge: 86400,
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


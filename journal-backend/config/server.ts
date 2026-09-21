import cronTasks from './cron-tasks';

export default ({ env }) => ({
  host: env('HOST', '0.0.0.0'),
  port: env.int('PORT', 1337),
  app: {
    keys: env.array('APP_KEYS'),
  },
  // This API runs behind a reverse proxy (the VPS/Nginx, or a platform like Render).
  // `proxy: true` makes Koa trust the X-Forwarded-* headers, so `ctx.request.ip` is the
  // REAL client IP instead of the proxy's — without it the rate limiter counts every
  // visitor as one IP (and absolute URLs/cookies are built with the wrong host).
  proxy: env.bool('PROXY', true),
  // Public URL of this backend (e.g. https://api.trading.markodjokic.com) — used for
  // absolute URLs (admin, emails). Optional: set PUBLIC_URL in .env.
  url: env('PUBLIC_URL', undefined),
  cron: {
    enabled: true,
    tasks: cronTasks,
  },
});

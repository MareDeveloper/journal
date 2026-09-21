/**
 * ALLOWED ORIGINS (CORS + Socket.io)
 *
 * Single source of truth for "who is allowed to talk to this API". Used by the HTTP CORS
 * middleware (`config/middlewares.ts`) AND by the Socket.io server (`src/index.ts`) — those
 * two lists had drifted apart, so a frontend could work over HTTP but fail on the socket
 * (or the other way around).
 *
 * Sources — every one of them is optional and accepts a COMMA-SEPARATED list, so a new
 * frontend/host can be added from the environment alone:
 *   ALLOWED_ORIGINS       general list (preferred for new deployments)
 *   ALLOWED_ORIGIN_PROD   production frontend
 *   ALLOWED_ORIGIN_ANGULAR / _STABLE / _localhost   the other deployments
 *   PUBLIC_BACKEND_URL    this API's own public URL — the Strapi admin panel calls the API
 *                         from that host, so it must be allowed too
 *
 * Entries are trimmed and a TRAILING SLASH is removed: the browser sends
 * `Origin: https://host` with no trailing slash, so a `https://host/` value in .env would
 * silently never match and every request would be rejected as CORS.
 */
export function getAllowedOrigins(): string[] {
  const parse = (value?: string): string[] =>
    String(value || '')
      .split(',')
      .map(origin => origin.trim().replace(/\/+$/, ''))
      .filter(Boolean);

  return Array.from(new Set([
    ...parse(process.env.ALLOWED_ORIGINS),
    ...parse(process.env.ALLOWED_ORIGIN_PROD),
    ...parse(process.env.ALLOWED_ORIGIN_ANGULAR),
    ...parse(process.env.ALLOWED_ORIGIN_STABLE),
    ...parse(process.env.ALLOWED_ORIGIN_localhost),
    ...parse(process.env.PUBLIC_BACKEND_URL),
    // Local development is always allowed (harmless in production: the API still requires
    // a JWT — CORS is not an authentication boundary).
    'http://localhost:4200',
    'http://127.0.0.1:4200',
    'http://localhost:1337',
    'http://127.0.0.1:1337',
  ]));
}

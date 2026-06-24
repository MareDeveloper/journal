/**
 * Rate Limiter Middleware
 *
 * Simple in-memory rate limiter to protect auth endpoints
 * and other sensitive routes from brute-force attacks.
 *
 * In production, consider using a more robust solution like:
 * - nginx rate limiting
 * - Redis-backed rate limiter
 * - Cloudflare / AWS WAF
 */

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const ipMap = new Map<string, RateLimitEntry>();

// Clean up expired entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of ipMap.entries()) {
    if (entry.resetAt <= now) {
      ipMap.delete(key);
    }
  }
}, 5 * 60 * 1000);

export default (config: any, { strapi }: { strapi: any }) => {
  return async (ctx: any, next: any) => {
    // Default: 20 requests per minute per IP
    const maxRequests = config.maxRequests || 20;
    const windowMs = config.windowMs || 60 * 1000; // 1 minute

    const ip = ctx.request.ip || ctx.request.header['x-forwarded-for'] || 'unknown';
    const now = Date.now();

    let entry = ipMap.get(ip);

    if (!entry || entry.resetAt <= now) {
      // First request or window expired — reset
      entry = { count: 0, resetAt: now + windowMs };
      ipMap.set(ip, entry);
    }

    entry.count++;

    // Set rate limit headers
    ctx.set('X-RateLimit-Limit', String(maxRequests));
    ctx.set('X-RateLimit-Remaining', String(Math.max(0, maxRequests - entry.count)));
    ctx.set('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > maxRequests) {
      strapi.log.warn(`[RateLimiter] Blocked excessive requests from ${ip}`);
      return ctx.tooManyRequests('Too many requests. Please slow down.');
    }

    await next();
  };
};

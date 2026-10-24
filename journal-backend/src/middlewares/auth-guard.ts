/**
 * Auth Guard Middleware
 *
 * Protects Strapi's built-in auth routes, which normally have NO protection:
 *   POST /api/auth/local                 (login)
 *   POST /api/auth/local/register        (register)
 *   POST /api/auth/forgot-password       (password reset request)
 *   POST /api/auth/reset-password        (password reset)
 *   POST /api/auth/send-email-confirmation (resend confirmation)
 *
 * It applies, in order:
 *   1. Per-IP rate limiting (brute-force protection).
 *   2. CAPTCHA verification (server-side — never trust the client).
 *   3. Password policy (register / reset) + password-confirmation match.
 *
 * It is a no-op for every other route.
 */

import { verifyCaptcha } from '../services/captcha';
import { validatePassword } from '../services/password-policy';

const PROTECTED = [
  /^\/api\/auth\/local\/?$/,
  /^\/api\/auth\/local\/register\/?$/,
  /^\/api\/auth\/forgot-password\/?$/,
  /^\/api\/auth\/reset-password\/?$/,
  /^\/api\/auth\/send-email-confirmation\/?$/,
];

interface Bucket { count: number; resetAt: number }
const buckets = new Map<string, Bucket>();

setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets.entries()) if (b.resetAt <= now) buckets.delete(k);
}, 5 * 60 * 1000).unref?.();

/**
 * Best-effort client IP for rate limiting.
 *
 * `ctx.request.ip` is the correct value only when the app trusts the proxy
 * (`config/server.ts` sets `proxy: true`, which makes Koa read X-Forwarded-For).
 * When that header is missing — e.g. an nginx location that does NOT forward it —
 * `ctx.request.ip` is the PROXY address (127.0.0.1), and every visitor would share a
 * single bucket: one user's retries would lock out everybody else for 15 minutes.
 *
 * So: prefer a concrete X-Forwarded-For entry, and treat a loopback result as
 * "unknown" rather than letting it merge unrelated clients. A shared `unknown` bucket
 * is still safer than silently throttling the owner by someone else's traffic, so the
 * limit is not applied per-`unknown` (see the guard below).
 */
function resolveClientIp(ctx: any): string {
  const forwarded = ctx.request.header?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    // "client, proxy1, proxy2" — the first entry is the real client.
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  const realIp = ctx.request.header?.['x-real-ip'];
  if (typeof realIp === 'string' && realIp.length > 0) return realIp.trim();

  const raw = ctx.request.ip || '';
  // Loopback / link-local means the request came through a proxy that did not
  // forward the client address — do NOT pool those clients together.
  if (!raw || /^(127\.|::1$|::ffff:127\.|0\.0\.0\.0$)/.test(raw)) return '';
  return raw;
}

export default (config: any, { strapi }: { strapi: any }) => {
  const maxRequests = config?.maxRequests ?? 20;       // per window per IP
  const windowMs = config?.windowMs ?? 15 * 60 * 1000; // 15 minutes

  return async (ctx: any, next: any) => {
    const path = ctx.request.path || '';
    if (ctx.request.method !== 'POST' || !PROTECTED.some((re) => re.test(path))) {
      return next();
    }

    const ip = resolveClientIp(ctx);
    const now = Date.now();

    // Without a trustworthy client IP we cannot attribute the request, so we do NOT
    // rate limit — CAPTCHA + account lockout still protect the endpoint, and pooling
    // everyone under one bucket was locking out legitimate users (one 401 retry storm
    // on mobile consumed the shared allowance).
    const rateLimitable = ip !== '';

    if (rateLimitable) {
      let bucket = buckets.get(ip);
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs };
        buckets.set(ip, bucket);
      }
      bucket.count++;
      ctx.set('X-RateLimit-Limit', String(maxRequests));
      ctx.set('X-RateLimit-Remaining', String(Math.max(0, maxRequests - bucket.count)));
      if (bucket.count > maxRequests) {
        strapi.log.warn(`[AuthGuard] Rate limited ${path} from ${ip}`);
        return ctx.tooManyRequests('Too many attempts. Please try again later.');
      }
    } else {
      strapi.log.debug(
        `[AuthGuard] No client IP for ${path} (proxy did not forward X-Forwarded-For) — ` +
        `skipping the per-IP rate limit for this request.`
      );
    }

    const body = ctx.request.body || {};

    // 2) CAPTCHA (skipped automatically when disabled / no secret configured)
    const captchaToken =
      body.captchaToken || body.recaptchaToken || body['cf-turnstile-response'];
    const cap = await verifyCaptcha(captchaToken, ip);
    if (!cap.ok) {
      // `warn` so the failure is visible in pm2 logs — previously a silent CAPTCHA
      // rejection was indistinguishable from "wrong password" on the client.
      strapi.log.warn(
        `[AuthGuard] CAPTCHA failed for ${path} from ${ip || 'unknown IP'}: ${cap.reason}` +
        ` (token ${captchaToken ? 'present' : 'MISSING'})`
      );
      return ctx.badRequest(`CAPTCHA verification failed${cap.reason ? ` (${cap.reason})` : ''}.`);
    }

    // 3) Password policy + confirmation match (register / reset only)
    if (/register\/?$/.test(path) || /reset-password\/?$/.test(path)) {
      const confirm = body.passwordConfirmation ?? body.confirmPassword;
      if (confirm !== undefined && String(confirm) !== String(body.password ?? '')) {
        return ctx.badRequest('Passwords do not match.');
      }
      const { valid, errors } = validatePassword(body.password, {
        username: body.username,
        email: body.email,
      });
      if (!valid) {
        return ctx.badRequest(errors.join(' '));
      }
    }

    // 4) Strip the fields this middleware owns — they must NEVER reach Strapi's
    // controllers:
    //   a) /auth/local/register rejects any body key not in
    //      alwaysAllowedKeys ∪ register.allowedFields with
    //      "Invalid parameters: <keys>".
    //   b) /auth/forgot-password uses a `.noUnknown()` yup schema, so a stray
    //      captchaToken would 400 there too.
    for (const key of ['captchaToken', 'recaptchaToken', 'cf-turnstile-response']) {
      delete body[key];
    }

    // /auth/reset-password genuinely needs passwordConfirmation (Strapi matches it
    // against `password` itself), so only drop it for register — where step 3 has
    // already verified the match.
    if (/register\/?$/.test(path)) {
      delete body.passwordConfirmation;
      delete body.confirmPassword;
    }

    await next();
  };
};

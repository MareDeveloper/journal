/**
 * CAPTCHA verification — provider-agnostic.
 *
 * Cloudflare Turnstile and Google reCAPTCHA v2/v3 share the same server-side
 * verify contract:
 *   POST <verifyUrl>   secret=<secret>&response=<token>[&remoteip=<ip>]   ->   { success: boolean, ... }
 *
 * So switching providers is a matter of env vars only:
 *   Turnstile:  CAPTCHA_VERIFY_URL=https://challenges.cloudflare.com/turnstile/v0/siteverify
 *   reCAPTCHA:  CAPTCHA_VERIFY_URL=https://www.google.com/recaptcha/api/siteverify
 *
 * When CAPTCHA_ENABLED is false (or no secret is set) verification is skipped,
 * which keeps local development friction-free.
 */

import 'dotenv/config';

const VERIFY_URL = process.env.CAPTCHA_VERIFY_URL
  || 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SECRET = process.env.CAPTCHA_SECRET_KEY || '';

/** Cap on the provider round-trip so a slow/unreachable CAPTCHA API can never
 *  hold an /auth/* request open indefinitely. */
const VERIFY_TIMEOUT_MS = Number(process.env.CAPTCHA_TIMEOUT_MS || 8000);

/** Master switch (env `CAPTCHA_ENABLED=true`). */
export const CAPTCHA_ENABLED = String(process.env.CAPTCHA_ENABLED ?? 'false').toLowerCase() === 'true';

/** Public site key the frontend widget uses. */
export const CAPTCHA_SITE_KEY = process.env.CAPTCHA_SITE_KEY || '';

/** True when captcha is switched on AND a secret is configured. */
export function isCaptchaConfigured(): boolean {
  return CAPTCHA_ENABLED && !!SECRET;
}

/**
 * Verify a captcha token server-side. Never throws.
 * Returns `{ ok: true }` when captcha is disabled (dev / not configured).
 */
export async function verifyCaptcha(
  token: string | undefined,
  remoteIp?: string
): Promise<{ ok: boolean; reason?: string }> {
  if (!isCaptchaConfigured()) return { ok: true, reason: 'captcha disabled' };
  if (!token) return { ok: false, reason: 'missing captcha token' };

  // Fail closed, but never hang: abort the verification round-trip after a timeout.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);

  try {
    const body = new URLSearchParams({ secret: SECRET, response: token });
    if (remoteIp) body.set('remoteip', remoteIp);

    const res = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    const data: any = await res.json().catch(() => ({}));

    if (data?.success === true) return { ok: true };
    const codes = Array.isArray(data?.['error-codes']) ? data['error-codes'].join(',') : 'verification failed';
    return { ok: false, reason: codes };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return { ok: false, reason: `captcha verification timed out after ${VERIFY_TIMEOUT_MS}ms` };
    }
    return { ok: false, reason: `captcha verify error: ${err?.message}` };
  } finally {
    clearTimeout(timer);
  }
}

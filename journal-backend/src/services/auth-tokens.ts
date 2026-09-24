/**
 * Auth token helpers — "Remember me" (refresh tokens) + access tokens.
 *
 * Design:
 *   • Access token  — short-lived JWT (JWT_EXPIRES_IN, default 1d), rolling:
 *                     the client exchanges a refresh token for a fresh one.
 *   • Refresh token — opaque random string, valid REFRESH_TOKEN_EXPIRES_IN
 *                     (default 7d). Only its SHA-256 hash is stored on the user,
 *                     so a DB leak can't be replayed. Rotated on every use.
 *   • token_version — bumped to invalidate issued access tokens (sign-out-all).
 */

import crypto from 'crypto';
import 'dotenv/config';

const ACCESS_EXPIRES = process.env.JWT_EXPIRES_IN || '1d';
const REFRESH_EXPIRES = process.env.REFRESH_TOKEN_EXPIRES_IN || '7d';

/** SHA-256 hex of a token (used to store/compare refresh tokens). */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** Cryptographically-random, URL-safe refresh token. */
export function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('base64url');
}

/** Parse a duration like '7d' | '12h' | '30m' | '3600s' into milliseconds. */
export function parseDurationMs(value: string): number {
  const m = /^(\d+)\s*([smhd])$/i.exec(String(value || '').trim());
  if (!m) return 7 * 24 * 60 * 60 * 1000;
  const n = parseInt(m[1], 10);
  const unit = m[2].toLowerCase();
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return n * mult;
}

/** Absolute expiry for a new refresh token. */
export function refreshExpiryDate(): Date {
  return new Date(Date.now() + parseDurationMs(REFRESH_EXPIRES));
}

export const REFRESH_TOKEN_TTL_MS = parseDurationMs(REFRESH_EXPIRES);

/**
 * Issue a short-lived access JWT for a user.
 * Embeds `tv` (token_version) so tokens can be invalidated server-side.
 */
export async function issueAccessToken(strapi: any, user: any): Promise<string> {
  const jwtService = strapi.plugin('users-permissions').service('jwt');
  return jwtService.issue(
    { id: user.id, tv: user.token_version ?? 0 },
    { expiresIn: ACCESS_EXPIRES }
  );
}

/** Minimal, safe user payload for auth responses. */
export function toSafeUser(user: any) {
  return {
    id: user.id,
    documentId: user.documentId,
    username: user.username,
    email: user.email,
    confirmed: !!user.confirmed,
    blocked: !!user.blocked,
  };
}

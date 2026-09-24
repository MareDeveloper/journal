import {
  generateRefreshToken,
  hashToken,
  issueAccessToken,
  refreshExpiryDate,
  toSafeUser,
} from '../../../services/auth-tokens';

const USER_UID = 'plugin::users-permissions.user';

/** Resolve the numeric user id from ctx.state.user (numeric id or v5 documentId). */
async function resolveNumericId(ctx: any): Promise<number | null> {
  const user = ctx.state?.user;
  if (!user) return null;
  if (typeof user.id === 'number') return user.id;
  if (typeof user.id === 'string' && /^\d+$/.test(user.id)) return parseInt(user.id, 10);
  const byDoc = await strapi.db.query(USER_UID).findOne({ where: { documentId: user.id } });
  return byDoc?.id ?? null;
}

/** Revoke the stored refresh token for a user. */
async function clearRefresh(userId: number): Promise<void> {
  await strapi.db.query(USER_UID).update({
    where: { id: userId },
    data: { refresh_token_hash: null, refresh_token_expires_at: null },
  });
}

export default {
  /** POST /auth-ext/remember — issue a refresh token ("Remember me", N days). */
  async remember(ctx) {
    const userId = await resolveNumericId(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in');

    const token = generateRefreshToken();
    const expiresAt = refreshExpiryDate();

    await strapi.db.query(USER_UID).update({
      where: { id: userId },
      data: { refresh_token_hash: hashToken(token), refresh_token_expires_at: expiresAt },
    });

    strapi.log.info(`[AuthExt] Remember-me enabled for user ${userId} (expires ${expiresAt.toISOString()})`);
    return { data: { refreshToken: token, expiresAt } };
  },

  /** POST /auth-ext/refresh — exchange a refresh token for a new access token (rolling). */
  async refresh(ctx) {
    const { refreshToken } = ctx.request.body || {};
    if (!refreshToken || typeof refreshToken !== 'string') {
      return ctx.badRequest('refreshToken is required');
    }

    const user = await strapi.db.query(USER_UID).findOne({
      where: { refresh_token_hash: hashToken(refreshToken) },
    });
    if (!user) return ctx.unauthorized('Invalid or expired session');

    if (!user.refresh_token_expires_at || new Date(user.refresh_token_expires_at).getTime() < Date.now()) {
      await clearRefresh(user.id);
      return ctx.unauthorized('Session expired');
    }

    if (user.blocked) {
      await clearRefresh(user.id);
      return ctx.unauthorized('Account is blocked');
    }

    // Rotate on every use (replay protection — the old token stops working).
    const newToken = generateRefreshToken();
    const expiresAt = refreshExpiryDate();
    await strapi.db.query(USER_UID).update({
      where: { id: user.id },
      data: { refresh_token_hash: hashToken(newToken), refresh_token_expires_at: expiresAt },
    });

    const jwt = await issueAccessToken(strapi, user);
    return { data: { jwt, refreshToken: newToken, expiresAt, user: toSafeUser(user) } };
  },

  /** POST /auth-ext/logout — revoke the supplied refresh token (best-effort). */
  async logout(ctx) {
    const { refreshToken } = ctx.request.body || {};
    if (refreshToken && typeof refreshToken === 'string') {
      const user = await strapi.db.query(USER_UID).findOne({
        where: { refresh_token_hash: hashToken(refreshToken) },
      });
      if (user) await clearRefresh(user.id);
    }
    return { data: { ok: true } };
  },

  /** POST /auth-ext/sign-out-all — invalidate EVERY session for the user. */
  async signOutAll(ctx) {
    const userId = await resolveNumericId(ctx);
    if (!userId) return ctx.unauthorized('You must be logged in');

    const user = await strapi.db.query(USER_UID).findOne({ where: { id: userId } });
    const nextVersion = (user?.token_version ?? 0) + 1;

    await strapi.db.query(USER_UID).update({
      where: { id: userId },
      data: {
        token_version: nextVersion,
        refresh_token_hash: null,
        refresh_token_expires_at: null,
      },
    });

    strapi.log.info(`[AuthExt] Signed out ALL sessions for user ${userId} (token_version → ${nextVersion})`);
    return { data: { ok: true, tokenVersion: nextVersion } };
  },
};

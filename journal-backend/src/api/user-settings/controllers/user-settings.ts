import { encrypt } from '../../../utils/encryption';

export default {
  async getMe(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      let numericId: number;

      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
        populate: ['role'],
      });

      if (!dbUser) {
        return ctx.notFound('User not found');
      }

      // Remove sensitive fields before returning
      const { api_key, api_identifier, api_password, ai_api_key, password, resetPasswordToken, confirmationToken, ...safeUser } = dbUser;

      // Check if user is the app owner
      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      const isOwner = ownerEmail ? dbUser.email === ownerEmail : false;

      return {
        ...safeUser,
        hasApiKey: !!dbUser.ai_api_key,
        hasAiApiKey: !!dbUser.ai_api_key,
        isOwner,
        role: dbUser.role ? {
          id: dbUser.role.id,
          name: dbUser.role.name,
          type: dbUser.role.type,
        } : null,
      };
    } catch (error) {
      strapi.log.error('Failed to get user profile:', error);
      return ctx.badRequest(error.message);
    }
  },

  async updateMe(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { trading_provider, api_key, api_identifier, api_password, account_type, ai_provider, ai_api_key, ai_trader_risk_percent, ai_trader_max_daily_trades, ai_trader_environment } = ctx.request.body;

    // Only allow updating specific fields
    const updateData: any = {};
    if (trading_provider !== undefined) updateData.trading_provider = trading_provider;
    if (api_key !== undefined) updateData.api_key = api_key;
    if (api_identifier !== undefined) updateData.api_identifier = api_identifier;
    if (api_password !== undefined) updateData.api_password = api_password;
    if (account_type !== undefined) updateData.account_type = account_type;
    if (ai_provider !== undefined) updateData.ai_provider = ai_provider;
    if (ai_api_key !== undefined) updateData.ai_api_key = ai_api_key;
    if (ai_trader_risk_percent !== undefined) updateData.ai_trader_risk_percent = ai_trader_risk_percent;
    if (ai_trader_max_daily_trades !== undefined) updateData.ai_trader_max_daily_trades = ai_trader_max_daily_trades;
    if (ai_trader_environment !== undefined) updateData.ai_trader_environment = ai_trader_environment;

    if (Object.keys(updateData).length === 0) {
      return ctx.badRequest('No valid fields to update');
    }

    // ======================================
    // PROTECT AI SETTINGS — only the app owner (email from .env) can update AI fields
    // ======================================
    const hasOwnerUpdate = ai_provider !== undefined || ai_api_key !== undefined || ai_trader_risk_percent !== undefined || ai_trader_max_daily_trades !== undefined || ai_trader_environment !== undefined;
    if (hasOwnerUpdate) {
      // Resolve numeric ID to check the user's email
      let idForCheck: number;
      if (typeof user.id === 'number') {
        idForCheck = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        idForCheck = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        idForCheck = userByDocId.id;
      }

      const dbUserCheck = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: idForCheck }
      });

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      const isOwner = ownerEmail ? dbUserCheck?.email === ownerEmail : false;

      if (!isOwner) {
        return ctx.forbidden('Only the app owner can update AI settings');
      }
    }

    // Encrypt sensitive fields manually since strapi.db.query() bypasses lifecycle hooks
    const shouldEncrypt = (val: any) => val && typeof val === 'string' && !val.includes(':');
    if (shouldEncrypt(updateData.api_key)) updateData.api_key = encrypt(updateData.api_key);
    if (shouldEncrypt(updateData.api_identifier)) updateData.api_identifier = encrypt(updateData.api_identifier);
    if (shouldEncrypt(updateData.api_password)) updateData.api_password = encrypt(updateData.api_password);
    if (shouldEncrypt(updateData.ai_api_key)) updateData.ai_api_key = encrypt(updateData.ai_api_key);

    try {
      // Resolve numeric ID from user context
      // ctx.state.user.id may be numeric or documentId (UUID)
      let numericId: number;

      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        // It's a documentId (UUID) - resolve numeric ID
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      // Use db.query directly to avoid Strapi v5 draft/publish issues with entityService
      const updated = await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: updateData,
      });

      if (!updated) {
        return ctx.notFound('User not found');
      }

      return {
        ok: true,
        message: 'Profile updated successfully',
      };
    } catch (error) {
      strapi.log.error('Failed to update user profile:', error);
      return ctx.badRequest(error.message);
    }
  },
};


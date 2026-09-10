import { encrypt } from '../../../utils/encryption';
import { isNewsProviderConfigured } from '../../../services/news-filter';

/**
 * Normalize an incoming `news_guard_events` value (array | JSON-encoded array |
 * comma-separated string) into an uppercase string array. Never throws.
 */
function normalizeEventList(raw: any): string[] {
  if (raw === null || raw === undefined) return [];
  let list: any[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      list = Array.isArray(parsed) ? parsed : String(parsed).split(',');
    } catch {
      // Not JSON → treat as a comma-separated list.
      list = trimmed.split(',');
    }
  }
  return list.map((e) => String(e).trim().toUpperCase()).filter(Boolean);
}

/**
 * Helper: fetch all users and return safe data
 */
async function fetchAndReturnAllUsers(ctx) {
  const allUsers = await strapi.db.query('plugin::users-permissions.user').findMany({
    orderBy: { createdAt: 'asc' },
  });

  const safeUsers = allUsers.map(u => ({
    id: u.id,
    documentId: u.documentId,
    username: u.username,
    email: u.email,
    confirmed: u.confirmed,
    blocked: u.blocked,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  }));

  return { data: safeUsers };
}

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

      // Check if user has AI Trader access (i owner mora biti u listi)
      let hasAiTraderAccess = false;
      if (ownerEmail) {
        try {
          const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
            where: { email: ownerEmail },
          });
          if (ownerUser) {
            const rawAccess = ownerUser.ai_trader_access_users;
            const accessUsers: number[] = Array.isArray(rawAccess) ? rawAccess : [];
            hasAiTraderAccess = accessUsers.includes(numericId);
          }
        } catch (e) {
          // Default to false on error
        }
      }

      // Check if user has Auto-Trade access (i owner mora biti u listi)
      let hasAutoTradeAccess = false;
      if (ownerEmail) {
        try {
          const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
            where: { email: ownerEmail },
          });
          if (ownerUser) {
            const rawAccess = ownerUser.ai_auto_trade_users;
            const accessUsers: number[] = Array.isArray(rawAccess) ? rawAccess : [];
            hasAutoTradeAccess = accessUsers.includes(numericId);
          }
        } catch (e) {
          // Default to false on error
        }
      }

      // Check if user has Learning Engine features access (i owner mora biti u listi)
      let hasLearningAccess = false;
      if (ownerEmail) {
        try {
          const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
            where: { email: ownerEmail },
          });
          if (ownerUser) {
            const rawAccess = ownerUser.ai_learning_users;
            const accessUsers: number[] = Array.isArray(rawAccess) ? rawAccess : [];
            hasLearningAccess = accessUsers.includes(numericId);
          }
        } catch (e) {
          // Default to false on error
        }
      }

      return {
        ...safeUser,
        hasApiKey: !!dbUser.ai_api_key,
        hasAiApiKey: !!dbUser.ai_api_key,
        hasCapitalCredentials: dbUser.trading_provider === 'Capital' && !!dbUser.api_key && !!dbUser.api_identifier && !!dbUser.api_password,
        /** Whether the server has a news provider key configured (News Guard can only work if true). */
        newsGuardConfigured: isNewsProviderConfigured(),
        isOwner,
        hasAiTraderAccess,
        hasAutoTradeAccess,
        hasLearningAccess,
        validated_entry_mode: !!dbUser.validated_entry_mode,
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

    const { trading_provider, api_key, api_identifier, api_password, account_type, ai_provider, ai_api_key, ai_trader_risk_percent, ai_trader_max_daily_trades, ai_trader_environment, ai_monitor_auto_execute, auto_trade_runs_logged_out, partial_tp_default, news_guard_enabled, news_guard_events, validated_entry_mode } = ctx.request.body;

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
    if (ai_monitor_auto_execute !== undefined) updateData.ai_monitor_auto_execute = ai_monitor_auto_execute;
    if (auto_trade_runs_logged_out !== undefined) updateData.auto_trade_runs_logged_out = auto_trade_runs_logged_out;
    if (partial_tp_default !== undefined) updateData.partial_tp_default = !!partial_tp_default;
    if (news_guard_enabled !== undefined) updateData.news_guard_enabled = !!news_guard_enabled;
    if (news_guard_events !== undefined) {
      // Accept an array, a JSON-encoded array, or a comma-separated string.
      updateData.news_guard_events = normalizeEventList(news_guard_events);
    }
    if (validated_entry_mode !== undefined) updateData.validated_entry_mode = !!validated_entry_mode;

    if (Object.keys(updateData).length === 0) {
      return ctx.badRequest('No valid fields to update');
    }

    // ======================================
    // PROTECT AI SETTINGS — only the app owner (email from .env) can update AI fields
    // ai_trader_risk_percent, ai_trader_max_daily_trades, ai_trader_environment, and
    // ai_monitor_auto_execute are Trading Settings (not AI Settings) — any user can update them.
    // Only ai_provider and ai_api_key require owner permission.
    // ======================================
    const hasOwnerOnlyUpdate = ai_provider !== undefined || ai_api_key !== undefined;
    if (hasOwnerOnlyUpdate) {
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

      // Ako je ai_monitor_auto_execute promenjen, osveži zone u Price Engine-u
      // da novi autoExecute setting odmah stupi na snagu
      if (ai_monitor_auto_execute !== undefined) {
        const priceEngine = (strapi as any).priceEngine;
        if (priceEngine && typeof priceEngine.refreshUserZones === 'function') {
          try {
            await priceEngine.refreshUserZones(strapi, numericId);
            strapi.log.info(`[UserSettings] Refreshed Price Engine zones for user ${numericId} after autoExecute toggle`);
          } catch (e: any) {
            strapi.log.warn(`[UserSettings] Could not refresh Price Engine zones: ${e.message}`);
          }
        }
      }

      // Ako je auto_trade_runs_logged_out promenjen, osveži auto-trader konfiguracije
      // da nova podešavanja "radi dok sam izlogovan" odmah stupe na snagu
      if (auto_trade_runs_logged_out !== undefined) {
        try {
          const { getAutoTrader } = require('../../../services/auto-trader');
          const autoTrader = getAutoTrader();
          if (autoTrader && typeof autoTrader.refresh === 'function') {
            await autoTrader.refresh();
            strapi.log.info(`[UserSettings] Refreshed Auto-Trader configs after "run while logged out" toggle for user ${numericId}`);
          }
        } catch (e: any) {
          strapi.log.warn(`[UserSettings] Could not refresh Auto-Trader configs: ${e.message}`);
        }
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

  /**
   * GET /user-settings/users
   * Returns all registered users (only for the app owner).
   * Used by the AI Settings page to let the owner manage auto-execute permissions.
   */
  async getAllUsers(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const ownerEmail = process.env.JOURNAL_USER_EMAIL;
    if (!ownerEmail) {
      return ctx.internalServerError('Owner email not configured');
    }

    // Use ctx.state.user.email directly if available (Strapi v5 includes it)
    if (user.email && user.email === ownerEmail) {
      return await fetchAndReturnAllUsers(ctx);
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
        if (!userByDocId) return ctx.notFound('User not found');
        if (userByDocId.email === ownerEmail) {
          return await fetchAndReturnAllUsers(ctx);
        }
        return ctx.forbidden('Only the app owner can access this resource');
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });

      if (!dbUser) {
        return ctx.notFound('User not found');
      }

      if (dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can access this resource');
      }

      return await fetchAndReturnAllUsers(ctx);
    } catch (error) {
      strapi.log.error('Failed to get all users:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /user-settings/toggle-auto-execute
   * Toggle a user's auto-execute permission.
   * Body: { userId: number, allow: boolean }
   * The owner's user record stores an array of user IDs that are allowed
   * to have their AI Monitor alerts auto-executed.
   */
  async toggleAutoExecute(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { userId: targetUserId, allow } = ctx.request.body;

    if (!targetUserId || allow === undefined) {
      return ctx.badRequest('Missing required fields: userId, allow');
    }

    try {
      // Resolve requester's numeric ID
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) return ctx.notFound('User not found');
        numericId = userByDocId.id;
      }

      // Only the app owner can toggle auto-execute
      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });

      if (!dbUser) {
        return ctx.notFound('Authenticated user not found');
      }

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      if (!ownerEmail || dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can manage auto-execute permissions');
      }

      // Read current auto-execute users list (stored on the owner's record)
      // JSON polja mogu doci kao string (neparsirani JSON) iz baze
      const rawAllowed = dbUser.ai_monitor_auto_execute_users;
      const allowedUsers: number[] = Array.isArray(rawAllowed) ? rawAllowed : [];

      const targetId = Number(targetUserId);

      let updatedList: number[];
      if (allow) {
        // Add user ID to the list
        if (!allowedUsers.includes(targetId)) {
          updatedList = [...allowedUsers, targetId];
        } else {
          updatedList = allowedUsers;
        }
      } else {
        // Remove user ID from the list
        updatedList = allowedUsers.filter(id => id !== targetId);
      }

      // Update the owner's record
      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { ai_monitor_auto_execute_users: updatedList },
      });

      strapi.log.info(`[UserSettings] Auto-execute ${allow ? 'enabled' : 'disabled'} for user ${targetUserId} by owner (${ownerEmail})`);

      return {
        ok: true,
        allowedUsers: updatedList,
      };
    } catch (error) {
      strapi.log.error('Failed to toggle auto-execute:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /user-settings/toggle-ai-trader-access
   * Toggle AI Trader page access for a user.
   * Body: { userId: number, allow: boolean }
   * The owner's user record stores an array of user IDs that are allowed
   * to access the AI Trader page.
   */
  async toggleAiTraderAccess(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { userId: targetUserId, allow } = ctx.request.body;

    if (!targetUserId || allow === undefined) {
      return ctx.badRequest('Missing required fields: userId, allow');
    }

    try {
      let numericId;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^[0-9]+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) return ctx.notFound('User not found');
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });

      if (!dbUser) {
        return ctx.notFound('Authenticated user not found');
      }

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      if (!ownerEmail || dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can manage AI Trader access');
      }

      // JSON polja mogu doci kao string (neparsirani JSON) iz baze
      const rawAccess = dbUser.ai_trader_access_users;
      const accessUsers: number[] = Array.isArray(rawAccess) ? rawAccess : [];

      const targetId = Number(targetUserId);

      let updatedList;
      if (allow) {
        if (!accessUsers.includes(targetId)) {
          updatedList = [...accessUsers, targetId];
        } else {
          updatedList = accessUsers;
        }
      } else {
        updatedList = accessUsers.filter(id => id !== targetId);
      }

      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { ai_trader_access_users: updatedList },
      });

      strapi.log.info('[UserSettings] AI Trader access ' + (allow ? 'granted' : 'revoked') + ' for user ' + targetUserId + ' by owner (' + ownerEmail + ')');

      return {
        ok: true,
        accessUsers: updatedList,
      };
    } catch (error) {
      strapi.log.error('Failed to toggle AI Trader access:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /user-settings/toggle-auto-trade-access
   * Toggle Auto-Trade approved permission for a user.
   * Body: { userId: number, allow: boolean }
   * The owner's user record stores an array of user IDs that are allowed
   * to enable auto-trade on their strategies.
   */
  async toggleAutoTradeAccess(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { userId: targetUserId, allow } = ctx.request.body;

    if (!targetUserId || allow === undefined) {
      return ctx.badRequest('Missing required fields: userId, allow');
    }

    try {
      let numericId;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^[0-9]+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) return ctx.notFound('User not found');
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });

      if (!dbUser) {
        return ctx.notFound('Authenticated user not found');
      }

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      if (!ownerEmail || dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can manage Auto-Trade access');
      }

      const rawAccess = dbUser.ai_auto_trade_users;
      const accessUsers: number[] = Array.isArray(rawAccess) ? rawAccess : [];

      const targetId = Number(targetUserId);

      let updatedList;
      if (allow) {
        if (!accessUsers.includes(targetId)) {
          updatedList = [...accessUsers, targetId];
        } else {
          updatedList = accessUsers;
        }
      } else {
        updatedList = accessUsers.filter(id => id !== targetId);
      }

      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { ai_auto_trade_users: updatedList },
      });

      strapi.log.info('[UserSettings] Auto-Trade access ' + (allow ? 'granted' : 'revoked') + ' for user ' + targetUserId + ' by owner (' + ownerEmail + ')');

      return {
        ok: true,
        autoTradeUsers: updatedList,
      };
    } catch (error) {
      strapi.log.error('Failed to toggle Auto-Trade access:', error);
      return ctx.badRequest(error.message);
    }
  },

  /** Owner-only: grant/revoke a user's access to the Learning Engine features. */
  async toggleLearningEngineAccess(ctx) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const { userId: targetUserId, allow } = ctx.request.body;
    if (!targetUserId || allow === undefined) {
      return ctx.badRequest('Missing required fields: userId, allow');
    }

    try {
      let numericId;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^[0-9]+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id },
        });
        if (!userByDocId) return ctx.notFound('User not found');
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });
      if (!dbUser) return ctx.notFound('Authenticated user not found');

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      strapi.log.info(
        `[UserSettings] Learning toggle DEBUG: ctxUser.id=${typeof user.id === 'string' ? user.id : JSON.stringify(user.id)}, numericId=${numericId}, targetUserId=${targetUserId}, dbUser.email=${dbUser.email}, ownerEmail=${ownerEmail}, isOwner=${dbUser.email === ownerEmail}`
      );
      if (!ownerEmail || dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can manage Learning Engine access');
      }

      const rawAccess = dbUser.ai_learning_users;
      const accessUsers: number[] = Array.isArray(rawAccess) ? rawAccess : [];
      const targetId = Number(targetUserId);

      let updatedList;
      if (allow) {
        updatedList = accessUsers.includes(targetId) ? accessUsers : [...accessUsers, targetId];
      } else {
        updatedList = accessUsers.filter((id: number) => id !== targetId);
      }

      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { ai_learning_users: updatedList },
      });

      strapi.log.info(
        '[UserSettings] Learning Engine access ' + (allow ? 'granted' : 'revoked') +
        ' for user ' + targetUserId + ' by owner (' + ownerEmail + ')'
      );

      return { ok: true, learningUsers: updatedList };
    } catch (error) {
      strapi.log.error('Failed to toggle Learning Engine access:', error);
      return ctx.badRequest(error.message);
    }
  },
};


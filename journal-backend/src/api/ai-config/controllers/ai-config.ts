import { decrypt } from '../../../utils/encryption';

export default {
  async getConfig(ctx) {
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
        populate: ['role']
      });

      if (!dbUser) {
        return ctx.notFound('User not found');
      }

      let decryptedApiKey = '';
      if (dbUser.ai_api_key) {
        try {
          decryptedApiKey = decrypt(dbUser.ai_api_key);
        } catch (e) {
          // Ako dekripcija ne uspe, mozda nije enkriptovano
          decryptedApiKey = dbUser.ai_api_key;
        }
      }

      // Get user role info
      const role = dbUser.role || await strapi.db.query('plugin::users-permissions.role').findOne({
        where: { id: dbUser.role }
      });

      // Check if user is the app owner by comparing email with env variable
      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      const isOwner = ownerEmail ? dbUser.email === ownerEmail : false;

      return {
        provider: dbUser.ai_provider || 'gemini',
        apiKey: decryptedApiKey,
        hasApiKey: !!dbUser.ai_api_key,
        isOwner,
        role: role ? {
          id: role.id,
          name: role.name,
          type: role.type,
        } : null
      };
    } catch (error) {
      strapi.log.error('Failed to get AI config:', error);
      return ctx.badRequest(error.message);
    }
  }
};

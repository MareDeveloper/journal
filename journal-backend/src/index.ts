import type { Core } from '@strapi/strapi';
import { encrypt } from './utils/encryption';


export default {
  /**
   * An asynchronous register function that runs before
   * your application is initialized.
   *
   * This gives you an opportunity to extend code.
   */
  register({ strapi }: { strapi: Core.Strapi }) {},

  /**
   * An asynchronous bootstrap function that runs before
   * your application gets started.
   *
   * This gives you an opportunity to set up your data model,
   * run jobs, or perform some special logic.
   */
  async bootstrap({ strapi }: { strapi: Core.Strapi }) {
    
    // Subscribe to User Lifecycle Hooks for Encryption
    strapi.db.lifecycles.subscribe({
      models: ['plugin::users-permissions.user'],
      
      async beforeCreate(event) {
        const { data } = event.params;
        if (data.api_key) data.api_key = encrypt(data.api_key);
        if (data.api_identifier) data.api_identifier = encrypt(data.api_identifier);
        if (data.api_password) data.api_password = encrypt(data.api_password);
        if (data.ai_api_key) data.ai_api_key = encrypt(data.ai_api_key);
      },

      async beforeUpdate(event) {
        const { data } = event.params;
        
        // Only encrypt if it's not already encrypted (contains ':')
        const shouldEncrypt = (val: any) => val && typeof val === 'string' && !val.includes(':');

        if (shouldEncrypt(data.api_key)) data.api_key = encrypt(data.api_key);
        if (shouldEncrypt(data.api_identifier)) data.api_identifier = encrypt(data.api_identifier);
        if (shouldEncrypt(data.api_password)) data.api_password = encrypt(data.api_password);
        if (shouldEncrypt(data.ai_api_key)) data.ai_api_key = encrypt(data.ai_api_key);
      },
    });

    // ===============================================================
    // STEP 1: Ensure 'authenticated' role (regular users) exists
    // ===============================================================
    let authenticatedRole = await strapi.db.query('plugin::users-permissions.role').findOne({
      where: { type: 'authenticated' },
    });

    if (!authenticatedRole) {
      strapi.log.info('👤 Creating authenticated role...');
      authenticatedRole = await strapi.db.query('plugin::users-permissions.role').create({
        data: {
          name: 'Authenticated',
          type: 'authenticated',
          description: 'Default role for regular users.',
        },
      });
      strapi.log.info('✅ Authenticated role created.');
    }

    // Rename authenticated role to "User" for clarity
    if (authenticatedRole && authenticatedRole.name === 'Authenticated') {
      await strapi.db.query('plugin::users-permissions.role').update({
        where: { id: authenticatedRole.id },
        data: { name: 'User', description: 'Regular user with standard permissions.' },
      });
      strapi.log.info('✏️ Renamed "Authenticated" role to "User".');
    }

    // ===============================================================
    // STEP 2: Grant permissions to authenticated (User) role
    // ===============================================================
    if (authenticatedRole) {
      const permissionsToGrant = [
        // Users-permissions
        'plugin::users-permissions.user.find',
        'plugin::users-permissions.user.findOne',
        'plugin::users-permissions.user.me',
        // Custom API (trying multiple possible formats for Strapi v5)
        'api::user-settings.user-settings.updateMe',
        'api::user-settings.user-settings.update-me',
        'api::user-settings.user-settings.getMe',
        'api::user-settings.user-settings.get-me',
        // AI Config (regular users can read their own config)
        'api::ai-config.ai-config.getConfig',
        'api::ai-config.ai-config.get-config',
        // Agent AI Mentor
        'api::agent.agent.analyze',
        'api::agent.agent.market-overview',
        'api::agent.agent.marketOverview',
        'api::agent.agent.chat-history',
        'api::agent.agent.chatHistory',
        'api::agent.agent.save-chat',
        'api::agent.agent.saveChat',
        'api::agent.agent.clear-cache',
        'api::agent.agent.clearCache',
        // Tag API
        'api::tag.tag.create',
        'api::tag.tag.find',
        'api::tag.tag.findOne',
        'api::tag.tag.update',
        'api::tag.tag.delete',
        'api::trading-plan.trading-plan.getMine',
        'api::trading-plan.trading-plan.get-mine',
        'api::trading-plan.trading-plan.saveMine',
        'api::trading-plan.trading-plan.save-mine',
        'api::trading-plan.trading-plan.analyze',
      ];

      for (const action of permissionsToGrant) {
        try {
          const permission = await strapi.db.query('plugin::users-permissions.permission').findOne({
            where: { role: authenticatedRole.id, action },
          });

          if (!permission) {
            strapi.log.info(`👤 Granting "${action}" permission to User role...`);
            await strapi.db.query('plugin::users-permissions.permission').create({
              data: { action, role: authenticatedRole.id },
            });
          }
        } catch (e) {
          strapi.log.warn(`Could not grant permission "${action}": ${e.message}`);
        }
      }
    }

    // ===============================================================
    // STEP 3: Create or update the user (markodjdev@gmail.com)
    // ===============================================================
    const email = process.env.JOURNAL_USER_EMAIL;
    const password = process.env.JOURNAL_USER_PASSWORD;
    const username = process.env.JOURNAL_USER_NAME;

    if(!email || !password) {
      strapi.log.warn('⚠️ JOURNAL_USER_EMAIL or JOURNAL_USER_PASSWORD not set in .env. Skipping auto-user creation.');
      return;
    }

    let defaultUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email }
    });

    if(!defaultUser) {
      strapi.log.info(`👤 Creating default journal user: ${username}`);

      const role = authenticatedRole || await strapi.db.query('plugin::users-permissions.role').findOne({
        where: { type: 'authenticated' }
      });

      if(!role) {
        strapi.log.error('❌ Authenticated role not found. Cannot create user.');
        return;
      }

      try {
        defaultUser = await strapi.plugin('users-permissions').service('user').add({
          username,
          email,
          password,
          role: role.id,
          confirmed: true,
          provider: 'local'
        });
        strapi.log.info('✅ Journal user created successfully.');
      }catch(error) {
        strapi.log.error('❌ Failed to create journal user:', error);
      }
    } else {
      strapi.log.info('ℹ️ Journal user already exists. Skipping creation.');
    }

    // Backfill owner for existing trades that don't have one
    if (defaultUser) {
      try {
        const unownedTradesCount = await strapi.db.query('api::trade.trade').count({
          where: { owner: { id: { $null: true } } }
        });

        if (unownedTradesCount > 0) {
          strapi.log.info(`🔄 Backfilling owner for ${unownedTradesCount} unowned trades...`);
          await strapi.db.query('api::trade.trade').updateMany({
            where: { owner: { id: { $null: true } } },
            data: { owner: defaultUser.id }
          });
          strapi.log.info('✅ Trade owner backfill completed.');
        }
      } catch (error) {
        strapi.log.error('❌ Failed to backfill trade owners:', error);
      }
    }

  },
};

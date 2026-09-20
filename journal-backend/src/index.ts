import type { Core } from '@strapi/strapi';
import { encrypt } from './utils/encryption';
import { getAllowedOrigins } from '../config/allowed-origins';

/**
 * Lazy import za Socket.io — instalira se kao dependency, ali import-ujemo ga
 * dinamički da ne bi blokirao start Strapi-ja ako nije instaliran.
 */
async function initSocketIO(strapi: any): Promise<void> {
  try {
    const { Server: SocketIOServer } = require('socket.io');
    const { SessionTracker } = require('./services/session-tracker');

    // Pokušaj da dobiješ pristup HTTP serveru
    const httpServer = (strapi as any).server?.app?.server ||
                       (strapi as any).server?.httpServer ||
                       null;

    if (!httpServer) {
      strapi.log.warn('[Socket.io] HTTP server not available yet. Available keys: ' + Object.keys(strapi.server || {}).join(', '));
      // Pokušaj ponovo posle 3 sekunde
      setTimeout(() => initSocketIO(strapi), 3000);
      return;
    }

    // Ista lista dozvoljenih origin-a kao za HTTP API (CORS middleware) — do sada su se
    // dve liste razlikovale, pa je frontend mogao da radi preko HTTP-a a da mu socket pukne.
    const allowedOrigins = getAllowedOrigins();

    const io = new SocketIOServer(httpServer, {
      cors: {
        origin: allowedOrigins,
        methods: ['GET', 'POST'],
        credentials: true,
      },
      // Eksplicitno dozvoljavamo WebSocket transport (uz polling kao fallback).
      // Frontend je ranije forsisao isključivo polling, što je generisalo ogroman
      // broj HTTP zahteva. Server podrazumevano podržava i WS; ovo samo pojašnjava
      // nameru i osigurava da upgrade iz polling->websocket radi i dalje podržava
      // heartbeat-e i događaje bez dodatnih HTTP zahteva.
      transports: ['websocket', 'polling'],
      allowUpgrades: true,
      pingInterval: 25000,
      pingTimeout: 20000,
    });

    (strapi as any).io = io;
    strapi.log.info('🚀 Socket.io server initialized on Strapi HTTP server');

    // Mapa: socketId -> Set<userId> da znamo koji useri su na kom socket-u
    const socketUserMap = new Map<string, Set<number>>();

    io.on('connection', (socket: any) => {
      const usersForSocket = new Set<number>();
      socketUserMap.set(socket.id, usersForSocket);
      strapi.log.info(`🔌 Client connected: ${socket.id}`);

      // Obeleži aktivnost na svaki Socket.io događaj (polling heartbeat)
      // Ovo omogućava SessionTracker-u da zna da je frontend aktivan
      // čak i kad sesija izgleda neaktivna između heartbeat-ova
      socket.on('activity', () => {
        SessionTracker.onActivity();
      });
      // Socket.io polling automatski šalje ping; koristimo ga za aktivnost
      socket.conn.on('packet', (packet: any) => {
        if (packet.type === 'pong') {
          SessionTracker.onActivity();
        }
      });

      socket.on('join-user', (userId: number) => {
        socket.join(`user:${userId}`);
        usersForSocket.add(userId);
        SessionTracker.onUserConnected(userId);
        SessionTracker.onActivity();
        strapi.log.info(`📋 Socket ${socket.id} joined room user:${userId} [total active: ${SessionTracker.getActiveCount()}]`);
      });

      socket.on('disconnect', () => {
        for (const uid of usersForSocket) {
          SessionTracker.onUserDisconnected(uid);
        }
        socketUserMap.delete(socket.id);
        strapi.log.info(`🔌 Client disconnected: ${socket.id} [total active: ${SessionTracker.getActiveCount()}]`);
      });
    });
  } catch (err: any) {
    strapi.log.warn(`[Socket.io] Could not initialize: ${err.message}. Install with: npm install socket.io`);
  }
}

/**
 * Lazy import za Price Engine — inicijalizuje se nakon što je baza spremna.
 */
async function initPriceEngine(strapi: any): Promise<void> {
  try {
    const { initializePriceEngine } = require('./services/price-engine');
    await initializePriceEngine(strapi);
    strapi.log.info('📊 Price Engine initialized — monitoring active zones');
  } catch (err: any) {
    strapi.log.warn(`⚠️ Price Engine initialization deferred: ${err.message}`);
    strapi.log.info('📊 Price Engine will start via cron fallback when ready');
  }
}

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
        'api::agent.agent.clear-setups',
        'api::agent.agent.clearSetups',
        // AI Reasoning
        'api::agent.agent.ai-reasoning',
        'api::agent.agent.aiReasoning',
        'api::agent.agent.save-ai-reasoning',
        'api::agent.agent.saveAiReasoning',
        'api::agent.agent.clear-ai-reasoning',
        'api::agent.agent.clearAiReasoning',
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
        'api::trading-plan.trading-plan.validateZones',
        'api::trading-plan.trading-plan.validate-zones',
        // Learned Pattern (Playbook / Anti-Pattern memory)
        'api::learned-pattern.learned-pattern.getMine',
        'api::learned-pattern.learned-pattern.get-mine',
        'api::learned-pattern.learned-pattern.getPending',
        'api::learned-pattern.learned-pattern.get-pending',
        'api::learned-pattern.learned-pattern.create',
        'api::learned-pattern.learned-pattern.update',
        'api::learned-pattern.learned-pattern.delete',
        'api::learned-pattern.learned-pattern.reset',
        'api::learned-pattern.learned-pattern.refresh',
        // AI Trader
        'api::ai-trader.ai-trader.accountInfo',
        'api::ai-trader.ai-trader.account-info',
        'api::ai-trader.ai-trader.execute',
        'api::ai-trader.ai-trader.positions',
        'api::ai-trader.ai-trader.close',
        'api::ai-trader.ai-trader.modify',
        'api::ai-trader.ai-trader.availablePairs',
        'api::ai-trader.ai-trader.available-pairs',
        // AI Monitor
        'api::ai-monitor.ai-monitor.getSettings',
        'api::ai-monitor.ai-monitor.get-settings',
        'api::ai-monitor.ai-monitor.updateSettings',
        'api::ai-monitor.ai-monitor.update-settings',
        'api::ai-monitor.ai-monitor.getAlerts',
        'api::ai-monitor.ai-monitor.get-alerts',
        'api::ai-monitor.ai-monitor.updateAlert',
        'api::ai-monitor.ai-monitor.update-alert',
        'api::ai-monitor.ai-monitor.triggerCheck',
        'api::ai-monitor.ai-monitor.trigger-check',
        'api::ai-monitor.ai-monitor.clearAllAlerts',
        'api::ai-monitor.ai-monitor.clear-all-alerts',
        // User Settings (owner-only, but route needs permission to reach controller)
        'api::user-settings.user-settings.getAllUsers',
        'api::user-settings.user-settings.get-all-users',
        'api::user-settings.user-settings.toggleAutoExecute',
        'api::user-settings.user-settings.toggle-auto-execute',
        'api::user-settings.user-settings.toggleAiTraderAccess',
        'api::user-settings.user-settings.toggle-ai-trader-access',
        'api::user-settings.user-settings.toggleAutoTradeAccess',
        'api::user-settings.user-settings.toggle-auto-trade-access',
      ];

      for (const action of permissionsToGrant) {
        try {
          // First delete any existing permission for this action (in case role changed)
          await strapi.db.query('plugin::users-permissions.permission').deleteMany({
            where: { role: authenticatedRole.id, action },
          });
          
          strapi.log.info(`👤 Granting "${action}" permission to User role...`);
          await strapi.db.query('plugin::users-permissions.permission').create({
            data: { action, role: authenticatedRole.id },
          });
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

    // ===============================================================
    // STEP 4: Socket.io real-time server
    // ===============================================================
    strapi.log.info('🔌 Initializing Socket.io...');
    await initSocketIO(strapi);

    // ===============================================================
    // STEP 5: Price Engine (event-driven monitoring)
    // ===============================================================
    strapi.log.info('📊 Initializing Price Engine...');
    // Odloženo pokretanje da bi se osiguralo da su svi servisi spremni
    setTimeout(async () => {
      await initPriceEngine(strapi);
    }, 5000); // 5 sekundi odlaganja

    // ===============================================================
    // STEP 6: Auto-Trader (autonomous auto-trade execution)
    // ===============================================================
    strapi.log.info('🤖 Initializing Auto-Trader...');
    setTimeout(async () => {
      try {
        const { initializeAutoTrader } = require('./services/auto-trader');
        await initializeAutoTrader(strapi);
        strapi.log.info('🤖 Auto-Trader initialized — monitoring auto-trade strategies');
      } catch (err: any) {
        strapi.log.warn(`⚠️ Auto-Trader initialization deferred: ${err.message}`);
      }
    }, 8000); // 8 sekundi odlaganja (posle Price Engine-a)

    // ===============================================================
    // STEP 7: Trade Manager (realized partial-TP + SL-to-BE monitor)
    // ===============================================================
    // Prati otvorene pozicije preko WebSocket-a i izvršava partial TP
    // (50% na 1R) + pomeranje SL na breakeven kada je partialTpEnabled=true
    // na odgovarajućoj zoni/strategiji.
    strapi.log.info('🎯 Initializing Trade Manager...');
    setTimeout(async () => {
      try {
        const { initializeTradeManager } = require('./services/trade-manager-monitor');
        await initializeTradeManager(strapi);
        strapi.log.info('🎯 Trade Manager initialized — monitoring open positions for partial TP + BE');
      } catch (err: any) {
        strapi.log.warn(`⚠️ Trade Manager initialization deferred: ${err.message}`);
      }
    }, 12000); // 12 sekundi — posle Price Engine + Auto-Trader (zavisi od CapitalStream-a)

    // ===============================================================
    // STEP 8: Engine Log Store (server-side persistence of engine logs)
    // ===============================================================
    // Records what the engines emit while nobody is connected, so the engine
    // status + AI reasoning history is available on the next visit.
    try {
      const { startEngineLogFlusher } = require('./services/engine-log-store');
      startEngineLogFlusher(strapi);
      strapi.log.info('📝 Engine Log Store initialized — log history persists while logged out');
    } catch (err: any) {
      strapi.log.warn(`⚠️ Engine Log Store initialization failed: ${err.message}`);
    }
  },
};

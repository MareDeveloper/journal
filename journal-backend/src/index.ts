import type { Core } from '@strapi/strapi';
import { encrypt } from './utils/encryption';
import {
  DEEPSEEK_MODEL,
  DEEPSEEK_THINKING,
  DEEPSEEK_REASONING_EFFORT,
  GEMINI_MODEL,
} from './services/llm-model';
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

/**
 * Configure users-permissions auth behaviour (idempotent, safe on every boot):
 *   - require email confirmation before login
 *   - point the confirmation / reset links at the FRONTEND
 *   - brand the sender + templates with the SMTP identity
 */
async function configureAuthSettings(strapi: any): Promise<void> {
  try {
    const appUrl = (process.env.APP_URL || '').replace(/\/+$/, '');
    const pluginStore = strapi.store({ type: 'plugin', name: 'users-permissions' });

    // --- Advanced settings ---
    const advanced = (await pluginStore.get({ key: 'advanced' })) || {};
    await pluginStore.set({
      key: 'advanced',
      value: {
        ...advanced,
        allow_register: true,
        unique_email: true,
        email_confirmation: true,
        email_confirmation_redirection: appUrl
          ? `${appUrl}/confirm-email`
          : advanced.email_confirmation_redirection,
      },
    });

    // --- Email templates (branded; links point at the frontend) ---
    if (appUrl) {
      const email = (await pluginStore.get({ key: 'email' })) || {};
      const senderName = process.env.SMTP_FROM_NAME || 'Trading Journal';
      const senderEmail = process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER || 'no-reply@localhost';
      const from = { name: senderName, email: senderEmail };

      if (email.email_confirmation) {
        email.email_confirmation.options.from = from;
        email.email_confirmation.options.object = 'Confirm your email address';
        // NOTE: <%= URL %> is resolved by Strapi to
        //   <server.absoluteUrl><api.rest.prefix>/auth/email-confirmation
        // Clicking it confirms the account on the backend, which then redirects
        // to `email_confirmation_redirection` (= ${APP_URL}/confirm-email).
        email.email_confirmation.options.message =
          `<p>Welcome!</p><p>Please confirm your email address to activate your account:</p>` +
          `<p><a href="<%= URL %>?confirmation=<%= CODE %>">Confirm my email</a></p>` +
          `<p>Or copy this link into your browser:<br><%= URL %>?confirmation=<%= CODE %></p>`;
      }
      if (email.reset_password) {
        email.reset_password.options.from = from;
        email.reset_password.options.object = 'Reset your password';
        email.reset_password.options.message =
          `<p>We received a request to reset your password.</p>` +
          `<p><a href="${appUrl}/reset-password?code=<%= TOKEN %>">Reset my password</a></p>` +
          `<p>If you didn't request this, you can safely ignore this email.</p>`;
      }
      await pluginStore.set({ key: 'email', value: email });
    }

    strapi.log.info('[Auth] users-permissions configured: email confirmation ON, frontend email links set.');
  } catch (err: any) {
    strapi.log.warn(`[Auth] Could not configure users-permissions settings: ${err.message}`);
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

    // Make the ACTIVE LLM configuration visible in the boot log — the model (and thinking mode)
    // is environment-driven (see src/services/llm-model.ts).
    strapi.log.info(
      `🤖 LLM config: deepseek=${DEEPSEEK_MODEL} (thinking=${DEEPSEEK_THINKING}` +
      `${DEEPSEEK_THINKING === 'enabled' ? `, effort=${DEEPSEEK_REASONING_EFFORT}` : ''}) | gemini=${GEMINI_MODEL}`
    );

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

      async afterCreate(event) {
        // Welcome email right after registration — strictly best-effort.
        //
        // Deliberately NOT awaited: Strapi awaits lifecycle hooks inline, so an
        // awaited send would stall the registration HTTP response for the whole
        // SMTP round-trip (and forever if the SMTP host hangs).
        const user = event.result as any;
        if (!user?.email) return;

        import('./services/email.js')
          .then(({ sendWelcomeEmail }) => sendWelcomeEmail(user.email, user.username))
          .then((res: any) => {
            if (res?.success) {
              strapi.log.info(`[Auth] ✅ Welcome email sent to ${user.email}`);
            } else {
              strapi.log.warn(`[Auth] Welcome email not sent: ${res?.message}`);
            }
          })
          .catch((err: any) => {
            strapi.log.warn(`[Auth] Welcome email failed for ${user.email}: ${err?.message}`);
          });
      },
    });

    // ===============================================================
    // STEP 0: Configure auth (email confirmation + branded templates)
    // ===============================================================
    await configureAuthSettings(strapi);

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
    // ⚠️ FORMAT: Strapi builds an action id as
    //     `api::<apiFolder>.<controllerFile>.<controllerMethodName>`
    // (see @strapi/plugin-users-permissions .../services/users-permissions.js → appActions:
    //  `_.keys(controller)`), i.e. the CONTROLLER METHOD name exactly as written in the
    // controller (camelCase). Kebab-case variants (e.g. `...agent.market-overview`) are NOT
    // valid actions: the plugin's syncPermissions() deletes them on every boot as "dead",
    // so they only produced junk rows in the database.
    //
    // Adding an endpoint here is what actually authorises it for logged-in users: without a
    // row the route answers 403 Forbidden (Strapi never auto-grants new endpoints).
    if (authenticatedRole) {
      const permissionsToGrant = [
        // Users-permissions
        'plugin::users-permissions.user.find',
        'plugin::users-permissions.user.findOne',
        'plugin::users-permissions.user.me',
        // Custom API
        'api::user-settings.user-settings.updateMe',
        'api::user-settings.user-settings.getMe',
        // Session windows (UTC + local) + current session-gate status for the UI,
        // and the lightweight timezone sync called on app load.
        'api::user-settings.user-settings.getSessions',
        'api::user-settings.user-settings.setTimezone',
        // AI Config (regular users can read their own config)
        'api::ai-config.ai-config.getConfig',
        // Agent AI Mentor
        'api::agent.agent.analyze',
        'api::agent.agent.marketOverview',
        'api::agent.agent.chatHistory',
        'api::agent.agent.saveChat',
        'api::agent.agent.clearCache',
        'api::agent.agent.clearSetups',
        'api::agent.agent.callLlm',
        // AI Reasoning
        'api::agent.agent.aiReasoning',
        'api::agent.agent.saveAiReasoning',
        'api::agent.agent.clearAiReasoning',
        // Engine logs (persisted server-side: price engine + AI reasoning history)
        'api::agent.agent.engineLogs',
        'api::agent.agent.clearEngineLogs',
        // Journal trades — the UI reads and updates trades via the REST API
        // (creating/deleting journal entries stays server-side only).
        'api::trade.trade.find',
        'api::trade.trade.findOne',
        'api::trade.trade.update',
        // Per-trade AI chat — ask the reviewing AI follow-up questions.
        // Without these grants the routes answer 403 (see the note above).
        'api::trade.trade-chat.getThread',
        'api::trade.trade-chat.postMessage',
        // "Activate rule" from the per-trade chat (creates the rule the chat offered).
        'api::trade.trade-chat.createRule',
        // Trade Rules — user-authored rules shown on the Discipline page.
        'api::trade-rules.trade-rules.list',
        'api::trade-rules.trade-rules.createFromTrade',
        'api::trade-rules.trade-rules.update',
        'api::trade-rules.trade-rules.remove',
        // Tag API
        'api::tag.tag.create',
        'api::tag.tag.find',
        'api::tag.tag.findOne',
        'api::tag.tag.update',
        'api::tag.tag.delete',
        'api::trading-plan.trading-plan.getMine',
        // Trading-style presets (RR/gates/exit/sessions) za auto-fill forme.
        'api::trading-plan.trading-plan.stylePresets',
        // AI predlog naslova/opisa strategije po izabranom stilu.
        'api::trading-plan.trading-plan.draftStrategy',
        'api::trading-plan.trading-plan.saveMine',
        // One-off repair: sklanja iz strategija sesije koje stil ionako blokira.
        'api::trading-plan.trading-plan.cleanupSessions',
        'api::trading-plan.trading-plan.analyze',
        'api::trading-plan.trading-plan.validateZones',
        // Learned Pattern (Playbook / Anti-Pattern memory)
        'api::learned-pattern.learned-pattern.getMine',
        'api::learned-pattern.learned-pattern.getPending',
        'api::learned-pattern.learned-pattern.create',
        'api::learned-pattern.learned-pattern.update',
        'api::learned-pattern.learned-pattern.delete',
        'api::learned-pattern.learned-pattern.reset',
        'api::learned-pattern.learned-pattern.refresh',
        // AI Trader
        'api::ai-trader.ai-trader.accountInfo',
        'api::ai-trader.ai-trader.execute',
        'api::ai-trader.ai-trader.positions',
        'api::ai-trader.ai-trader.close',
        'api::ai-trader.ai-trader.modify',
        'api::ai-trader.ai-trader.availablePairs',
        // AI Monitor
        'api::ai-monitor.ai-monitor.getSettings',
        'api::ai-monitor.ai-monitor.updateSettings',
        'api::ai-monitor.ai-monitor.getAlerts',
        'api::ai-monitor.ai-monitor.updateAlert',
        'api::ai-monitor.ai-monitor.triggerCheck',
        'api::ai-monitor.ai-monitor.clearAllAlerts',
        // User Settings (owner-only, but route needs permission to reach controller)
        'api::user-settings.user-settings.getAllUsers',
        'api::user-settings.user-settings.toggleAutoExecute',
        'api::user-settings.user-settings.toggleAiTraderAccess',
        'api::user-settings.user-settings.toggleAutoTradeAccess',
        // Diagnostika: zašto auto-trade ne trguje za datog korisnika.
        'api::user-settings.user-settings.diagnoseAutoTrade',
        // --- Backtest Replay ---------------------------------------------------
        // Strapi NIKAD ne auto-grantuje nove endpointe; bez ovih redova rute
        // vraćaju 403 i UI ostane prazan (nema instrumenata, timeframe "forbidden").
        // Namerno dostupno SVAKOM registrovanom korisniku — nema owner/ACL provere.
        'api::backtest.backtest.capabilities',
        'api::backtest.backtest.instruments',
        'api::backtest.backtest.candles',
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

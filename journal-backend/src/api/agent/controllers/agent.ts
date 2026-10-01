import { analyzeWithAgent, refreshMarketOverview, getUserAiConfig, callLLM } from '../services/agent';
import { clearAuthCache } from '../services/market-data';
import {
  saveChatMessages,
  loadChatMessages,
  saveSetupEvaluations,
  loadSetupEvaluations,
  deleteSetupEvaluations,
  saveAiReasoningLogs,
  loadAiReasoningLogs,
  deleteAiReasoningLogs,
} from '../services/chat-storage';

export default ({ strapi }) => ({
  /**
   * POST /api/agent/analyze
   * Main endpoint for AI mentor interactions
   *
   * Request body:
   * {
   *   userId: string,
   *   message: string,
   *   intent: { type, pair, timeframe, userThesis },
   *   context: { accountBalance, recentTradesSummary, disciplineScore, dailyTradeCount, dailyMaxTrades },
   *   chatHistory: [{ role, text }],   // <-- current chat for persistence
   *   setupEvaluations: [...]           // <-- current setups for persistence
   * }
   */
  async analyze(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in to use the AI Mentor.');
    }

    const { message, intent, context, chatHistory, setupEvaluations } = ctx.request.body;

    // Validation
    if (!message || typeof message !== 'string') {
      return ctx.badRequest('Missing required field: message');
    }
    if (!intent || !intent.type) {
      return ctx.badRequest('Missing required field: intent.type');
    }

    try {
      let userId: number;

      if (typeof user.id === 'number') {
        userId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        userId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id },
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        userId = userByDocId.id;
      }

      // ================================================================
      // FETCH USER'S COMPLETE PROFILE WITH ALL SETTINGS
      // ================================================================
      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });

      if (!dbUser) {
        return ctx.notFound('User not found');
      }

      // -------- 1. Check Broker Credentials --------
      const hasBrokerCredentials = dbUser.trading_provider === 'Capital' &&
        dbUser.api_key &&
        dbUser.api_identifier &&
        dbUser.api_password;

      if (!hasBrokerCredentials) {
        return {
          analysis: 'Hello! Before we can start analyzing markets, please configure your Broker Settings first.\n\n👉 [Go to Settings → Broker Settings](/journal/settings)\n\nYou need to add your Capital.com API credentials (API Key, Email, and Password) so I can access live market data.',
          setupValidity: null,
          calculatedRiskPercentage: null,
          technicalSummary: null,
          mentorFeedback: null,
          actionItems: ['Configure your Broker API credentials in Settings', 'Add your Capital.com API Key, Email, and Password'],
          setupData: null,
        };
      }

      // -------- 2. Check Trading Settings --------
      const riskPercent = dbUser.ai_trader_risk_percent;
      const maxDailyTrades = dbUser.ai_trader_max_daily_trades;
      const traderEnvironment = dbUser.ai_trader_environment || 'demo';

      const hasTradingSettings = riskPercent !== undefined && riskPercent !== null &&
        maxDailyTrades !== undefined && maxDailyTrades !== null;

      if (!hasTradingSettings) {
        return {
          analysis: 'Your broker is connected, but your Trading Settings are not configured yet.\n\n👉 [Go to Settings → Trading Settings](/journal/settings)\n\nPlease set:\n• Risk per trade (%) — Maximum risk per trade (e.g., 1%)\n• Max trades per day — Daily trade limit (e.g., 3)\n• Account — Demo or Real trading environment\n\nOnce configured, I can analyze trades with your actual risk parameters and account balance.',
          setupValidity: null,
          calculatedRiskPercentage: null,
          technicalSummary: null,
          mentorFeedback: null,
          actionItems: ['Configure your Trading Settings in Settings', 'Set Risk per trade, Max trades per day, and Account type'],
          setupData: null,
        };
      }

      // -------- 3. Fetch Real Account Balance from Capital.com --------
      // 0 (not a fabricated 10000) when the fetch fails: this value feeds the AI
      // prompt, and reporting imaginary funds made the AI reason about money the
      // account does not have.
      let realAccountBalance = 0;
      try {
        const { getAccountInfo } = await import('../../ai-trader/services/ai-trader.js');
        const accountInfo = await getAccountInfo(strapi, userId, traderEnvironment);
        realAccountBalance = accountInfo.balance;
        strapi.log.info(`[Agent] Real account balance for user ${userId} (${traderEnvironment}): $${realAccountBalance}`);
      } catch (err: any) {
        strapi.log.warn(`[Agent] Could not fetch account balance from Capital.com: ${err.message}. Reporting 0.`);
      }

      // -------- 4. Check if user has a Trading Plan --------
      const hasTradingPlan = !!(dbUser.trading_plan &&
        ((Array.isArray(dbUser.trading_plan.checklistItems) && dbUser.trading_plan.checklistItems.length > 0) ||
         (Array.isArray(dbUser.trading_plan.strategies) && dbUser.trading_plan.strategies.length > 0)));

      // -------- 5. Get User's Monitored Pairs --------
      const monitorPairs = dbUser.ai_monitor_pairs && Array.isArray(dbUser.ai_monitor_pairs) && dbUser.ai_monitor_pairs.length > 0
        ? dbUser.ai_monitor_pairs
        : undefined;

      // -------- 5b. Check if user has selected pairs for monitoring --------
      if (!monitorPairs || monitorPairs.length === 0) {
        return {
          analysis: 'Hello! Before I can analyze markets for you, please select which pairs you want to monitor.\n\n👉 [Go to Settings → Trading Settings](/journal/settings)\n\nIn the Monitored Pairs section, add the currency pairs or instruments you trade (e.g., EUR/USD, XAU/USD, GBP/USD).\n\nOnce you\'ve selected your pairs, I can provide live market analysis and identify potential trade setups!',
          setupValidity: null,
          calculatedRiskPercentage: null,
          technicalSummary: null,
          mentorFeedback: null,
          actionItems: ['Select pairs to monitor in Settings → Trading Settings', 'Add at least one pair (e.g., EUR/USD, XAU/USD)'],
          setupData: null,
        };
      }

      // -------- 6. Build Context with Real User Settings --------
      const agentContext = {
        accountBalance: realAccountBalance,
        recentTradesSummary: context?.recentTradesSummary || '',
        disciplineScore: context?.disciplineScore || 0,
        dailyTradeCount: context?.dailyTradeCount || 0,
        dailyMaxTrades: maxDailyTrades || 3,
        riskPercent: riskPercent || 1.0,
        traderEnvironment: traderEnvironment,
        hasTradingPlan: hasTradingPlan,
        monitorPairs: monitorPairs,
      };

      // ================================================================
      // CALL AI AGENT WITH REAL USER CONTEXT
      // ================================================================
      const result = await analyzeWithAgent(strapi, {
        userId: String(userId),
        message,
        intent: {
          type: intent.type,
          pair: intent.pair || null,
          pairs: Array.isArray(intent.pairs) ? intent.pairs : null,
          timeframe: intent.timeframe || null,
          userThesis: intent.userThesis || message,
          trading_style: intent.trading_style,
        },
        context: agentContext,
      });

      // Save chat history and setup evaluations for persistence
      if (chatHistory && Array.isArray(chatHistory)) {
        await saveChatMessages(strapi, userId, chatHistory);
      }
      if (setupEvaluations && Array.isArray(setupEvaluations)) {
        await saveSetupEvaluations(strapi, userId, setupEvaluations);
      }

      return result;
    } catch (error: any) {
      strapi.log.error('[Agent] Analysis failed:', error.message);
      return ctx.internalServerError(error.message || 'AI agent analysis failed');
    }
  },

  /**
   * POST /api/agent/llm
   * Generic LLM proxy — calls the user's configured AI model with a prompt.
   * The API key NEVER leaves the server.
   *
   * Request body:
   * {
   *   systemPrompt: string (optional),
   *   userPrompt: string
   * }
   *
   * Response:
   * { content: string }
   */
  async callLlm(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    const { systemPrompt, userPrompt } = ctx.request.body;

    if (!userPrompt || typeof userPrompt !== 'string') {
      return ctx.badRequest('Missing required field: userPrompt');
    }

    try {
      let userId: number;
      if (typeof user.id === 'number') {
        userId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        userId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id },
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        userId = userByDocId.id;
      }

      const aiConfig = await getUserAiConfig(strapi, userId);

      if (!aiConfig.apiKey) {
        return ctx.badRequest('AI API key not configured. Please ask the app owner to set it up in Settings.');
      }

      const content = await callLLM(aiConfig, systemPrompt || '', userPrompt);

      return { content };
    } catch (error: any) {
      strapi.log.error('[LLM Proxy] Call failed:', error.message);
      return ctx.internalServerError(error.message || 'AI analysis failed');
    }
  },

  /**
   * GET /api/agent/market-overview
   * Returns live market snapshots for the overview dashboard strip
   */
  async marketOverview(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);

      // Fetch user settings for monitor pairs and environment
      let monitorPairs: string[] | undefined;
      let traderEnvironment: 'demo' | 'real' = 'demo';
      try {
        const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: userId },
        });
        if (dbUser) {
          if (dbUser.ai_monitor_pairs && Array.isArray(dbUser.ai_monitor_pairs) && dbUser.ai_monitor_pairs.length > 0) {
            monitorPairs = dbUser.ai_monitor_pairs;
            strapi.log.info(`[Agent] Market overview using ${monitorPairs.length} monitor pairs`);
          }
          traderEnvironment = dbUser.ai_trader_environment || 'demo';
        }
      } catch {
        // Ignore — use defaults
      }

      // Return early if no pairs selected
      if (!monitorPairs || monitorPairs.length === 0) {
        return {
          data: [],
          message: 'No pairs selected. Go to Settings → Trading Settings to add pairs.',
        };
      }

      const snapshots = await refreshMarketOverview(strapi, userId, monitorPairs, traderEnvironment);
      return { data: snapshots };
    } catch (error: any) {
      strapi.log.error('[Agent] Market overview failed:', error.message);
      return ctx.internalServerError('Failed to fetch market overview');
    }
  },

  /**
   * GET /api/agent/chat-history
   * Load saved chat messages for a user
   */
  async chatHistory(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
      const messages = await loadChatMessages(strapi, userId);
      const setups = await loadSetupEvaluations(strapi, userId);
      return { data: { messages, setups } };
    } catch (error: any) {
      strapi.log.error('[Agent] Chat history load failed:', error.message);
      return ctx.internalServerError('Failed to load chat history');
    }
  },

  /**
   * POST /api/agent/save-chat
   * Save all chat messages (called on page leave/refresh)
   */
  async saveChat(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    const { messages, setups, tradingStyle } = ctx.request.body;

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);

      if (messages && Array.isArray(messages)) {
        await saveChatMessages(strapi, userId, messages);
      }
      if (setups && Array.isArray(setups)) {
        await saveSetupEvaluations(strapi, userId, setups);
      }
      // tradingStyle is persisted on the frontend via localStorage

      return { message: 'Saved successfully' };
    } catch (error: any) {
      strapi.log.error('[Agent] Save failed:', error.message);
      return ctx.internalServerError('Failed to save');
    }
  },

  /**
   * DELETE /api/agent/setups
   * Clear all setup evaluations for the current user
   */
  async clearSetups(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
      await deleteSetupEvaluations(strapi, userId);
      return { message: 'Setup evaluations cleared successfully' };
    } catch (error: any) {
      strapi.log.error('[Agent] Setups clear failed:', error.message);
      return ctx.internalServerError('Failed to clear setups');
    }
  },

  /**
   * GET /api/agent/ai-reasoning
   * Load saved AI reasoning logs for a user
   */
  async aiReasoning(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
      const logs = await loadAiReasoningLogs(strapi, userId);
      return { data: logs };
    } catch (error: any) {
      strapi.log.error('[Agent] AI reasoning load failed:', error.message);
      return ctx.internalServerError('Failed to load AI reasoning logs');
    }
  },

  /**
   * POST /api/agent/ai-reasoning/save
   * Save AI reasoning logs for a user
   */
  async saveAiReasoning(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    const { logs } = ctx.request.body;

    if (!logs || !Array.isArray(logs)) {
      return ctx.badRequest('Missing required field: logs (must be an array)');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
      await saveAiReasoningLogs(strapi, userId, logs);
      return { message: 'AI reasoning logs saved successfully' };
    } catch (error: any) {
      strapi.log.error('[Agent] AI reasoning save failed:', error.message);
      return ctx.internalServerError('Failed to save AI reasoning logs');
    }
  },

  /**
   * GET /api/agent/engine-logs
   * Server-persisted engine logs + AI reasoning for the current user.
   * These are recorded by the engines themselves, so the history is available
   * even when the user was logged out / not on the page.
   */
  async engineLogs(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
      const { getEngineLogs } = await import('../../../services/engine-log-store.js');
      const logs = await getEngineLogs(strapi, userId);
      return { data: logs };
    } catch (error: any) {
      strapi.log.error('[Agent] Engine logs load failed:', error.message);
      return ctx.internalServerError('Failed to load engine logs');
    }
  },

  /**
   * DELETE /api/agent/engine-logs
   * Clear the stored engine logs + AI reasoning for the current user.
   */
  async clearEngineLogs(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
      const { clearEngineLogs } = await import('../../../services/engine-log-store.js');
      await clearEngineLogs(strapi, userId);
      return { message: 'Engine logs cleared successfully' };
    } catch (error: any) {
      strapi.log.error('[Agent] Engine logs clear failed:', error.message);
      return ctx.internalServerError('Failed to clear engine logs');
    }
  },

  /**
   * DELETE /api/agent/ai-reasoning
   * Clear all AI reasoning logs for a user
   */
  async clearAiReasoning(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
      await deleteAiReasoningLogs(strapi, userId);
      return { message: 'AI reasoning logs cleared successfully' };
    } catch (error: any) {
      strapi.log.error('[Agent] AI reasoning clear failed:', error.message);
      return ctx.internalServerError('Failed to clear AI reasoning logs');
    }
  },

  /**
   * POST /api/agent/clear-cache
   * Clears the Capital.com auth cache (call when user updates credentials)
   */
  async clearCache(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    try {
      const userId = typeof user.id === 'number' ? user.id : parseInt(user.id, 10);
      clearAuthCache(userId);
      return { message: 'Auth cache cleared successfully' };
    } catch (error: any) {
      return ctx.internalServerError('Failed to clear cache');
    }
  },
});

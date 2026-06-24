import { analyzeWithAgent, refreshMarketOverview, getUserAiConfig, callLLM } from '../services/agent';
import { clearAuthCache } from '../services/market-data';
import {
  saveChatMessages,
  loadChatMessages,
  saveSetupEvaluations,
  loadSetupEvaluations,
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
        // Fallback: find by documentId
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id },
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        userId = userByDocId.id;
      }

      // Check if user has Capital.com API credentials configured
      const userWithCredentials = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });

      const hasBrokerCredentials = userWithCredentials &&
        userWithCredentials.trading_provider === 'Capital' &&
        userWithCredentials.api_key &&
        userWithCredentials.api_identifier &&
        userWithCredentials.api_password;

      if (!hasBrokerCredentials) {
        return {
          analysis: 'I understand your question, but before we begin, please configure your **Broker Settings** first.\n\n👉 [Go to Settings → Broker Settings](/journal/settings)\n\nYou need to add your Capital.com API credentials so I can access live market data and analyze your trades.',
          setupValidity: null,
          calculatedRiskPercentage: null,
          technicalSummary: null,
          mentorFeedback: null,
          actionItems: ['Configure your Broker API credentials in Settings', 'Add your Capital.com API Key, Email, and Password'],
          setupData: null,
        };
      }

      const result = await analyzeWithAgent(strapi, {
        userId: String(userId),
        message,
        intent: {
          type: intent.type,
          pair: intent.pair || null,
          timeframe: intent.timeframe || null,
          userThesis: intent.userThesis || message,
          trading_style: intent.trading_style,
        },
        context: {
          accountBalance: context?.accountBalance || 10000,
          recentTradesSummary: context?.recentTradesSummary || '',
          disciplineScore: context?.disciplineScore || 0,
          dailyTradeCount: context?.dailyTradeCount || 0,
          dailyMaxTrades: context?.dailyMaxTrades || 3,
        },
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

      // Fetch the user's monitor pairs directly from the user record
      let monitorPairs: string[] | undefined;
      try {
        const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: userId },
        });
        if (dbUser?.ai_monitor_pairs && Array.isArray(dbUser.ai_monitor_pairs) && dbUser.ai_monitor_pairs.length > 0) {
          monitorPairs = dbUser.ai_monitor_pairs;
          strapi.log.info(`[Agent] Market overview using ${monitorPairs.length} monitor pairs`);
        }
      } catch {
        // Ignore — use defaults
      }

      const snapshots = await refreshMarketOverview(strapi, userId, monitorPairs);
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

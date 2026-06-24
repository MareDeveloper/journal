import { getAccountInfo, executeTrade, getOpenPositions, closePosition, modifyPosition, isOwner, resolveUserId } from '../services/ai-trader';
import { getAuthenticatedClient } from '../../agent/services/capital-auth';

// Default instrument pairs (shown as fallback if Capital API is unreachable)
const DEFAULT_PAIRS = [
  { epic: 'EURUSD', name: 'EUR/USD', category: 'forex' },
  { epic: 'GBPUSD', name: 'GBP/USD', category: 'forex' },
  { epic: 'USDJPY', name: 'USD/JPY', category: 'forex' },
  { epic: 'GOLD', name: 'XAU/USD', category: 'commodities' },
];

export default ({ strapi }) => ({
  /**
   * GET /api/ai-trader/account-info
   * Returns account balance, available funds, currency from Capital.com
   * Query params:
   *   environment: 'demo' | 'real' (default: demo)
   */
  async accountInfo(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      const userId = await resolveUserId(strapi, user);

      // Only the owner can use AI Trader
      if (!(await isOwner(strapi, userId))) {
        return ctx.forbidden('Only the app owner can use the AI Trader');
      }

      const environment = ctx.query.environment === 'real' ? 'real' : 'demo';

      const info = await getAccountInfo(strapi, userId, environment);
      return { data: info };
    } catch (error: any) {
      strapi.log.error('[AITrader] Account info failed:', error.message);
      return ctx.internalServerError(error.message || 'Failed to fetch account info');
    }
  },

  /**
   * POST /api/ai-trader/execute
   * Place a market order with optional SL and TP
   * Body:
   * {
   *   pair: "EUR/USD",
   *   direction: "BUY" | "SELL",
   *   size: 0.33,
   *   stopLoss: 1.0820,
   *   takeProfit: 1.0920,
   *   environment: "demo" | "real"
   * }
   */
  async execute(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      const userId = await resolveUserId(strapi, user);

      if (!(await isOwner(strapi, userId))) {
        return ctx.forbidden('Only the app owner can use the AI Trader');
      }

      const { pair, direction, size, entryPrice, stopLoss, takeProfit, environment } = ctx.request.body;

      // Validation
      if (!pair || !direction || !size) {
        return ctx.badRequest('Missing required fields: pair, direction, size');
      }

      if (direction !== 'BUY' && direction !== 'SELL') {
        return ctx.badRequest('Direction must be BUY or SELL');
      }

      if (size <= 0 || size > 100) {
        return ctx.badRequest('Invalid size. Must be between 0.01 and 100');
      }

      const env = environment === 'real' ? 'real' : 'demo';

      const result = await executeTrade(strapi, userId, env, {
        pair,
        direction,
        size,
        stopLoss,
        takeProfit,
      });

      if (result.status === 'REJECTED') {
        return ctx.badRequest(`Trade rejected: ${result.reason || 'Unknown error'}`);
      }

      // ==========================================
      // Save the executed trade to the local journal
      // ==========================================
      try {
        const INSTRUMENT_EPICS: Record<string, string> = {
          'EUR/USD': 'EURUSD',
          'GBP/USD': 'GBPUSD',
          'XAU/USD': 'GOLD',
          'USD/JPY': 'USDJPY',
        };
        const epic = INSTRUMENT_EPICS[pair] || pair;

        await strapi.db.query('api::trade.trade').create({
          data: {
            instrument_name: pair,
            direction,
            entry_price: entryPrice || 0,
            lot_size: size,
            entry_time: new Date(),
            status_type: 'open',
            account_type: env,
            currency: 'USD',
            external_id: result.dealReference || `ai-trader-${Date.now()}`,
            owner: userId,
            ai_review: `AI Trader auto-executed. Deal ref: ${result.dealReference || 'N/A'}. Position ref: ${result.positionId || 'N/A'}.`,
            publishedAt: new Date(),
          },
        });
        strapi.log.info(`[AITrader] Saved trade to journal: ${pair} ${direction} ${size} lots @ ${entryPrice || 'N/A'}`);
      } catch (dbErr: any) {
        // Non-critical — trade was already executed on Capital.com
        // Just log the error so we know the journal entry wasn't saved
        strapi.log.warn(`[AITrader] Could not save trade to journal: ${dbErr.message}`);
      }

      return { data: result };
    } catch (error: any) {
      strapi.log.error('[AITrader] Execute failed:', error.message);
      return ctx.internalServerError(error.message || 'Failed to execute trade');
    }
  },

  /**
   * GET /api/ai-trader/positions
   * Get currently open positions
   * Query params:
   *   environment: 'demo' | 'real' (default: demo)
   */
  async positions(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      const userId = await resolveUserId(strapi, user);

      if (!(await isOwner(strapi, userId))) {
        return ctx.forbidden('Only the app owner can use the AI Trader');
      }

      const environment = ctx.query.environment === 'real' ? 'real' : 'demo';

      const openPositions = await getOpenPositions(strapi, userId, environment);
      return { data: openPositions };
    } catch (error: any) {
      strapi.log.error('[AITrader] Positions failed:', error.message);
      return ctx.internalServerError(error.message || 'Failed to fetch positions');
    }
  },

  /**
   * POST /api/ai-trader/close/:positionId
   * Close an open position
   * Body:
   * {
   *   environment: "demo" | "real"
   * }
   */
  async close(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      const userId = await resolveUserId(strapi, user);

      if (!(await isOwner(strapi, userId))) {
        return ctx.forbidden('Only the app owner can use the AI Trader');
      }

      const { positionId } = ctx.params;
      const { environment } = ctx.request.body || {};

      if (!positionId) {
        return ctx.badRequest('Missing positionId parameter');
      }

      const env = environment === 'real' ? 'real' : 'demo';

      const result = await closePosition(strapi, userId, env, positionId);

      if (result.status === 'REJECTED') {
        return ctx.badRequest(`Close rejected: ${result.reason || 'Unknown error'}`);
      }

      // Update the local journal entry if we can find it by positionId or dealReference
      try {
        const q = await strapi.db.query('api::trade.trade');
        // Try to find the open trade by external_id containing the positionId or dealReference
        const openTrade = await q.findMany({
          where: { owner: userId, status_type: 'open' },
          limit: 50,
          orderBy: { entry_time: 'desc' },
        });

        for (const trade of openTrade) {
          // Capital.com close returns dealReference; match it
          if (trade.external_id && (
            result.dealReference === trade.external_id ||
            result.dealReference?.includes(trade.external_id)
          )) {
            await q.update({
              where: { id: trade.id },
              data: {
                status_type: 'closed',
                exit_time: new Date(),
                close_reason: 'ai_trader_closed',
                exit_price: 0,
              },
            });
            strapi.log.info(`[AITrader] Updated journal trade #${trade.id} to closed`);
          }
        }

        // Also update any open trades on the same pair if we can't match by ID
        // This is a fallback — for the simple case of one open trade
        if (!result.dealReference) {
          // No deal ref — try to close the most recent open trade on any pair
          // (conservative: don't auto-update without a dealReference)
        }
      } catch (dbErr: any) {
        strapi.log.warn(`[AITrader] Could not update journal on close: ${dbErr.message}`);
      }

      return { data: result };
    } catch (error: any) {
      strapi.log.error('[AITrader] Close failed:', error.message);
      return ctx.internalServerError(error.message || 'Failed to close position');
    }
  },

  /**
   * PUT /api/ai-trader/modify/:positionId
   * Modify SL/TP on an open position
   * Body:
   * {
   *   stopLoss: 1.0800,
   *   takeProfit: 1.0950,
   *   environment: "demo" | "real"
   * }
   */
  async modify(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      const userId = await resolveUserId(strapi, user);

      if (!(await isOwner(strapi, userId))) {
        return ctx.forbidden('Only the app owner can use the AI Trader');
      }

      const { positionId } = ctx.params;
      const { stopLoss, takeProfit, environment } = ctx.request.body;

      if (!positionId) {
        return ctx.badRequest('Missing positionId parameter');
      }

      if (stopLoss === undefined && takeProfit === undefined) {
        return ctx.badRequest('At least one of stopLoss or takeProfit is required');
      }

      const env = environment === 'real' ? 'real' : 'demo';

      const result = await modifyPosition(strapi, userId, env, positionId, {
        stopLoss,
        takeProfit,
      });

      if (result.status === 'REJECTED') {
        return ctx.badRequest(`Modify rejected: ${result.reason || 'Unknown error'}`);
      }

      return { data: result };
    } catch (error: any) {
      strapi.log.error('[AITrader] Modify failed:', error.message);
      return ctx.internalServerError(error.message || 'Failed to modify position');
    }
  },

  /**
   * GET /api/ai-trader/available-pairs
   * Fetch available trading pairs from Capital.com
   * Falls back to default pairs if Capital API is unreachable
   *
   * Query params:
   *   environment: 'demo' | 'real' (default: demo)
   *   search: string (optional, filter by name)
   *   category: string (optional, filter by category like 'forex', 'commodities', 'indices', 'shares')
   */
  async availablePairs(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      const userId = await resolveUserId(strapi, user);

      if (!(await isOwner(strapi, userId))) {
        return ctx.forbidden('Only the app owner can use the AI Trader');
      }

      const environment = ctx.query.environment === 'real' ? 'real' : 'demo';
      const search = (ctx.query.search || '').toLowerCase();
      const category = (ctx.query.category || '').toLowerCase();

      let pairs = [...DEFAULT_PAIRS];

      // Try to fetch live pairs from Capital.com
      try {
        const client = await getAuthenticatedClient(strapi, userId, environment);

        // Capital.com GET /markets returns all available instruments
        let allMarkets: any[] = [];
        let nextPage = 1;

        // Paginate through markets (Capital returns max 500 per page)
        while (true) {
          const response = await client.get('/markets', {
            params: { page: nextPage, size: 500 },
          });
          const data = response.data;
          const markets = data.markets || data.instruments || [];
          allMarkets = allMarkets.concat(markets);

          if (markets.length < 500 || !data.paging?.next) break;
          nextPage++;
        }

        // Map Capital.com markets to our format
        const mapped = allMarkets.map((m: any) => ({
          epic: m.epic || m.instrumentId,
          name: m.instrumentName || m.name || m.epic,
          category: (m.instrumentType || m.marketType || 'other').toLowerCase(),
          currency: m.currency,
        }));

        // Merge: keep defaults + add any new ones from Capital
        const existingEpics = new Set(pairs.map(p => p.epic));
        for (const m of mapped) {
          if (!existingEpics.has(m.epic)) {
            pairs.push(m);
            existingEpics.add(m.epic);
          }
        }
      } catch (apiErr: any) {
        strapi.log.warn(`[AITrader] Could not fetch pairs from Capital.com: ${apiErr.message}. Using defaults.`);
        // Fall back to defaults
      }

      // Apply filters
      if (search) {
        pairs = pairs.filter(p =>
          p.name.toLowerCase().includes(search) ||
          p.epic.toLowerCase().includes(search) ||
          p.category.toLowerCase().includes(search)
        );
      }

      if (category) {
        pairs = pairs.filter(p => p.category === category);
      }

      // Sort: forex first, then by name
      pairs.sort((a, b) => {
        if (a.category !== b.category) {
          const order = ['forex', 'commodities', 'indices', 'shares', 'other'];
          return order.indexOf(a.category) - order.indexOf(b.category);
        }
        return a.name.localeCompare(b.name);
      });

      return { data: pairs };
    } catch (error: any) {
      strapi.log.error('[AITrader] Available pairs failed:', error.message);

      // Return defaults even on error
      return { data: DEFAULT_PAIRS };
    }
  },
});

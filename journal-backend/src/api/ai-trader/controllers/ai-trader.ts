import { getAccountInfo, executeTrade, getOpenPositions, closePosition, modifyPosition, resolveUserId } from '../services/ai-trader';
import { MAX_REQUESTED_SIZE } from '../../../services/position-sizing';
import { executeWithRetry } from '../../agent/services/capital-auth';
import { resolveEpic } from '../../agent/services/market-data';
import { isFuturesOrWalletCrypto } from '../../agent/services/market-hours';
import { isUserInAccessList } from '../../../services/access-list';

// Default instrument pairs (shown as fallback if Capital API is unreachable)
const DEFAULT_PAIRS = [
  { epic: 'EURUSD', name: 'EUR/USD', category: 'forex' },
  { epic: 'GBPUSD', name: 'GBP/USD', category: 'forex' },
  { epic: 'USDJPY', name: 'USD/JPY', category: 'forex' },
  { epic: 'GOLD', name: 'XAU/USD', category: 'commodities' },
];


/**
 * Check if a user has AI Trader access.
 * The owner (JOURNAL_USER_EMAIL) always has access.
 * Other users must be in the owner's ai_trader_access_users list.
 */
async function hasAiTraderAccess(strapi, userId) {
  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId },
  });
  if (!dbUser) return false;

  const ownerEmail = process.env.JOURNAL_USER_EMAIL;
  if (!ownerEmail) return false;

  // Owner always has access
  if (dbUser.email === ownerEmail) return true;

  // Check if user is in the owner's access list
  try {
    const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email: ownerEmail },
    });
    if (!ownerUser) return false;
    // Type-safe: the JSON column may hold "7"/null, where a strict includes() would
    // deny a user the owner genuinely approved.
    return isUserInAccessList(ownerUser.ai_trader_access_users, userId);
  } catch (e) {
    return false;
  }
}

/**
 * Check if a user has Auto-Trade access (permission to enable auto-trade on strategies).
 * The owner (JOURNAL_USER_EMAIL) always has access.
 * Other users must be in the owner's ai_auto_trade_users list.
 */
async function hasAutoTradeAccess(strapi, userId) {
  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId },
  });
  if (!dbUser) return false;

  const ownerEmail = process.env.JOURNAL_USER_EMAIL;
  if (!ownerEmail) return false;

  // Svi (uključujući owner-a) moraju biti u ai_auto_trade_users listi
  try {
    const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email: ownerEmail },
    });
    if (!ownerUser) return false;
    return isUserInAccessList(ownerUser.ai_auto_trade_users, userId);
  } catch (e) {
    return false;
  }
}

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

      // Proveri da li korisnik ima AI Trader ili Auto-Trade access
      const aiAccess = await hasAiTraderAccess(strapi, userId);
      const autoAccess = await hasAutoTradeAccess(strapi, userId);
      if (!aiAccess && !autoAccess) {
        return ctx.forbidden('You do not have AI Trader or Auto-Trade access. Contact the app owner.');
      }

      // Ako environment nije validan, koristi default iz user profila
      let environment = ctx.query.environment;
      if (environment !== 'real' && environment !== 'demo') {
        const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: userId },
        });
        environment = dbUser?.ai_trader_environment || 'demo';
      }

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

      // Proveri da li korisnik ima AI Trader ili Auto-Trade access
      const aiAccess = await hasAiTraderAccess(strapi, userId);
      const autoAccess = await hasAutoTradeAccess(strapi, userId);
      if (!aiAccess && !autoAccess) {
        return ctx.forbidden('You do not have AI Trader or Auto-Trade access. Contact the app owner.');
      }

      const { pair, direction, size, entryPrice, stopLoss, takeProfit, environment } = ctx.request.body;

      // Validation
      if (!pair || !direction || !size) {
        return ctx.badRequest('Missing required fields: pair, direction, size');
      }

      if (direction !== 'BUY' && direction !== 'SELL') {
        return ctx.badRequest('Direction must be BUY or SELL');
      }

      if (size <= 0 || size > MAX_REQUESTED_SIZE) {
        return ctx.badRequest(`Invalid size. Must be between 0.01 and ${MAX_REQUESTED_SIZE}`);
      }

      const env = environment === 'real' ? 'real' : 'demo';

      const result = await executeTrade(strapi, userId, env, {
        pair,
        direction,
        size,
        stopLoss,
        takeProfit,
        expectedEntryPrice: entryPrice,
      });

      if (result.status === 'REJECTED') {
        return ctx.badRequest(`Trade rejected: ${result.reason || 'Unknown error'}`);
      }

      // ==========================================
      // Save the executed trade to the local journal
      // ==========================================
      try {
        // Resolve EPIC dynamically — same approach as executeTrade()
        const epic = await resolveEpic(strapi, userId, pair);

        // Store positionId in external_id for matching on close.
        // Capital.com's close API returns a different dealReference than
        // the open dealReference, so we use positionId as the primary key.
        // The open dealReference is also stored in ai_review for reference.
        const journalExternalId = result.positionId || result.dealReference || `ai-trader-${Date.now()}`;

        // Use the actualSize from Capital if returned, otherwise the requested size
        const actualSize = result.actualSize ?? size;

        await strapi.db.query('api::trade.trade').create({
          data: {
            instrument_name: pair,
            direction,
            entry_price: entryPrice || 0,
            stop_loss: stopLoss ?? null,
            take_profit: takeProfit ?? null,
            lot_size: actualSize,
            entry_time: new Date(),
            status_type: 'open',
            close_reason: 'Still open',  // Will be updated when position is closed
            account_type: env,
            currency: 'USD',
            external_id: journalExternalId,
            owner: userId,
            ai_review: `AI Trader auto-executed. Deal ref: ${result.dealReference || 'N/A'}. Position ref: ${result.positionId || 'N/A'}. Size: ${actualSize} (requested: ${size}).`,
            publishedAt: new Date(),
          },
        });
        strapi.log.info(`[AITrader] Saved trade to journal: ${pair} ${direction} ${actualSize} lots @ ${entryPrice || 'N/A'} (external_id=${journalExternalId})`);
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

      // Proveri da li korisnik ima AI Trader ili Auto-Trade access
      const aiAccess = await hasAiTraderAccess(strapi, userId);
      const autoAccess = await hasAutoTradeAccess(strapi, userId);
      if (!aiAccess && !autoAccess) {
        return ctx.forbidden('You do not have AI Trader or Auto-Trade access. Contact the app owner.');
      }

      // Ako environment nije validan, koristi default iz user profila
      let environment = ctx.query.environment;
      if (environment !== 'real' && environment !== 'demo') {
        const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: userId },
        });
        environment = dbUser?.ai_trader_environment || 'demo';
      }

      const openPositions = await getOpenPositions(strapi, userId, environment);
      return { data: openPositions };
    } catch (error: any) {
      strapi.log.error('[AITrader] Positions failed:', error.message);
      return ctx.internalServerError(error.message || 'Failed to fetch positions');
    }
  },

  /**
   * POST /api/ai-trader/close/:positionId
   * Close an open position and update the local journal entry with
   * the actual exit price, P&L, close reason, and exit time.
   *
   * Matching strategy:
   *   1. Try by external_id = positionId (positionId is stored when trade was executed)
   *   2. Fallback: try by external_id containing the close dealReference
   *   3. Fallback: try by instrument_name + most recent open trade
   *   4. Last resort: close the most recent open trade (conservative)
   */
  async close(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      const userId = await resolveUserId(strapi, user);

      // Proveri da li korisnik ima AI Trader ili Auto-Trade access
      const aiAccess = await hasAiTraderAccess(strapi, userId);
      const autoAccess = await hasAutoTradeAccess(strapi, userId);
      if (!aiAccess && !autoAccess) {
        return ctx.forbidden('You do not have AI Trader or Auto-Trade access. Contact the app owner.');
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

      // ---------- Update the local journal entry ----------
      try {
        const q = strapi.db.query('api::trade.trade');
        let matchedTrade = null;

        // Strategy 1: Match by external_id === positionId (most reliable)
        matchedTrade = await q.findOne({
          where: {
            owner: userId,
            external_id: positionId,
            status_type: 'open',
          },
        });

        // Strategy 2: Fallback – try by external_id === close dealReference
        if (!matchedTrade && result.dealReference) {
          matchedTrade = await q.findOne({
            where: {
              owner: userId,
              external_id: result.dealReference,
              status_type: 'open',
            },
          });
        }

        // Strategy 3: Fallback – match by instrument_name + most recent open trade
        // Capital.com returns instrumentName as the EPIC (e.g. "EURUSD"),
        // but the journal stores instrument_name as the pair name (e.g. "EUR/USD").
        // Use the shared reverse-lookup to convert EPIC → pair name.
        if (!matchedTrade && result.instrumentName) {
          const epic = result.instrumentName;
          let pairName = epic;
          try {
            const { resolveEpicByPairName } = await import('../../agent/services/market-data.js');
            const resolved = resolveEpicByPairName(epic);
            if (resolved) pairName = resolved;
          } catch {
            // Use EPIC directly as fallback
          }
          const tradesOnInstrument = await q.findMany({
            where: { owner: userId, status_type: 'open', instrument_name: pairName },
            limit: 1,
            orderBy: { entry_time: 'desc' },
          });
          if (tradesOnInstrument && tradesOnInstrument.length > 0) {
            matchedTrade = tradesOnInstrument[0];
          }
        }

        // Strategy 4: Last resort – most recent open trade overall
        if (!matchedTrade) {
          const anyOpen = await q.findMany({
            where: { owner: userId, status_type: 'open' },
            limit: 1,
            orderBy: { entry_time: 'desc' },
          });
          if (anyOpen && anyOpen.length > 0) {
            matchedTrade = anyOpen[0];
          }
        }

        if (matchedTrade) {
          // Determine close reason from Capital.com response
          let closeReason = 'Manual close';
          if (result.source) {
            const sourceMap: Record<string, string> = {
              'USER': 'Manual close',
              'SL': 'Stop Loss',
              'TP': 'Take Profit',
              'CLOSE_OUT': 'Close out',
              'SYSTEM': 'System',
            };
            closeReason = sourceMap[result.source] || result.source;
          }

          const updateData: any = {
            status_type: 'closed',
            exit_time: new Date(),
            close_reason: closeReason,
            exit_price: result.exitPrice !== undefined ? result.exitPrice : 0,
          };

          // Only set profit_loss if we got a value from Capital.com
          if (result.profitLoss !== undefined) {
            updateData.profit_loss = result.profitLoss;
          }

          await q.update({
            where: { id: matchedTrade.id },
            data: updateData,
          });
          strapi.log.info(`[AITrader] Updated journal trade #${matchedTrade.id} to closed: exit_price=${updateData.exit_price}, profit_loss=${updateData.profit_loss}`);
        } else {
          strapi.log.warn(`[AITrader] No open journal entry found to update for positionId=${positionId}, userId=${userId}`);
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

      // Proveri da li korisnik ima AI Trader ili Auto-Trade access
      const aiAccess = await hasAiTraderAccess(strapi, userId);
      const autoAccess = await hasAutoTradeAccess(strapi, userId);
      if (!aiAccess && !autoAccess) {
        return ctx.forbidden('You do not have AI Trader or Auto-Trade access. Contact the app owner.');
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

      // availablePairs se koristi i u Settings (Trading Settings) koji je
      // dostupan svim korisnicima, ne samo onima sa AI Trader access-om.
      // Zato ne proveravamo hasAiTraderAccess ovde.

      const environment = ctx.query.environment === 'real' ? 'real' : 'demo';
      const search = (ctx.query.search || '').toLowerCase();
      const category = (ctx.query.category || '').toLowerCase();

      let pairs = [...DEFAULT_PAIRS];

      // Try to fetch live pairs from Capital.com.
      // We route every page through executeWithRetry() so that if the cached
      // Capital session token is stale (401 — common on a long-running server,
      // where concurrent services invalidate shared sessions), it transparently
      // refreshes auth and retries BEFORE falling back to the hardcoded defaults.
      // It also acquires the global rate-limit token so the pagination loop
      // doesn't flood Capital and invalidate active WebSocket sessions.
      try {
        // Capital.com GET /markets returns all available instruments
        let allMarkets: any[] = [];
        let nextPage = 1;

        // Paginate through markets (Capital returns max 500 per page)
        while (true) {
          const response: any = await executeWithRetry(
            strapi,
            userId,
            environment,
            `markets page ${nextPage}`,
            (client) => client.get('/markets', {
              params: { page: nextPage, size: 500 },
            })
          );
          const data = response.data;
          const markets = data.markets || data.instruments || [];
          allMarkets = allMarkets.concat(markets);

          if (markets.length < 500 || !data.paging?.next) break;
          nextPage++;
        }

        // Map Capital.com markets to our format.
        // Normalize Capital.com's display names (e.g., "Bitcoin / US Dollar")
        // into our ticker format (e.g., "BTC/USD") so they match what users
        // type in the Discipline strategy pair selector and Settings custom pair input.
        const TICKER_MAP: Record<string, string> = {
          'BITCOIN / US DOLLAR': 'BTC/USD',
          'BITCOIN / US DOLLAR (WALLET)': 'BTC/USD',
          'BITCOIN / EURO': 'BTC/EUR',
          'BITCOIN / BRITISH POUND': 'BTC/GBP',
          'ETHEREUM / US DOLLAR': 'ETH/USD',
          'ETHEREUM / US DOLLAR (WALLET)': 'ETH/USD',
          'ETHEREUM / EURO': 'ETH/EUR',
          'ETHEREUM / BRITISH POUND': 'ETH/GBP',
          'LITECOIN / US DOLLAR': 'LTC/USD',
          'RIPPLE / US DOLLAR': 'XRP/USD',
          'CARDANO / US DOLLAR': 'ADA/USD',
          'SOLANA / US DOLLAR': 'SOL/USD',
          'POLKADOT / US DOLLAR': 'DOT/USD',
          'CHAINLINK / US DOLLAR': 'LINK/USD',
          'DOGECOIN / US DOLLAR': 'DOGE/USD',
          'AVALANCHE / US DOLLAR': 'AVAX/USD',
          'POLYGON / US DOLLAR': 'MATIC/USD',
          'STELLAR / US DOLLAR': 'XLM/USD',
          'TRON / US DOLLAR': 'TRX/USD',
          'MONERO / US DOLLAR': 'XMR/USD',
          'EOS / US DOLLAR': 'EOS/USD',
          'DASH / US DOLLAR': 'DASH/USD',
          'TEZOS / US DOLLAR': 'XTZ/USD',
          'NEO / US DOLLAR': 'NEO/USD',
          'IOTA / US DOLLAR': 'IOTA/USD',
          'VECHAIN / US DOLLAR': 'VET/USD',
          'ALGORAND / US DOLLAR': 'ALGO/USD',
          'UNISWAP / US DOLLAR': 'UNI/USD',
          'PEPE / US DOLLAR': 'PEPE/USD',
          'APT / US DOLLAR': 'APT/USD',
          'SUI / US DOLLAR': 'SUI/USD',
          'ARBITRUM / US DOLLAR': 'ARB/USD',
          'OPTIMISM / US DOLLAR': 'OP/USD',
          'NEAR PROTOCOL / US DOLLAR': 'NEAR/USD',
          'COSMOS / US DOLLAR': 'ATOM/USD',
          'FILECOIN / US DOLLAR': 'FIL/USD',
          'AAVE / US DOLLAR': 'AAVE/USD',
          'CRV / US DOLLAR': 'CRV/USD',
          'SHIBA INU / US DOLLAR': 'SHIB/USD',
          'WBTC / US DOLLAR': 'WBTC/USD',
          'WRAPPED BITCOIN / US DOLLAR': 'WBTC/USD',
        };

        const normalizeDisplayName = (rawName: string): string => {
          const upper = rawName.trim().toUpperCase();
          
          // Check if we have a direct ticker mapping for this display name
          if (TICKER_MAP[upper]) return TICKER_MAP[upper];
          
          // Check if name is already in ticker format (e.g., "EUR/USD", "BTC/USD")
          if (/^[A-Z0-9]{2,6}\/[A-Z0-9]{2,6}$/.test(upper)) return upper;
          
          // Check if name is in "BASE / QUOTE" format with spaces (Capital.com default)
          const spacedMatch = upper.match(/^([A-Z0-9\s]{2,20})\s*\/\s*([A-Z0-9\s]{2,20})$/);
          if (spacedMatch) {
            const base = spacedMatch[1].trim();
            const quote = spacedMatch[2].trim();
            
            // Map quote currency names
            const quoteMap: Record<string, string> = {
              'US DOLLAR': 'USD',
              'DOLLAR': 'USD',
              'EURO': 'EUR',
              'BRITISH POUND': 'GBP',
              'POUND': 'GBP',
              'JAPANESE YEN': 'JPY',
              'YEN': 'JPY',
              'AUSTRALIAN DOLLAR': 'AUD',
              'CANADIAN DOLLAR': 'CAD',
              'SWISS FRANC': 'CHF',
              'NEW ZEALAND DOLLAR': 'NZD',
            };
            
            const quoteCurrency = quoteMap[quote] || quote.substring(0, 3);
            
            // For base, try to map common crypto names
            const baseMap: Record<string, string> = {
              'BITCOIN': 'BTC',
              'ETHEREUM': 'ETH',
              'LITECOIN': 'LTC',
              'RIPPLE': 'XRP',
              'CARDANO': 'ADA',
              'SOLANA': 'SOL',
              'POLKADOT': 'DOT',
              'CHAINLINK': 'LINK',
              'DOGECOIN': 'DOGE',
              'AVALANCHE': 'AVAX',
              'POLYGON': 'MATIC',
              'STELLAR': 'XLM',
              'TRON': 'TRX',
              'MONERO': 'XMR',
              'TEZOS': 'XTZ',
              'VECHAIN': 'VET',
              'ALGORAND': 'ALGO',
              'UNISWAP': 'UNI',
              'NEAR PROTOCOL': 'NEAR',
              'COSMOS': 'ATOM',
              'FILE COIN': 'FIL',
              'FILECOIN': 'FIL',
              'WRAPPED BITCOIN': 'WBTC',
              'SHIBA INU': 'SHIB',
              'ARBITRUM': 'ARB',
              'OPTIMISM': 'OP',
              'POLYGON MATIC': 'MATIC',
            };
            
            const baseCurrency = baseMap[base] || base;
            
            return `${baseCurrency}/${quoteCurrency}`;
          }
          
          // Try to extract from EPIC (e.g., "CS.D.BTCUSD.TODAY.IP" -> "BTC/USD")
          const epicMatch = upper.match(/CS\.D\.([A-Z0-9]{6})/);
          if (epicMatch) {
            const epic = epicMatch[1];
            if (epic === 'GOLD' || epic === 'SILVER') return `XAU/USD`;
            return epic.substring(0, 3) + '/' + epic.substring(3);
          }
          
          // If we can't normalize, return the original
          // The frontend will still display it, but users should search by ticker
          return upper;
        };

        // Odbaci futures/wallet kripto varijante (BTCF/USD, BTCW/USD, ...) —
        // zbunjujuće su u izboru parova i nepotrebne za praćenje.
        const filteredMarkets = allMarkets.filter((m: any) => {
          const rawName = m.instrumentName || m.name || '';
          const epic = m.epic || m.instrumentId || '';
          const type = m.instrumentType || m.marketType || '';
          return !isFuturesOrWalletCrypto(rawName, epic, type);
        });
        const droppedCryptoCount = allMarkets.length - filteredMarkets.length;
        if (droppedCryptoCount > 0) {
          strapi.log.info(
            `[AITrader] Filtered out ${droppedCryptoCount} futures/wallet crypto instrument(s) from the pairs list`
          );
        }

        const mapped = filteredMarkets.map((m: any) => {
          const rawName = m.instrumentName || m.name || m.epic;
          const normalizedName = normalizeDisplayName(rawName);
          
          return {
            epic: m.epic || m.instrumentId,
            name: normalizedName,  // Use normalized ticker format!
            // Also store the original display name for searchability
            displayName: rawName,
            category: (m.instrumentType || m.marketType || 'other').toLowerCase(),
            currency: m.currency,
          };
        });

        // Merge: keep defaults + add any new ones from Capital
        const existingEpics = new Set(pairs.map(p => p.epic));
        for (const m of mapped) {
          if (!existingEpics.has(m.epic)) {
            pairs.push(m);
            existingEpics.add(m.epic);
          }
        }

        // ========== SEED CRYPTO CACHE ==========
        // Share Capital.com's instrument categorization with market-hours service
        // so crypto pairs are correctly identified as 24/7 markets
        try {
          const { seedCryptoCache } = await import('../../agent/services/market-hours.js');
          const cryptoNames = allMarkets
            .filter((m: any) => {
              const type = (m.instrumentType || m.marketType || '').toLowerCase();
              return type === 'cryptocurrencies' || type === 'crypto' || type === 'cryptocurrency';
            })
            .map((m: any) => m.instrumentName || m.name || m.epic || '')
            .filter(Boolean);
          if (cryptoNames.length > 0) {
            seedCryptoCache(cryptoNames);
            strapi.log.info(`[AITrader] Seeded crypto cache with ${cryptoNames.length} instruments from Capital.com`);
          }
        } catch {
          // Non-critical — fallback pattern matching will be used
        }
        // ========== END CRYPTO CACHE SEED ==========
      } catch (apiErr: any) {
        strapi.log.warn(`[AITrader] Could not fetch pairs from Capital.com: ${apiErr.message}. Using defaults.`);
        // Fall back to defaults
      }

      // Apply filters
      if (search) {
        pairs = pairs.filter(p => {
          const pAny = p as any; // displayName may not be in the type
          return p.name.toLowerCase().includes(search) ||
            p.epic.toLowerCase().includes(search) ||
            p.category.toLowerCase().includes(search) ||
            (pAny.displayName && pAny.displayName.toLowerCase().includes(search));
        });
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

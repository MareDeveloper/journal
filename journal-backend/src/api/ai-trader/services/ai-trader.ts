/**
 * AI Trader Service
 * Handles trade execution via Capital.com API
 * Only usable by the app owner (JOURNAL_USER_EMAIL)
 */

import 'dotenv/config';

// Use shared Capital.com auth module — same cache/locks as market-data.ts
import {
  executeWithRetry,
} from '../../agent/services/capital-auth';

// EPIC mapping (shared with market-data service)
const INSTRUMENT_EPICS: Record<string, string> = {
  'EUR/USD': 'EURUSD',
  'GBP/USD': 'GBPUSD',
  'XAU/USD': 'GOLD',
  'USD/JPY': 'USDJPY',
};

/**
 * Check if the user is the app owner
 */
async function isOwner(strapi: any, userId: number): Promise<boolean> {
  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId },
  });
  if (!dbUser) return false;
  const ownerEmail = process.env.JOURNAL_USER_EMAIL;
  return ownerEmail ? dbUser.email === ownerEmail : false;
}

/**
 * Resolve a user's numeric ID from various ID formats
 */
async function resolveUserId(strapi: any, user: any): Promise<number> {
  if (typeof user.id === 'number') return user.id;
  if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
    return parseInt(user.id, 10);
  }
  const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { documentId: user.id },
  });
  if (!userByDocId) throw new Error('User not found');
  return userByDocId.id;
}

// ================================================
// PUBLIC API
// ================================================

/**
 * Fetch account information (balance, available funds, currency)
 * Uses Capital.com GET /accounts endpoint
 */
export async function getAccountInfo(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<{
  balance: number;
  available: number;
  deposit: number;
  profitLoss: number;
  currency: string;
  environment: string;
}> {
  try {
    const response = await executeWithRetry<any>(
      strapi, userId, environment, 'accounts',
      (client) => client.get('/accounts')
    );

    // axios client.get() returns AxiosResponse — need to access .data for the actual payload
    const payload = response.data;

    const accounts = payload.accounts || payload;
    const account = Array.isArray(accounts) ? accounts[0] : accounts;

    if (!account) {
      throw new Error('No account data returned from Capital.com');
    }

    // Capital.com returns balance fields nested under a "balance" object
    const bal = account.balance || {};

    return {
      balance: bal.balance || 0,
      available: bal.available || bal.balance || 0,
      deposit: bal.deposit || 0,
      profitLoss: bal.profitLoss || bal.pnl || 0,
      currency: account.currency || 'USD',
      environment,
    };
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    strapi.log.error(`[AITrader] Failed to fetch account info: ${errorMsg}`);
    throw new Error(errorMsg);
  }
}

/**
 * Place a market order (BUY or SELL) with optional SL and TP
 */
export async function executeTrade(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  params: {
    pair: string;
    direction: 'BUY' | 'SELL';
    size: number;
    stopLoss?: number;
    takeProfit?: number;
  }
): Promise<{
  dealReference: string;
  positionId?: string;
  status: string;
  reason?: string;
}> {
  const epic = INSTRUMENT_EPICS[params.pair];
  if (!epic) {
    throw new Error(`Unsupported pair: ${params.pair}. Supported: ${Object.keys(INSTRUMENT_EPICS).join(', ')}`);
  }

  // Build payload for POST /positions (Capital.com API for opening a market position)
  const orderPayload: any = {
    epic,
    direction: params.direction,
    size: params.size,
  };

  // SL/TP are set as stopLevel and profitLevel (price-level based), per Capital.com API spec
  if (params.stopLoss !== undefined) {
    orderPayload.stopLevel = params.stopLoss;
  }
  if (params.takeProfit !== undefined) {
    orderPayload.profitLevel = params.takeProfit;
  }

  try {
    strapi.log.info(`[AITrader] Sending order: epic=${epic}, dir=${params.direction}, size=${params.size}, SL=${params.stopLoss}, TP=${params.takeProfit}`);
    strapi.log.info(`[AITrader] Order payload: ${JSON.stringify(orderPayload)}`);

    const response = await executeWithRetry<any>(
      strapi, userId, environment, `positions/${params.pair}`,
      (client) => {
        strapi.log.info(`[AITrader] POST ${client.defaults?.baseURL}/positions`);
        return client.post('/positions', orderPayload);
      }
    );

    // axios client.post() returns AxiosResponse — need to access .data
    const payload = response.data;
    const dealReference = payload.dealReference || '';
    const positionId = payload.positionId || payload.dealId || '';

    strapi.log.info(`[AITrader] Trade executed: ${params.direction} ${params.size} ${params.pair} (env: ${environment}) - dealRef: ${dealReference}`);

    return { dealReference, positionId, status: 'ACCEPTED' };
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    strapi.log.error(`[AITrader] Trade execution failed: ${errorMsg}`);
    if (error.response) {
      strapi.log.error(`[AITrader] Status: ${error.response.status}, data: ${JSON.stringify(error.response.data)}`);
    } else if (error.request) {
      strapi.log.error(`[AITrader] No response received from Capital.com`);
    }
    return { dealReference: '', status: 'REJECTED', reason: errorMsg };
  }
}

/**
 * Get currently open positions
 */
export async function getOpenPositions(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<any[]> {
  try {
    const response = await executeWithRetry<any>(
      strapi, userId, environment, 'positions',
      (client) => client.get('/positions')
    );

    // axios client.get() returns AxiosResponse — need to access .data for the actual payload
    const payload = response.data;
    const positions = payload.positions || [];

    return positions.map((p: any) => ({
      positionId: p.position?.dealId || p.position?.positionId,
      pair: p.market?.instrumentName || p.position?.epic,
      direction: p.position?.direction,
      size: p.position?.size,
      entryLevel: p.position?.level,
      stopLoss: p.position?.stopLevel,      // Capital.com uses stopLevel not stopLoss
      takeProfit: p.position?.profitLevel,  // Capital.com uses profitLevel not takeProfit
      pnl: p.position?.upl || p.position?.pnl,
      pnlPercent: p.position?.pnlPcnt,
      currency: p.position?.currency,
      createdDate: p.position?.createdDate || p.position?.createdDateUTC,
    }));
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    strapi.log.error(`[AITrader] Failed to fetch positions: ${errorMsg}`);
    throw new Error(errorMsg);
  }
}

/**
 * Close an open position by its position ID
 */
export async function closePosition(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  positionId: string,
  size?: number
): Promise<{
  dealReference: string;
  status: string;
  reason?: string;
}> {
  try {
    const payload: any = {};
    if (size) payload.size = size;

    const response = await executeWithRetry<any>(
      strapi, userId, environment, `close/${positionId}`,
      (client) => client.delete(`/positions/${positionId}`, { data: Object.keys(payload).length > 0 ? payload : undefined })
    );

    // axios client.delete() returns AxiosResponse — need to access .data
    const closePayload = response.data;
    return { dealReference: closePayload.dealReference || '', status: 'CLOSED' };
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    return { dealReference: '', status: 'REJECTED', reason: errorMsg };
  }
}

/**
 * Modify stop loss and take profit on an existing position
 */
export async function modifyPosition(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  positionId: string,
  params: {
    stopLoss?: number;
    takeProfit?: number;
  }
): Promise<{
  status: string;
  reason?: string;
}> {
  const payload: any = {};
  if (params.stopLoss !== undefined) {
    payload.stopLevel = params.stopLoss;
  }
  if (params.takeProfit !== undefined) {
    payload.profitLevel = params.takeProfit;
  }

  if (Object.keys(payload).length === 0) {
    return { status: 'NO_CHANGE' };
  }

  try {
    await executeWithRetry<any>(
      strapi, userId, environment, `modify/${positionId}`,
      (client) => client.put(`/positions/${positionId}`, payload)
    );
    return { status: 'MODIFIED' };
  } catch (error: any) {
    const errorMsg = error.response?.data?.errorCode || error.message;
    return { status: 'REJECTED', reason: errorMsg };
  }
}

export { isOwner, resolveUserId };

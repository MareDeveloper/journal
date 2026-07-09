/**
 * trade service
 */

import { factories } from '@strapi/strapi';
import axios from 'axios';
import 'dotenv/config';
import { decrypt } from '../../../utils/encryption';
import { capitalRateLimiter } from '../../agent/services/capital-auth';

const CAPITAL_API_BASE_URL = process.env.CAPITAL_API_BASE_URL + 'api/v1';
const CAPITAL_API_DEMO_URL = process.env.CAPITAL_DEMO_URL + 'api/v1';

/**
 * Authenticate with Capital.com using environment-specific URL.
 */
async function authenticate(strapi, credentials, baseUrl) {
    try {
        const response = await axios.post(`${baseUrl}/session`, {
            identifier: credentials.identifier,
            password: credentials.password
        }, {
            headers: {
                'X-CAP-API-KEY': credentials.apiKey,
                'Content-Type': 'application/json'
            }
        });

        return {
            securityToken: response.headers['x-security-token'],
            cstToken: response.headers['cst']
        };
    } catch (error) {
        strapi.log.error('Authentication failed:', error.response?.data || error.message);
        throw new Error('Authentication failed');
    }
}

/**
 * Create an API client bound to the specific environment URL.
 */
function createApiClient(auth, credentials, baseUrl) {
    return axios.create({
        baseURL: baseUrl,
        headers: {
            'X-CAP-API-KEY': credentials.apiKey,
            'Content-Type': 'application/json',
            'X-SECURITY-TOKEN': auth.securityToken,
            'CST': auth.cstToken
        }
    });
}

/**
 * Map Capital API "source" field to human-readable close reason.
 */
function mapCloseSource(source: string): string {
    const sourceMap: Record<string, string> = {
        'USER': 'Manual close',
        'SL': 'Stop Loss',
        'TP': 'Take Profit',
    };
    
    return sourceMap[source] || source;
}

export default factories.createCoreService('api::trade.trade', ({ strapi }) => ({
    async syncTrades() {
        try {
            const users = await strapi.db.query('plugin::users-permissions.user').findMany({
                where: { trading_provider: 'Capital' }
            });

            if (!users || users.length === 0) {
                strapi.log.info('No users with active trading provider found for sync.');
                return;
            }

            strapi.log.info(`Starting trade sync for ${users.length} users...`);

            for (const user of users) {
                try {
                    await this.syncUserTrades(user);
                } catch (userError) {
                    strapi.log.error(`Failed to sync trades for user ${user.username}: ${userError.message}`);
                }
            }

            strapi.log.info('Multi-user trade sync completed successfully');

        } catch (error) {
            strapi.log.error('Error during multi-user trade sync:', error.message);
        }
    },

    async syncUserTrades(user) {
        // Determine which environments to sync based on user's account_type preference
        const accountType = user.account_type || 'all';

        const environments: { type: string; baseUrl: string }[] = [];

        if (accountType === 'demo' || accountType === 'all') {
            environments.push({ type: 'demo', baseUrl: CAPITAL_API_DEMO_URL });
        }
        if (accountType === 'real' || accountType === 'all') {
            environments.push({ type: 'real', baseUrl: CAPITAL_API_BASE_URL });
        }

        if (environments.length === 0) {
            strapi.log.warn(`No environments to sync for user ${user.username} (account_type: ${accountType})`);
            return;
        }

        // Decrypt credentials (same credentials work for both demo and real with different URLs)
        const credentials = {
            apiKey: decrypt(user.api_key),
            identifier: decrypt(user.api_identifier),
            password: decrypt(user.api_password)
        };

        if (!credentials.apiKey || !credentials.identifier || !credentials.password) {
            throw new Error('Missing or invalid API credentials after decryption.');
        }

        // Sync from each environment
        for (const env of environments) {
            strapi.log.info(`Syncing ${env.type} trades for user: ${user.username}`);
            try {
                await this.syncFromEnvironment(user, credentials, env.type, env.baseUrl);
            } catch (envError) {
                strapi.log.error(`Failed to sync ${env.type} trades for ${user.username}: ${envError.message}`);
            }
        }
    },

    async syncFromEnvironment(user, credentials, accountType: string, baseUrl: string) {
        const auth = await authenticate(strapi, credentials, baseUrl);
        const apiClient = createApiClient(auth, credentials, baseUrl);

        // Capital.com API only returns transactions within the last 24 hours.
        // We look back 24 hours to match the API's actual data window.
        // Trades are synced every 30 minutes via cron, so no trade closed within
        // the last 24 hours should be missed (the CRON runs frequently enough).
        const toDate = new Date();
        const fromDate = new Date();
        fromDate.setHours(fromDate.getHours() - 24);

        const formatDate = (date) => date.toISOString().split('.')[0];

        // ⚠️ Rate-limited API call
        await capitalRateLimiter.acquire();
        const resTransactions = await apiClient.get('/history/transactions', {
            params: { from: formatDate(fromDate), to: formatDate(toDate), type: 'TRADE' }
        });

        const transactions = resTransactions.data.transactions || [];
        strapi.log.info(`Fetched ${transactions.length} ${accountType} transactions for ${user.username}`);

        // Important: Also fetch open positions to check which AI Monitor/AI Trader trades
        // are still open on Capital.com. We'll use this to detect if a position has been
        // closed by SL, TP, or manual close outside our system.
        let openPositionIds = new Set<string>();
        try {
            // ⚠️ Rate-limited API call
            await capitalRateLimiter.acquire();
            const positionsRes = await apiClient.get('/positions');
            const positions = positionsRes.data.positions || [];
            // Capital.com returns position.dealId as the unique identifier
            for (const p of positions) {
                if (p.position?.dealId) {
                    openPositionIds.add(p.position.dealId);
                }
            }
            strapi.log.info(`[Sync] User ${user.username}: ${openPositionIds.size} open positions on Capital.com`);
        } catch (e) {
            strapi.log.warn(`[Sync] Could not fetch open positions for ${user.username}: ${e.message}`);
        }

        // Check for existing trades with same external_id AND same account_type
        // to skip creating duplicates. We check both by trans.reference (the default
        // external_id used by sync) AND by any trades whose external_id we've updated
        // in a previous sync run (auto-executed trades that were matched and updated).
        const transactionRefs = transactions.map(t => t.reference);
        const existingTradesByExternalId = await strapi.entityService.findMany('api::trade.trade', {
            filters: { 
                external_id: { $in: transactionRefs },
                owner: { id: user.id },
                account_type: accountType as 'demo' | 'real'
            }
        });
        const existingIdsByRef = new Set(existingTradesByExternalId.map(t => t.external_id));

        // Build a map from external_id → trade for quick lookup by Strategy A.
        // Also track which transaction refs are already taken, so Strategy B doesn't
        // match an open trade to the wrong transaction.
        const existingTradeByRef = new Map<string, any>();
        for (const t of existingTradesByExternalId) {
            if (t.external_id) {
                existingTradeByRef.set(t.external_id, t);
            }
        }

        // Also fetch all trades (open AND closed) that match these transaction references
        // via instrument_name, so we can detect trades that were auto-executed, then
        // matched by Strategy B in a previous sync (which updated their external_id).
        const allUserTrades = await strapi.db.query('api::trade.trade').findMany({
            where: {
                owner: { id: user.id },
                account_type: accountType,
            },
        });
        const allExternalIds = new Set(allUserTrades.map(t => t.external_id).filter(Boolean));

        // Load ALL open trades for this user+account_type that were created by the system
        // (AI Monitor auto-execute, AI Trader frontend), so we can update them when
        // Capital.com transactions show they've been closed.
        const openSystemTrades = await strapi.db.query('api::trade.trade').findMany({
            where: {
                owner: { id: user.id },
                account_type: accountType,
                status_type: 'open',
            },
        });
        strapi.log.info(`[Sync] User ${user.username}: ${openSystemTrades.length} open local trades that may need closing`);

        for (const trans of transactions) {
            if (!trans.dealId) continue;

            const transReference = trans.reference;
            const transDealId = trans.dealId;
            const isClosedOnCapital = !openPositionIds.has(transDealId);
            const isTradeClosed = trans.status === 'CLOSED' || (trans as any).status === 'closed';

            // --- STEP 1: Try to UPDATE an existing trade that matches this transaction ---
            // This handles the case where AI Monitor auto-executed a trade and now Capital.com
            // shows it as closed (via transactions history).
            // We match by instrument_name + dealId proximity (the transaction has a different
            // reference than the original positionId used by AI Monitor).
            
            let matchedLocalTrade = null;

            // Strategy A: Match by external_id directly (if it matches the transaction reference)
            if (existingIdsByRef.has(transReference)) {
                matchedLocalTrade = existingTradeByRef.get(transReference) || null;
            }

            // Strategy B: Match by instrument_name with any existing trade (open OR closed)
            // The AI Monitor creates trades with external_id = positionId (not transaction reference).
            // So we need to find the trade by instrument name and check proximity.
            // We check ALL user trades (not just open ones) because in rare cases a trade
            // might have been matched in a previous sync without updating external_id.
            if (!matchedLocalTrade && (isTradeClosed || isClosedOnCapital)) {
                const instrumentName = trans.instrumentName || '';
                // Map instrument name if needed
                const epicToPair: Record<string, string> = {
                    'EURUSD': 'EUR/USD',
                    'GBPUSD': 'GBP/USD',
                    'GOLD': 'XAU/USD',
                    'USDJPY': 'USD/JPY',
                };
                const pairName = epicToPair[instrumentName] || instrumentName;

                // Build set of transaction references from the current Capital.com batch.
                // This prevents Strategy B from matching a trade that was ALREADY matched
                // to a DIFFERENT transaction in a previous sync run.
                const allTransactionRefs = new Set(transactions.map(t => t.reference));
                
                // First try: match open trades (most common case - trade still open in journal)
                const openCandidates = openSystemTrades.filter(t => 
                    t.instrument_name === pairName || t.instrument_name === instrumentName
                );

                if (openCandidates.length > 0) {
                    // Take the most recent open trade for this instrument
                    matchedLocalTrade = openCandidates.sort((a, b) => 
                        new Date(b.entry_time || b.createdAt).getTime() - new Date(a.entry_time || a.createdAt).getTime()
                    )[0];
                } else {
                    // Second try: check ALL trades (including closed) to prevent duplicates.
                    // This catches the case where a previous sync matched a trade (via
                    // Strategy B) but didn't update external_id properly — however, we
                    // must ensure we don't match the SAME trade to MULTIPLE transactions.
                    //
                    // CRITICAL RULE: If a trade already has an external_id that matches
                    // ANOTHER transaction in this current batch, we skip it. This prevents
                    // the bug where trade #1549 (GOLD) gets matched to transaction A at 12:10
                    // and then to transaction B (different GOLD trade) at 12:20.
                    const allCandidates = allUserTrades.filter(t => 
                        (t.instrument_name === pairName || t.instrument_name === instrumentName) &&
                        t.external_id !== transReference && // Not already matched to THIS transaction
                        (!t.external_id || !allTransactionRefs.has(t.external_id)) // Not matched to ANY transaction in this batch
                    );
                    
                    if (allCandidates.length > 0) {
                        // Sort by entry_time descending, take most recent
                        const sorted = allCandidates.sort((a, b) => 
                            new Date(b.entry_time || b.createdAt).getTime() - new Date(a.entry_time || a.createdAt).getTime()
                        );
                        const bestMatch = sorted[0];
                        
                        // Only match if the trade's entry time is close to the transaction time
                        // (within 7 days). This prevents false matches across months.
                        const transDate = new Date(trans.dateUtc || trans.date);
                        const entryTime = new Date(bestMatch.entry_time || bestMatch.createdAt);
                        const daysDiff = Math.abs(transDate.getTime() - entryTime.getTime()) / (1000 * 60 * 60 * 24);
                        
                        if (daysDiff <= 7) {
                            matchedLocalTrade = bestMatch;
                            strapi.log.info(`[Sync] Strategy B (closed candidate) matched trade #${bestMatch.id} for transaction ${transReference} (${trans.instrumentName}) — entry was ${daysDiff.toFixed(1)} days before transaction`);
                        } else {
                            strapi.log.info(`[Sync] Strategy B found candidate trade #${bestMatch.id} for ${transReference} but entry is ${daysDiff.toFixed(1)} days before — too far, skipping`);
                        }
                    }
                }
            }

            // If we found a matching local open trade and it's closed on Capital, UPDATE it
            if (matchedLocalTrade && (isTradeClosed || isClosedOnCapital)) {
                strapi.log.info(`[Sync] Found matching open trade #${matchedLocalTrade.id} for transaction ${transReference} (${trans.instrumentName}). Updating with close data...`);

                let closeReason = trans.note || 'Trade closed';
                let profitLoss = parseFloat(trans.size) || 0;
                let tradeUpdateData: any = {
                    status_type: 'closed',
                    close_reason: closeReason,
                    profit_loss: profitLoss,
                };

                const parseDate = (dStr) => {
                    if (!dStr) return null;
                    return new Date(dStr.endsWith('Z') ? dStr : dStr + 'Z');
                };

                const transDate = parseDate(trans.dateUtc || trans.date);
                if (transDate) {
                    tradeUpdateData.exit_time = transDate;
                }

                // Fetch activity details to get exit price and better close reason
                try {
                    let allActivities = [];
                    let toDateWindow = new Date((transDate || new Date()).getTime() + 1 * 60 * 60 * 1000);
                    const maxDaysBack = 30;

                    for (let i = 0; i < maxDaysBack; i++) {
                        const fromDateWindow = new Date(toDateWindow.getTime() - 24 * 60 * 60 * 1000);

                        try {
                            // ⚠️ Rate-limited API call (acquire token before each activity fetch)
                            await capitalRateLimiter.acquire();
                            const activityRes = await apiClient.get('/history/activity', {
                                params: {
                                    from: formatDate(fromDateWindow),
                                    to: formatDate(toDateWindow),
                                    dealId: transDealId,
                                    detailed: true
                                }
                            });

                            const activities = activityRes.data.activities || [];
                            if (activities.length > 0) {
                                allActivities.push(...activities);
                                const posActs = allActivities.filter(a => (a.type === 'POSITION' || a.type === 'TRADE') && a.status === 'ACCEPTED');
                                if (posActs.length >= 2) break;
                            }
                        } catch (e) {
                            if (e.response?.data?.errorCode !== 'error.invalid.daterange') {
                                strapi.log.warn(`Error fetching activity for close update: ${e.message}`);
                            }
                        }
                        toDateWindow = fromDateWindow;
                    }

                    const closeActivities = allActivities
                        .filter(a => (a.type === 'POSITION' || a.type === 'TRADE') && a.status === 'ACCEPTED')
                        .sort((a, b) => parseDate(a.dateUTC || a.date).getTime() - parseDate(b.dateUTC || b.date).getTime());

                    if (closeActivities.length >= 2) {
                        // We have both open and close activity
                        const openActivity = closeActivities[0];
                        const closeActivity = closeActivities[closeActivities.length - 1];

                        // Only set entry data if the trade doesn't have it yet
                        if (!matchedLocalTrade.entry_price || matchedLocalTrade.entry_price === 0) {
                            tradeUpdateData.entry_price = openActivity.details.level;
                            tradeUpdateData.direction = openActivity.details.direction;
                            tradeUpdateData.lot_size = openActivity.details.size;
                        }
                        if (!matchedLocalTrade.entry_time) {
                            tradeUpdateData.entry_time = new Date(openActivity.dateUTC || openActivity.date);
                        }

                        tradeUpdateData.exit_price = closeActivity.details.level;
                        if (!tradeUpdateData.exit_time) {
                            tradeUpdateData.exit_time = new Date(closeActivity.dateUTC || closeActivity.date);
                        }

                        if (closeActivity.source) {
                            tradeUpdateData.close_reason = mapCloseSource(closeActivity.source);
                        }
                    } else if (closeActivities.length === 1) {
                        const activity = closeActivities[0];
                        tradeUpdateData.exit_price = activity.details.level;
                        if (!matchedLocalTrade.entry_price || matchedLocalTrade.entry_price === 0) {
                            tradeUpdateData.entry_price = activity.details.openPrice || activity.details.level;
                            tradeUpdateData.direction = activity.details.direction;
                            tradeUpdateData.lot_size = activity.details.size;
                        }
                        if (activity.source) {
                            tradeUpdateData.close_reason = mapCloseSource(activity.source);
                        }
                    }
                } catch (err) {
                    strapi.log.warn(`[Sync] Could not fetch detailed activity for close update of ${transReference}: ${err.message}`);
                }

                // IMPORTANT: Also update external_id to this transaction's reference
                // so that future syncs can find this trade by external_id and won't
                // create duplicates. The auto-executed trade was created with
                // external_id = positionId, but the transaction reference is different.
                tradeUpdateData.external_id = transReference;

                // Do the UPDATE
                await strapi.db.query('api::trade.trade').update({
                    where: { id: matchedLocalTrade.id },
                    data: tradeUpdateData,
                });
                strapi.log.info(`[Sync] ✅ Updated trade #${matchedLocalTrade.id} (${trans.instrumentName}): status=closed, exit_price=${tradeUpdateData.exit_price}, profit_loss=${tradeUpdateData.profit_loss}, close_reason=${tradeUpdateData.close_reason}, external_id=${transReference}`);

                // Remove from openSystemTrades so we don't try to match it again
                const idx = openSystemTrades.findIndex(t => t.id === matchedLocalTrade.id);
                if (idx >= 0) openSystemTrades.splice(idx, 1);

                continue; // Skip creating a new trade entry
            }

            // --- STEP 2: Create new trade if no duplicate exists ---
            // Check both existingIdsByRef (from the initial query) AND allExternalIds
            // (which includes trades whose external_id was updated in a previous sync run
            // to match this transaction's reference via Strategy B).
            if (existingIdsByRef.has(transReference) || allExternalIds.has(transReference)) {
                strapi.log.info(`[Sync] Skipping duplicate creation for ${transReference}: trade already exists (external_id match)`);
                continue;
            }

            let closeReason = trans.note;

            // Map Capital.com epic format (e.g., "EURUSD", "GOLD") to pair format (e.g., "EUR/USD", "XAU/USD")
            // so that manually executed trades display consistently with AI Monitor/AI Trader trades.
            const epicToPair: Record<string, string> = {
                'EURUSD': 'EUR/USD',
                'GBPUSD': 'GBP/USD',
                'GOLD': 'XAU/USD',
                'USDJPY': 'USD/JPY',
            };
            const pairName = epicToPair[trans.instrumentName] || trans.instrumentName;

            let tradeData: any = {
                external_id: transReference,
                instrument_name: pairName,
                profit_loss: parseFloat(trans.size),
                currency: trans.currency,
                close_reason: closeReason,
                status_type: trans.status,
                account_type: accountType as 'demo' | 'real',
                publishedAt: new Date(),
                owner: user.id
            };

            const parseDate = (dStr) => {
                if (!dStr) return null;
                return new Date(dStr.endsWith('Z') ? dStr : dStr + 'Z');
            };

            const transDate = parseDate(trans.dateUtc || trans.date);

            try {
                let allActivities = [];
                let toDateWindow = new Date(transDate.getTime() + 1 * 60 * 60 * 1000); 
                const maxDaysBack = 30;

                for (let i = 0; i < maxDaysBack; i++) {
                    const fromDateWindow = new Date(toDateWindow.getTime() - 24 * 60 * 60 * 1000);
                    
                    try {
                        // ⚠️ Rate-limited API call (acquire token before each activity fetch)
                        await capitalRateLimiter.acquire();
                        const activityRes = await apiClient.get('/history/activity', {
                            params: {
                                from: formatDate(fromDateWindow),
                                to: formatDate(toDateWindow),
                                dealId: trans.dealId,
                                detailed: true
                            }
                        });

                        const activities = activityRes.data.activities || [];
                        if (activities.length > 0) {
                            allActivities.push(...activities);
                            const posActs = allActivities.filter(a => (a.type === 'POSITION' || a.type === 'TRADE') && a.status === 'ACCEPTED');
                            if (posActs.length >= 2) break;
                        }
                    } catch (e) {
                        if (e.response?.data?.errorCode !== 'error.invalid.daterange') {
                            strapi.log.warn(`Error fetching activity window for ${user.username}: ${e.message}`);
                        }
                    }
                    toDateWindow = fromDateWindow;
                }

                const positionActivities = allActivities
                    .filter(a => (a.type === 'POSITION' || a.type === 'TRADE') && a.status === 'ACCEPTED')
                    .sort((a, b) => parseDate(a.dateUTC || a.date).getTime() - parseDate(b.dateUTC || b.date).getTime());

                if (positionActivities.length >= 2) {
                    const openActivity = positionActivities[0];
                    const closeActivity = positionActivities[positionActivities.length - 1];
                    tradeData.entry_price = openActivity.details.level;
                    tradeData.entry_time = new Date(openActivity.dateUTC || openActivity.date);
                    tradeData.exit_price = closeActivity.details.level;
                    tradeData.exit_time = new Date(closeActivity.dateUTC || closeActivity.date);
                    tradeData.lot_size = openActivity.details.size;
                    tradeData.direction = openActivity.details.direction;

                    if (closeActivity.source) {
                        closeReason = mapCloseSource(closeActivity.source);
                    }
                } else if (positionActivities.length === 1) {
                    const closeActivity = positionActivities[0];
                    tradeData.entry_price = closeActivity.details.openPrice || closeActivity.details.level;
                    tradeData.exit_price = closeActivity.details.level;
                    tradeData.lot_size = closeActivity.details.size;
                    tradeData.direction = closeActivity.details.direction;
                    const closeDate = parseDate(closeActivity.dateUTC || closeActivity.date);
                    tradeData.exit_time = closeDate;
                    tradeData.entry_time = closeDate;

                    if (closeActivity.source) {
                        closeReason = mapCloseSource(closeActivity.source);
                    }
                } else {
                    tradeData.entry_time = transDate;
                    tradeData.exit_time = transDate;
                }
                
                tradeData.close_reason = closeReason;

            } catch (err) {
                strapi.log.error(`Failed to fetch activity for user ${user.username}, deal ${trans.dealId}: ${err.message}`);
                continue; 
            }

            const newTrade = await strapi.entityService.create('api::trade.trade', { data: tradeData });
            strapi.log.info(`Saved ${accountType} trade ${trans.reference} (id=${newTrade.id}) for ${user.username}`);

        }
    }
}));

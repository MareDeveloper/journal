/**
 * trade service
 */

import { factories } from '@strapi/strapi';
import axios from 'axios';
import 'dotenv/config';
import { decrypt } from '../../../utils/encryption';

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

        const toDate = new Date();
        const fromDate = new Date();
        fromDate.setDate(fromDate.getDate() - 3);

        const formatDate = (date) => date.toISOString().split('.')[0];

        const resTransactions = await apiClient.get('/history/transactions', {
            params: { from: formatDate(fromDate), to: formatDate(toDate), type: 'TRADE' }
        });

        const transactions = resTransactions.data.transactions || [];
        strapi.log.info(`Fetched ${transactions.length} ${accountType} transactions for ${user.username}`);

        // Check for existing trades with same external_id AND same account_type
        const existingTrades = await strapi.entityService.findMany('api::trade.trade', {
            filters: { 
                external_id: { $in: transactions.map(t => t.reference) },
                owner: { id: user.id },
                account_type: accountType as 'demo' | 'real'
            }
        });
        const existingIds = new Set(existingTrades.map(t => t.external_id));

        for (const trans of transactions) {
            if (existingIds.has(trans.reference) || !trans.dealId) continue;

            let closeReason = trans.note;

            let tradeData: any = {
                external_id: trans.reference,
                instrument_name: trans.instrumentName,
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

            await strapi.entityService.create('api::trade.trade', { data: tradeData });
            strapi.log.info(`Saved ${accountType} trade ${trans.reference} for ${user.username}`);
        }
    }
}));

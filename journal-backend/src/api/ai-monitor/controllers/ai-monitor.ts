/**
 * AI Monitor Controller
 * Manages AI-powered market monitoring settings and alerts
 */

import { isFuturesOrWalletCrypto } from '../../agent/services/market-hours';

export default ({ strapi }: { strapi: any }) => ({
  async getSettings(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const userId = await resolveNumericId(strapi, user.id);
    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    if (!dbUser) return ctx.notFound('User not found');

    // JSON polja mogu doci kao string iz baze, osiguraj da su pravi array
    const rawPairs = dbUser.ai_monitor_pairs;
    // Ukloni futures/wallet kripto varijante (BTCF/USD, BTCW/USD, ...) iz
    // sačuvanih parova — zbunjujuće su i nepotrebne za praćenje. Ovo čisti i
    // parove koje je korisnik ranije sačuvao pre nego što je filter uveden,
    // pa i Discipline (koja čita ove parove) automatski prikazuje čistu listu.
    const pairs: string[] = (Array.isArray(rawPairs) ? rawPairs : []).filter(
      (p: any) => !isFuturesOrWalletCrypto(String(p))
    );

    return {
      data: {
        enabled: dbUser.ai_monitor_enabled || false,
        interval: dbUser.ai_monitor_interval || 30,
        pairs,
        timeframe: dbUser.ai_monitor_timeframe || '15m',
        soundEnabled: dbUser.ai_monitor_sound !== false,
      },
    };
  },

  async updateSettings(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const userId = await resolveNumericId(strapi, user.id);
    const { enabled, interval, pairs, timeframe, soundEnabled } = ctx.request.body;

    const updateData: Record<string, any> = {};
    if (enabled !== undefined) updateData.ai_monitor_enabled = enabled;
    if (interval !== undefined) updateData.ai_monitor_interval = interval;
    if (pairs !== undefined) {
      // Osiguraj da se array cuva kao proper JSON za PostgreSQL
      const incoming = Array.isArray(pairs) ? pairs : JSON.parse(pairs);
      // Odbaci futures/wallet kripto pre čuvanja — nikad ih ne perzistiraj.
      updateData.ai_monitor_pairs = (Array.isArray(incoming) ? incoming : []).filter(
        (p: any) => !isFuturesOrWalletCrypto(String(p))
      );
    }
    if (timeframe !== undefined) updateData.ai_monitor_timeframe = timeframe;
    if (soundEnabled !== undefined) updateData.ai_monitor_sound = soundEnabled;

    await strapi.db.query('plugin::users-permissions.user').update({
      where: { id: userId },
      data: updateData,
    });

    return { ok: true, message: 'Monitoring settings saved' };
  },

  async getAlerts(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const userId = await resolveNumericId(strapi, user.id);

    const pending = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
      where: { user: userId, status: 'pending_review' },
      orderBy: { createdAt: 'desc' },
    });

    // Also include recently auto-executed alerts (last 5 minutes) so they show
    // as informational notifications in the bell without action buttons.
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const recentAutoExecuted = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
      where: {
        user: userId,
        status: 'executed',
        isAutoExecuted: true,
        executedAt: { $gte: fiveMinAgo },
      },
      orderBy: { createdAt: 'desc' },
    });

    const history = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
      where: { user: userId, status: { $in: ['executed', 'dismissed', 'expired'] } },
      orderBy: { createdAt: 'desc' },
      limit: 50,
    });

    // Merge pending + recent auto-executed — auto-executed are informational only
    const allActiveAlerts = [
      ...(pending || []).map(formatAlert),
      ...(recentAutoExecuted || []).map(formatAlert),
    ];

    // Count only non-auto-executed as "unread" (actionable)
    const actionableCount = allActiveAlerts.filter(a => !a.isAutoExecuted).length;

    return {
      data: {
        pending: allActiveAlerts,
        history: (history || []).map(formatAlert),
        unreadCount: actionableCount,
      },
    };
  },

  async updateAlert(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const { id } = ctx.params;
    const { action } = ctx.request.body;
    const userId = await resolveNumericId(strapi, user.id);

    const alert = await strapi.db.query('api::ai-monitor.ai-monitor').findOne({
      where: { id, user: userId },
    });

    if (!alert) return ctx.notFound('Alert not found');

    const status = action === 'dismiss' ? 'dismissed' : 'expired';

    await strapi.db.query('api::ai-monitor.ai-monitor').update({
      where: { id },
      data: { status },
    });

    return { ok: true, message: `Alert ${status}` };
  },

  async clearAllAlerts(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const userId = await resolveNumericId(strapi, user.id);

    // Find all active alerts for this user
    const alerts = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
      where: {
        user: userId,
        status: { $in: ['pending_review', 'executed'] },
      },
    });

    // Update each alert individually
    for (const alert of alerts) {
      await strapi.db.query('api::ai-monitor.ai-monitor').update({
        where: { id: alert.id },
        data: { status: 'dismissed' },
      });
    }

    return { ok: true, message: `Cleared ${alerts.length} alert(s)` };
  },

  async triggerCheck(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const userId = await resolveNumericId(strapi, user.id);
    const settings = await getMonitorSettings(strapi, userId);

    if (!settings.enabled || !settings.pairs.length) {
      return {
        ok: false,
        message: !settings.pairs.length
          ? 'No pairs selected for monitoring. Go to Settings → Trading Settings to add pairs.'
          : 'Monitoring is not enabled. Enable it in Settings → AI Monitor.'
      };
    }

    strapi.log.info(`[AI Monitor] Manual triggerCheck for user ${userId}: pairs=${settings.pairs.join(', ')}, timeframe=${settings.timeframe}`);

    const { checkPairForSetup } = await import('../services/ai-monitor.js');
    const alerts: any[] = [];
    const errors: string[] = [];

    for (const pair of settings.pairs) {
      try {
        const result = await checkPairForSetup(strapi, userId, pair, settings.timeframe);
        if (result) {
          const alert = await strapi.db.query('api::ai-monitor.ai-monitor').create({
            data: {
              user: userId,
              pair: result.pair,
              direction: result.direction,
              entryZone: result.entryZone,
              stopLoss: result.stopLoss,
              takeProfit: result.takeProfit,
              confidence: result.confidence,
              reasoning: result.reasoning,
              type: result.type,
              timeframe: settings.timeframe,
              status: 'pending_review',
              suggestedSize: result.suggestedSize || 1.0,
              riskAmount: result.riskAmount || 0,
              accountBalance: result.accountBalance || 0,
              riskPercent: result.riskPercent || 1.0,
              publishedAt: new Date(),
            },
          });
          alerts.push(formatAlert(alert));
          strapi.log.info(`[AI Monitor] ✅ Alert #${alert.id} created for ${pair}: ${result.direction}`);
        } else {
          strapi.log.info(`[AI Monitor] ⏭️ triggerCheck: No alert for ${pair} (checkPairForSetup returned null — no valid setup found)`);
        }
      } catch (err: any) {
        strapi.log.error(`[AI Monitor] ❌ triggerCheck: Check failed for ${pair}: ${err.message}`);
        strapi.log.error(`[AI Monitor] ❌ Stack: ${err.stack}`);
        errors.push(`${pair}: ${err.message}`);
      }
    }

    strapi.log.info(`[AI Monitor] triggerCheck complete: ${alerts.length} alert(s) created`);

    return {
      ok: true,
      message: alerts.length > 0
        ? `Created ${alerts.length} alert(s)`
        : `No valid setups found${errors.length > 0 ? ` (${errors.length} error(s))` : ''}`,
      alerts,
      details: {
        pairsChecked: settings.pairs.length,
        alertsCreated: alerts.length,
        errors: errors.length > 0 ? errors : undefined,
      },
    };
  },
});

async function resolveNumericId(strapi: any, id: any): Promise<number> {
  if (typeof id === 'number') return id;
  if (typeof id === 'string' && /^\d+$/.test(id)) return parseInt(id, 10);
  const user = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { documentId: id },
  });
  if (!user) throw new Error('User not found');
  return user.id;
}

export async function getMonitorSettings(strapi: any, userId: number) {
  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId },
  });
  const rawPairs = dbUser?.ai_monitor_pairs;
  const pairs: string[] = Array.isArray(rawPairs) ? rawPairs : [];
  return {
    enabled: dbUser?.ai_monitor_enabled || false,
    interval: dbUser?.ai_monitor_interval || 30,
    pairs,
    timeframe: dbUser?.ai_monitor_timeframe || '15m',
    soundEnabled: dbUser?.ai_monitor_sound !== false,
  };
}

export { resolveNumericId };

function formatAlert(alert: any) {
  return {
    id: alert.id,
    pair: alert.pair,
    direction: alert.direction,
    entryZone: alert.entryZone,
    stopLoss: alert.stopLoss,
    takeProfit: alert.takeProfit,
    confidence: alert.confidence,
    reasoning: alert.reasoning,
    type: alert.type,
    timeframe: alert.timeframe,
    status: alert.status,
    createdAt: alert.createdAt,
    suggestedSize: alert.suggestedSize || 1.0,
    riskAmount: alert.riskAmount || 0,
    accountBalance: alert.accountBalance || 0,
    riskPercent: alert.riskPercent || 1.0,
    isAutoExecuted: alert.isAutoExecuted || false,
  };
}

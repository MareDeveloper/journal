/**
 * AI Monitor Controller
 * Manages AI-powered market monitoring settings and alerts
 */

export default ({ strapi }: { strapi: any }) => ({
  async getSettings(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const userId = await resolveNumericId(strapi, user.id);
    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    if (!dbUser) return ctx.notFound('User not found');

    return {
      data: {
        enabled: dbUser.ai_monitor_enabled || false,
        interval: dbUser.ai_monitor_interval || 30,
        pairs: dbUser.ai_monitor_pairs || [],
        timeframe: dbUser.ai_monitor_timeframe || '15m',
        soundEnabled: dbUser.ai_monitor_sound !== false,
        onlyApproved: dbUser.ai_monitor_only_approved !== false,
      },
    };
  },

  async updateSettings(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const userId = await resolveNumericId(strapi, user.id);
    const { enabled, interval, pairs, timeframe, soundEnabled, onlyApproved } = ctx.request.body;

    const updateData: Record<string, any> = {};
    if (enabled !== undefined) updateData.ai_monitor_enabled = enabled;
    if (interval !== undefined) updateData.ai_monitor_interval = interval;
    if (pairs !== undefined) updateData.ai_monitor_pairs = pairs;
    if (timeframe !== undefined) updateData.ai_monitor_timeframe = timeframe;
    if (soundEnabled !== undefined) updateData.ai_monitor_sound = soundEnabled;
    if (onlyApproved !== undefined) updateData.ai_monitor_only_approved = onlyApproved;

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

    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const onlyApproved = dbUser?.ai_monitor_only_approved !== false;

    strapi.log.info(`[AI Monitor] 📋 getAlerts called for user ${userId}, onlyApproved=${onlyApproved}`);

    const pending = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
      where: { user: userId, status: 'pending_review' },
      orderBy: { createdAt: 'desc' },
    });

    const history = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
      where: { user: userId, status: { $in: ['executed', 'dismissed', 'expired'] } },
      orderBy: { createdAt: 'desc' },
      limit: 50,
    });

    strapi.log.info(`[AI Monitor] 📋 Raw DB results for user ${userId}: ${(pending || []).length} pending, ${(history || []).length} history`);

    if (pending && pending.length > 0) {
      pending.forEach(a => strapi.log.info(`[AI Monitor] 📋 Pending alert: id=${a.id}, pair=${a.pair}, direction=${a.direction}, entry="${a.entryZone}", SL="${a.stopLoss}", TP="${a.takeProfit}", confidence=${a.confidence}, type=${a.type}, status=${a.status}`));
    }

    if (history && history.length > 0) {
      history.forEach(a => strapi.log.info(`[AI Monitor] 📋 History alert: id=${a.id}, pair=${a.pair}, direction=${a.direction}, status=${a.status}`));
    }

    let pendingAlerts = (pending || []).map(formatAlert);

    // If onlyApproved is true, check the alert's type/reasoning for approval language
    // and only show alerts that the LLM actually approved
    if (onlyApproved) {
      const beforeCount = pendingAlerts.length;
      pendingAlerts = pendingAlerts.filter(a => {
        // An alert is considered "approved by LLM" if:
        // 1. It has a clear direction (BUY/SELL, not NEUTRAL)
        // 2. It has complete entry/stop/take levels
        // 3. Its type suggests an actual setup (not just "Market Analysis")
        const hasDirection = a.direction === 'BUY' || a.direction === 'SELL';
        const hasLevels = a.entryZone && a.stopLoss && a.takeProfit;
        const isRealSetup = a.type !== 'Market Analysis' || 
                           (a.confidence && a.confidence >= 50) ||
                           (a.reasoning && /approved|valid|setup|entry|bounce|rejection/i.test(a.reasoning));
        const keep = hasDirection && hasLevels && isRealSetup;
        if (!keep) {
          strapi.log.info(`[AI Monitor] 📋 FILTERING OUT alert id=${a.id}: hasDirection=${hasDirection}, hasLevels=${hasLevels}, isRealSetup=${isRealSetup}`);
        }
        return keep;
      });
      strapi.log.info(`[AI Monitor] 📋 onlyApproved filter: ${beforeCount} -> ${pendingAlerts.length} alerts`);
    }

    strapi.log.info(`[AI Monitor] 📋 Returning ${pendingAlerts.length} pending, ${(history || []).length} history alerts for user ${userId}`);

    return {
      data: {
        pending: pendingAlerts,
        history: (history || []).map(formatAlert),
        unreadCount: pendingAlerts.length,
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

  async triggerCheck(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized();

    const userId = await resolveNumericId(strapi, user.id);
    const settings = await getMonitorSettings(strapi, userId);

    if (!settings.enabled || !settings.pairs.length) {
      return { ok: false, message: 'Monitoring is not enabled or no pairs selected' };
    }

    strapi.log.info(`[AI Monitor] Manual triggerCheck for user ${userId}: pairs=${settings.pairs.join(', ')}, timeframe=${settings.timeframe}`);

    const { checkPairForSetup } = await import('../services/ai-monitor.js');
    const alerts: any[] = [];
    const errors: string[] = [];

    for (const pair of settings.pairs) {
      try {
        strapi.log.info(`[AI Monitor] 🖱️ triggerCheck: calling checkPairForSetup for ${pair}...`);
        const result = await checkPairForSetup(strapi, userId, pair, settings.timeframe);
        if (result) {
          strapi.log.info(`[AI Monitor] 🖱️ triggerCheck: creating alert for ${pair}: direction=${result.direction}, entry="${result.entryZone}", SL="${result.stopLoss}", TP="${result.takeProfit}"`);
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
  return {
    enabled: dbUser?.ai_monitor_enabled || false,
    interval: dbUser?.ai_monitor_interval || 30,
    pairs: dbUser?.ai_monitor_pairs || [],
    timeframe: dbUser?.ai_monitor_timeframe || '15m',
    soundEnabled: dbUser?.ai_monitor_sound !== false,
    onlyApproved: dbUser?.ai_monitor_only_approved !== false,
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
  };
}

/**
 * CRON TASKS
 *
 * AI Monitor:
 *   - Primarni monitoring radi preko Price Engine + WebSocket (real-time).
 *   - Ovo je FALLBACK: ako Price Engine nije aktivan (WS pao, restart, itd.),
 *     cron preuzima proveru svakih 5 minuta koristeći stari REST polling.
 *   - Kada Price Engine radi, cron se ne pokreće (ušteda resursa).
 *
 * Trade Sync:
 *   - Ostaje isti — sinhronizuje trejdove sa Capital.com u journal.
 */

export default {
  // ================================================
  // AI Monitor — Fallback (samo ako Price Engine ne radi)
  // ================================================
  '*/5 * * * *': async ({ strapi }) => {
    // Proveri da li Price Engine već radi (preko WebSocket-a ili polling-a)
    const priceEngine = (strapi as any).priceEngine;
    if (priceEngine && priceEngine.isActive) {
      // Price Engine aktivan — cron ne treba da duplira posao
      return;
    }

    // ============================================
    // FALLBACK: Price Engine nije aktivan
    // ============================================
    console.warn('[AI Monitor Cron] ⚠️ Price Engine inactive — falling back to REST polling...');

    try {
      const { runMonitoringCheck } = await import(
        `${__dirname}/../src/api/ai-monitor/services/ai-monitor.js`
      );
      const users = await strapi.db.query('plugin::users-permissions.user').findMany({
        where: {
          ai_monitor_enabled: true,
        },
      });

      for (const user of users) {
        const pairs = user.ai_monitor_pairs || [];
        if (pairs.length === 0) continue;

        try {
          await runMonitoringCheck(strapi, user.id);
        } catch (err: any) {
          console.error(`[AI Monitor Fallback] ❌ Error for user ${user.id}: ${err.message}`);
        }
      }
    } catch (err: any) {
      console.error('[AI Monitor Fallback] ❌ Fatal error:', err.message);
    }
  },

  // ================================================
  // Trade Sync — svakih 5 sati
  // ================================================
  '0 */5 * * *': async ({ strapi }) => {
    try {
      const tradeService = strapi.service('api::trade.trade');
      if (tradeService && typeof tradeService.syncTrades === 'function') {
        await tradeService.syncTrades();
      } else {
        console.warn('[Trade Sync Cron] Trade service or syncTrades method not available');
      }
    } catch (err) {
      console.error('[Trade Sync Cron] Error:', err.message);
    }
  },
};

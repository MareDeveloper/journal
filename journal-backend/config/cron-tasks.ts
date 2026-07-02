/**
 * CRON TASKS
 *
 * Trade Sync:
 *   - Sinhronizuje trejdove sa Capital.com u journal svakih 5 sati.
 *
 * AI Monitor:
 *   - Uklonjen — Price Engine (real-time, event-driven) je sada jedini
 *     mehanizam za monitoring. AI Monitor se poziva samo ručno (triggerCheck
 *     ruta) kada korisnik postavi AI upit za setup.
 */


export default {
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

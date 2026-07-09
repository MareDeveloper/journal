/**
 * CRON TASKS
 *
 * Trade Sync:
 *   - Sinhronizuje trejdove sa Capital.com u journal svakih 30 minuta
 *     (test faza — proveri da li uopšte radi).
 *
 * AI Monitor:
 *   - Uklonjen — Price Engine (real-time, event-driven) je sada jedini
 *     mehanizam za monitoring. AI Monitor se poziva samo ručno (triggerCheck
 *     ruta) kada korisnik postavi AI upit za setup.
 */


export default {
  // ================================================
  // Trade Sync — svakih 10 minuta
  // Capital API limitira transakcije na poslednjih 24h,
  // pa češći sync osigurava da ništa ne promakne.
  // ================================================
  '*/10 * * * *': async ({ strapi }) => {
    try {
      const tradeService = strapi.service('api::trade.trade');
      if (tradeService && typeof tradeService.syncTrades === 'function') {
        strapi.log.info('[Trade Sync Cron] ⏰ Starting trade sync...');
        await tradeService.syncTrades();
        strapi.log.info('[Trade Sync Cron] ✅ Trade sync completed');
      } else {
        console.warn('[Trade Sync Cron] ❌ Trade service or syncTrades method not available');
        console.warn(`[Trade Sync Cron] Service: ${typeof tradeService}`);
      }
    } catch (err) {
      console.error('[Trade Sync Cron] ❌ Error:', err.message);
    }
  },
};

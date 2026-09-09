/**
 * backtest routes
 *
 * ⛔ ISKLJUCENO (Backtesting disabled):
 * Backtesting je u potpunosti iskljucen od strane vlasnika. Svi /backtest/* endpoint-i
 * su uklonjeni (routes = []) tako da se ne mogu pozvati sa servera ni frontenda.
 * Originalne rute sacuvane su u komentaru ispod za ponovno ukljucivanje.
 */
export default {
  routes: [
    // ========================
    // Backtest rute ISKLJUCENE (Learning/Backtest engine disabled).
    // Za ponovno ukljucivanje, obrisati `//` ispred svake rute dole.
    // {
    //   method: 'GET',
    //   path: '/backtest/pairs',
    //   handler: 'backtest.getPairs',
    //   config: { policies: [] },
    // },
    // {
    //   method: 'GET',
    //   path: '/backtest/result',
    //   handler: 'backtest.getResult',
    //   config: { policies: [] },
    // },
    // {
    //   method: 'POST',
    //   path: '/backtest/run',
    //   handler: 'backtest.run',
    //   config: { policies: [] },
    // },
    // {
    //   method: 'POST',
    //   path: '/backtest/stop',
    //   handler: 'backtest.stop',
    //   config: { policies: [] },
    // },
    // {
    //   method: 'GET',
    //   path: '/backtest/live-status',
    //   handler: 'backtest.liveStatus',
    //   config: { policies: [] },
    // },
    // {
    //   method: 'POST',
    //   path: '/backtest/pause-live',
    //   handler: 'backtest.pauseLive',
    //   config: { policies: [] },
    // },
    // {
    //   method: 'POST',
    //   path: '/backtest/resume-live',
    //   handler: 'backtest.resumeLive',
    //   config: { policies: [] },
    // },
  ],
};


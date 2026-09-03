/**
 * backtest controller
 *
 * Endpoints for the Backtest page:
 *   GET  /backtest/pairs  — monitored pairs (≤ 2) to choose from
 *   POST /backtest/run    — run a backtest for a pair + strategy
 *   GET  /backtest/result — last saved backtest result
 */

async function resolveNumericId(strapi: any, user: any): Promise<number> {
  if (typeof user.id === 'number') return user.id;
  if (typeof user.id === 'string' && /^\d+$/.test(user.id)) return parseInt(user.id, 10);
  const u = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { documentId: user.id },
  });
  return u?.id ?? 0;
}

function normalizePair(pair: string): string {
  const n = pair.trim().toUpperCase();
  if (n === 'GOLD') return 'XAU/USD';
  if (n === 'SILVER') return 'XAG/USD';
  if (n.includes('/')) return n;
  if (n.length >= 6) return n.substring(0, n.length - 3) + '/' + n.substring(n.length - 3);
  return n;
}

export default ({ strapi }: { strapi: any }) => ({
  /** GET /api/backtest/pairs — the user's monitored pairs (incl. indexes) to choose from. */
  async getPairs(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);

    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const pairs = Array.isArray(dbUser?.ai_monitor_pairs) ? dbUser.ai_monitor_pairs : [];
    // NOTE: earlier this returned only the first 2 monitored pairs (slice(0,2)),
    // which silently dropped any instrument added after the second one (e.g. an
    // index). Those indexes ARE monitored & auto-traded by Price Engine / Auto
    // Trader, so they must be backtestable too → return the full monitored list.
    // EPIC mapping happens downstream.
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const p of pairs) {
      const k = String(p).trim();
      if (k && !seen.has(k)) {
        seen.add(k);
        unique.push(k);
      }
    }
    return { data: unique, max: unique.length };
  },

  /** GET /api/backtest/result — last saved backtest result for this user. */
  async getResult(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);

    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
      select: ['last_backtest_result'],
    });
    return { data: dbUser?.last_backtest_result || null };
  },

  /**
   * POST /api/backtest/run
   * Body: { pair, timeframe, strategyId }
   * Runs the backtest over the user's monitored pair + the chosen (active)
   * strategy from their Discipline-page trading plan. Mirrors live behavior,
   * supports zone-less strategies via LLM discovery, honors partialTpEnabled.
   */
  async run(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);
    const { pair, timeframe, strategyId, days } = ctx.request.body || {};

    if (!pair || !strategyId) {
      return ctx.badRequest('pair and strategyId are required');
    }

    // Confirm the user monitors this pair (≤ 2, from Settings).
    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const monitored = dbUser?.ai_monitor_pairs || [];
    const normalized = normalizePair(pair);
    if (!monitored.map((p: string) => normalizePair(p)).includes(normalized)) {
      return ctx.badRequest('This pair is not in your monitored list. Add it in Settings → Trading Settings first.');
    }

    // Load the chosen active strategy from the trading plan.
    const plan = dbUser?.trading_plan || {};
    const strategies = plan.strategies || [];
    const strategy = strategies.find((s: any) => s.id === strategyId && s.active !== false);
    if (!strategy) {
      return ctx.badRequest('Strategy not found or inactive.');
    }

    // Backtest only within the strategy's pairs (or monitored pairs if strategy has none).
    // Compare canonical instrument ids so that single-token names ("SILVER"), slash
    // tickers ("XAG/USD") and no-slash tickers ("XAGUSD") all refer to the same metal.
    // Without this, a strategy that stores one spelling (e.g. XAG/USD from a market
    // import / old data) while the user monitors & selects the other ("SILVER") is
    // wrongly rejected the instant the run is started — the "1-element-name" case.
    const stratPairs = Array.isArray(strategy.pairs) && strategy.pairs.length
      ? strategy.pairs
      : monitored;
    const canon = (p: string): string => normalizePair(p).replace(/\s+/g, ' ').trim();
    if (!stratPairs.map(canon).includes(canon(pair))) {
      return ctx.badRequest('This pair is not selected in the strategy. Choose a pair on the strategy, or remove pairs so it uses your monitored list.');
    }

    // ============================================
    // MUTUAL EXCLUSION — backtest and live trading never overlap.
    //   * If any backtest is already running -> refuse to start another.
    //   * If live auto-trading (Price Engine) is active -> refuse to start.
    // ============================================
    const { getBacktestActive } = await import('../../../services/backtest-data.js');
    if (getBacktestActive()) {
      return ctx.badRequest('A backtest is already running. Wait for it to finish, or stop it first.');
    }

    // Live auto-trading server-side is "active" when the Price Engine is
    // initialized & monitoring. The user can pause it (via the Backtest page
    // "Pause live trading" toggle) before running a backtest to guarantee no
    // overlap. If the user has already paused live trading, allow the run.
    const priceEngine = strapi.priceEngine || null;
    const { isLivePaused } = await import('../../../services/backtest-data.js');
    if (priceEngine && priceEngine.isActive === true && !isLivePaused()) {
      return ctx.badRequest('Live trading is currently active. Turn off / pause automatic trading before running a backtest so the two never overlap.');
    }

    // Set running status upfront (emit via socket so frontend shows progress).
    if (strapi.io) {
      strapi.io.to(`user:${userId}`).emit('backtest:status', { status: 'running', pair, timeframe });
    }

    try {
      const { runBacktest } = await import('../../../services/backtest-engine.js');

      // ============================================
      // MONEY MODE — pull the user's real Capital.com account balance so the
      // backtest sizes positions and reports dollar P&L exactly like the live
      // Auto-Trader. If the balance can't be fetched we fall back to R-only
      // (the engine still produces valid results, just without dollar figures).
      // ============================================
      // ⚠️ Environment selection: backtesting fetches candle data + account
      // balance against a VALID trading environment ('demo' | 'real'). The user's
      // `account_type` field is a JOURNAL DISPLAY FILTER ('all' | 'demo' | 'real',
      // default 'all') — passing 'all' here made capital-auth treat it as the REAL
      // Capital URL, so a (typically demo-only) non-owner backtest got no candles →
      // 0 trades. We use the validated `ai_trader_environment` (demo|real), which is
      // what the live Auto-Trader / AI-Trader actually execute on.
      let accountBalance: number | undefined;
      const environment: 'demo' | 'real' =
        (dbUser?.ai_trader_environment === 'real' || dbUser?.ai_trader_environment === 'demo')
          ? dbUser.ai_trader_environment
          : 'demo';
      try {
        const { getAccountInfo } = await import('../../ai-trader/services/ai-trader.js');
        const info = await getAccountInfo(strapi, userId, environment);
        if (info && info.balance > 0) {
          accountBalance = info.balance;
          strapi.log.info(`[Backtest] Using real account balance $${accountBalance.toFixed(2)} (${environment}) for ${pair} backtest`);
        }
      } catch (accErr: any) {
        strapi.log.warn(`[Backtest] Could not fetch account balance, running R-only: ${accErr.message}`);
      }
      const riskPercent = typeof dbUser?.ai_trader_risk_percent === 'number'
        ? dbUser.ai_trader_risk_percent
        : (typeof dbUser?.risk_percent === 'number' ? dbUser.risk_percent : 1.0);

      const stats = await runBacktest(strapi, userId, {
        pair,
        timeframe: timeframe || strategy.timeframe || '4H',
        days: days || 90,
        strategy: {
          title: strategy.title,
          description: strategy.description,
          style: strategy.style,
          riskRewardRatio: strategy.riskRewardRatio || undefined,
          partialTpEnabled: strategy.partialTpEnabled !== false,
          zoneMin: strategy.zones?.[0]?.min ?? strategy.entryZoneMin,
          zoneMax: strategy.zones?.[0]?.max ?? strategy.entryZoneMax,
        },
        environment,
        useLLM: true,
        accountBalance,
        riskPercent,
      });

      // Persist last result on the user.
      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: userId },
        data: {
          last_backtest_result: {
            runAt: Date.now(),
            pair,
            timeframe,
            strategy: strategy.title,
            stats,
          },
        },
      });

      if (strapi.io) {
        strapi.io.to(`user:${userId}`).emit('backtest:status', { status: 'done', pair, timeframe });
        strapi.io.to(`user:${userId}`).emit('backtest:result', stats);
      }

      return { data: stats };
    } catch (err: any) {
      // A user-requested stop is not an error — emit status 'stopped'.
      if (err?.name === 'BacktestAbortedError') {
        strapi.log.info(`[Backtest] Stopped by user ${userId} (${pair})`);
        if (strapi.io) {
          strapi.io.to(`user:${userId}`).emit('backtest:status', { status: 'stopped', pair, timeframe });
        }
        return { data: null, stopped: true };
      }

      strapi.log.error('[Backtest] run failed:', err.message);
      if (strapi.io) {
        strapi.io.to(`user:${userId}`).emit('backtest:status', { status: 'error', error: err.message });
      }
      return ctx.badRequest(err.message);
    }
  },

  /**
   * POST /api/backtest/stop
   * Ask the currently-running backtest (for this user) to stop. The engine
   * polls the abort flag and aborts cleanly; the running request's pending
   * run then emits `backtest:status { status: 'stopped' }` over the socket.
   */
  async stop(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    const userId = await resolveNumericId(strapi, user);

    const { requestBacktestAbort } = await import('../../../services/backtest-data.js');
    requestBacktestAbort(userId);

    if (strapi.io) {
      strapi.io.to(`user:${userId}`).emit('backtest:status', { status: 'stopping' });
    }

    return { ok: true };
  },

  /**
   * GET /backtest/live-status — report whether live auto-trading is active
   * and/or paused by the user (so the Backtest page can render the right toggle).
   */
  async liveStatus(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const priceEngine = strapi.priceEngine || null;
    const autoTrader = strapi.autoTrader || null;
    const { isLivePaused, getLivePauseReason, getBacktestActive } = await import('../../../services/backtest-data.js');

    return {
      ok: true,
      liveActive: !!(priceEngine?.isActive) || !!(autoTrader?.isRunning),
      priceEngineActive: !!(priceEngine?.isActive),
      autoTraderRunning: !!(autoTrader?.isRunning),
      userPaused: isLivePaused(),
      pauseReason: getLivePauseReason(),
      backtestRunning: getBacktestActive(),
    };
  },

  /**
   * POST /backtest/pause-live — user-initiated pause of live auto-trading so a
   * backtest can run safely. Live engines check `checkBacktestGate()` before
   * placing trades; `livePaused` makes it return busy WITHOUT blocking a backtest.
   */
  async pauseLive(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    try {
      const { setLivePaused, isLivePaused } = await import('../../../services/backtest-data.js');
      setLivePaused(true, 'paused from Backtest page');
      strapi.log.info('[Backtest] 🛑 Live auto-trading paused by user (pre-backtest).');
      return { ok: true, userPaused: isLivePaused() };
    } catch (e: any) {
      strapi.log.error('[Backtest] Failed to pause live trading:', e.message);
      return ctx.badRequest(e.message);
    }
  },

  /**
   * POST /backtest/resume-live — re-enable live auto-trading after the user
   * paused it (POST /backtest/pause-live).
   */
  async resumeLive(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');
    try {
      const { setLivePaused, isLivePaused, getBacktestActive } = await import('../../../services/backtest-data.js');
      if (getBacktestActive()) {
        return ctx.badRequest('A backtest is still running. Stop it first, then resume live trading.');
      }
      setLivePaused(false);
      strapi.log.info('[Backtest] ▶️ Live auto-trading resumed by user.');
      return { ok: true, userPaused: isLivePaused() };
    } catch (e: any) {
      strapi.log.error('[Backtest] Failed to resume live trading:', e.message);
      return ctx.badRequest(e.message);
    }
  },
});

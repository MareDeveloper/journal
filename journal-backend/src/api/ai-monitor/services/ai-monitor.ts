/**
 * AI Monitor Service
 * Periodically checks market conditions and generates trade alerts
 */

import { getMarketContext } from '../../agent/services/market-data';
import { STYLE_ZONE_LOOKBACK } from '../../../services/sl-tp-calculator';
import { parsePriceRange } from '../../../services/level-parsing';
import { capSizeByNotional } from '../../../services/position-sizing';
import { isInAnyInactiveSession, normalizeInactiveSessions } from '../../../services/trading-sessions';
import { buildSystemPrompt, buildUserPrompt, formatMarketContext, formatTradingPlanForPrompt } from '../../agent/services/prompts';
import { getUserAiConfig, callLLM } from '../../agent/services/agent';
import { getMonitorSettings } from '../controllers/ai-monitor';
import { buildSetupSnapshot, buildEntryCandles } from '../../../services/setup-snapshot';

/**
 * Convert a timeframe string to minutes
 *   "5m" -> 5, "15m" -> 15, "1H" -> 60, "4H" -> 240, "1D" -> 1440
 */
function parseTimeframeToMinutes(timeframe: string): number {
  const lower = timeframe.toLowerCase();
  if (lower.endsWith('m')) return parseInt(lower, 10) || 5;
  if (lower.endsWith('h')) return (parseInt(lower, 10) || 1) * 60;
  if (lower.endsWith('d')) return (parseInt(lower, 10) || 1) * 1440;
  return 15; // default fallback
}

/** Auto-execution timeout for the owner user — 60 seconds (1 minute) */
const AUTO_EXECUTE_DELAY_MS = 60_000;

/**
 * Check if a given user ID is allowed to have auto-execution enabled:
 *   (1) the user's OWN master switch must not be OFF (Trading Settings → Auto Execute;
 *       PE reads the same flag as `zone.autoExecute`), and
 *   (2) the owner's `ai_monitor_auto_execute_users` list must contain the user.
 *
 * (1) is deliberately checked first: being listed on the owner's allow-list is a
 * permission, it must never override the user turning auto-execute OFF.
 */
async function isUserAllowedAutoExecute(strapi: any, userId: number): Promise<boolean> {
  try {
    const targetUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    if (!targetUser) return false;
    if (targetUser.ai_monitor_auto_execute === false) return false;

    const ownerEmail = process.env.JOURNAL_USER_EMAIL;
    if (!ownerEmail) return false;

    // Find the owner user to get their allowed list
    const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email: ownerEmail },
    });

    if (!ownerUser) return false;

    // The allowed list is stored on the owner's record
    const rawAllowed = ownerUser.ai_monitor_auto_execute_users;
    const allowedUsers: number[] = Array.isArray(rawAllowed) ? rawAllowed : [];
    return allowedUsers.includes(userId);
  } catch {
    return false;
  }
}

/**
 * Daily auto-trade limit for a user (Trading Settings → `ai_trader_max_daily_trades`).
 *
 * MIRRORS price-engine.hasReachedDailyTradeLimit() and auto-trader.getUserTodayTradeCount()
 * so ALL auto-execution paths share ONE daily budget. Without this the AI Monitor
 * auto-executed on top of the Price Engine / Auto-Trader and blew past the limit
 * (e.g. 7 trades when the user set 5) — because the AI Monitor alerts never counted
 * toward the limit (they were not marked `isAutoExecuted`), and this path never
 * checked the limit at all.
 *
 * Counts every auto-executed alert since local midnight with status `executed` or
 * `pending_review` (the latter reserves a slot while a trade is mid-flight).
 * A limit that is unset / <= 0 means "no limit". Fails OPEN on DB errors so a
 * transient query failure can never silently halt trading.
 *
 * Exported for tests (see test/daily-trade-limit.test.js).
 */
export async function hasReachedDailyTradeLimit(strapi: any, userId: number): Promise<{ reached: boolean; count: number; limit: number }> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const limit = typeof user?.ai_trader_max_daily_trades === 'number' ? user.ai_trader_max_daily_trades : 0;
    if (!limit || limit <= 0) return { reached: false, count: 0, limit: 0 };

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

    const count = await strapi.db.query('api::ai-monitor.ai-monitor').count({
      where: {
        user: userId,
        isAutoExecuted: true,
        publishedAt: { $gte: startOfDay.toISOString() },
        $or: [
          { status: 'executed' },
          { status: 'pending_review' },
        ],
      },
    });

    return { reached: count >= limit, count, limit };
  } catch (err: any) {
    strapi.log.warn(`[AI Monitor] Failed to check daily trade limit for user ${userId}: ${err.message}`);
    return { reached: false, count: 0, limit: 0 }; // fail open — never block on a DB hiccup
  }
}

/**
 * For users who are allowed (via the owner's ai_monitor_auto_execute_users list),
 * schedule an auto-execution of a trade alert if the user does not respond within 1 minute.
 */
function scheduleAutoExecute(
  strapi: any,
  userId: number,
  alertId: number,
  pair: string,
  direction: string,
  entryZone: string,
  stopLoss: string,
  takeProfit: string,
  confidence: number,
  reasoning: string,
) {
  strapi.log.info(
    `[AI Monitor] ⏰ Scheduling auto-execute for alert #${alertId} (${pair} ${direction}) in ${AUTO_EXECUTE_DELAY_MS / 1000}s`
  );

  setTimeout(async () => {
    try {
      // 1. Re-fetch the alert — if user responded (dismissed/expired/executed), skip
      const alert = await strapi.db.query('api::ai-monitor.ai-monitor').findOne({
        where: { id: alertId },
      });

      if (!alert) {
        strapi.log.warn(`[AI Monitor] Auto-execute: alert #${alertId} no longer exists, skipping.`);
        return;
      }

      if (alert.status !== 'pending_review') {
        strapi.log.info(
          `[AI Monitor] Auto-execute: alert #${alertId} status is "${alert.status}" (user responded), skipping.`
        );
        return;
      }

      // News Guard — never auto-execute into a high-impact news window.
      // Mirrors the Price Engine / Auto-Trader gate. On block, the alert is left
      // pending (with a refreshed publishedAt so the recovery loop doesn't retry
      // it immediately) so the user can still execute it manually.
      try {
        const { getNewsGuardVerdict } = await import('../../../services/news-filter.js');
        const verdict = await getNewsGuardVerdict(strapi, userId, pair);
        if (verdict.hasHighImpact) {
          const events = verdict.blockingEvents.map((e: any) => `${e.country} ${e.event}`).join(', ');
          strapi.log.warn(`[AI Monitor] 🗞️ Auto-execute BLOCKED by News Guard for alert #${alertId}: ${events}`);
          await strapi.db.query('api::ai-monitor.ai-monitor').update({
            where: { id: alertId },
            data: { status: 'pending_review', publishedAt: new Date() },
          });
          return;
        }
      } catch (newsErr: any) {
        // News filter unavailable → soft-degrade, proceed (consistent with PE/AutoTrader).
        strapi.log.warn(`[AI Monitor] News Guard check skipped: ${newsErr?.message}`);
      }

      // Trading-session gate — never auto-execute while the governing strategy is
      // inside one of its "inactive" session windows. Mirrors the PE/Auto-Trader
      // gate. The alert is left pending (publishedAt refreshed so the recovery
      // loop doesn't retry immediately) so the user can still execute manually.
      try {
        const gateUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: userId },
        });
        const gateStrategies: any[] = Array.isArray((gateUser as any)?.trading_plan?.strategies)
          ? (gateUser as any).trading_plan.strategies
          : [];
        const pairUpperGate = String(pair).toUpperCase();
        const gateTimeZone = typeof (gateUser as any)?.timezone === 'string' && (gateUser as any).timezone.trim()
          ? (gateUser as any).timezone.trim()
          : null;
        const applicableGate = gateStrategies.filter((s: any) => {
          if (!s || s.active === false) return false;
          const sPairs = Array.isArray(s.pairs) ? s.pairs : [];
          if (sPairs.length === 0) return true;
          return sPairs.some((p: string) => String(p).toUpperCase() === pairUpperGate);
        });
        if (
          applicableGate.length > 0 &&
          applicableGate.every((s: any) =>
            isInAnyInactiveSession(normalizeInactiveSessions(s.inactiveSessions), new Date(), gateTimeZone)
          )
        ) {
          strapi.log.info(
            `[AI Monitor] ⏸️ Auto-execute SKIPPED for alert #${alertId} (${pair}): strategy is inside an inactive trading session window.`
          );
          await strapi.db.query('api::ai-monitor.ai-monitor').update({
            where: { id: alertId },
            data: { status: 'pending_review', publishedAt: new Date() },
          });
          return;
        }
      } catch (gateErr: any) {
        strapi.log.warn(`[AI Monitor] Trading-session gate skipped: ${gateErr?.message}`);
      }

      // Daily auto-trade limit — SHARED with Price Engine / Auto-Trader (one budget
      // per user, per day). Without this the AI Monitor auto-executed on top of the
      // PE/Auto-Trader and exceeded the configured limit. If the budget is spent we
      // leave the alert pending_review (publishedAt refreshed) so the user can still
      // execute it MANUALLY — the limit only governs AUTOMATIC execution.
      try {
        const limitCheck = await hasReachedDailyTradeLimit(strapi, userId);
        if (limitCheck.reached) {
          strapi.log.warn(
            `[AI Monitor] ⏸️ Auto-execute SKIPPED for alert #${alertId} (${pair}): ` +
            `daily limit reached (${limitCheck.count}/${limitCheck.limit}). Alert left pending for manual review.`
          );
          await strapi.db.query('api::ai-monitor.ai-monitor').update({
            where: { id: alertId },
            data: { status: 'pending_review', publishedAt: new Date() },
          });
          return;
        }
      } catch (limitErr: any) {
        // hasReachedDailyTradeLimit already fails open — this is belt-and-braces.
        strapi.log.warn(`[AI Monitor] Daily-limit check skipped: ${limitErr?.message}`);
      }

      strapi.log.info(`[AI Monitor] 🚀 Auto-executing trade for alert #${alertId}: ${direction} ${pair}`);

      // 2. Mark the alert as executed. `isAutoExecuted: true` is what makes this
      //    auto-trade count toward the shared daily limit (the counter keys on it).
      await strapi.db.query('api::ai-monitor.ai-monitor').update({
        where: { id: alertId },
        data: { status: 'executed', isAutoExecuted: true, executedAt: new Date() },
      });

      // 3. Fetch user's trading environment & risk settings
      let traderEnvironment: 'demo' | 'real' = 'demo';
      let riskPercent = 1.0;
      // SAFETY: 0, not a fabricated 10000. If the balance cannot be read we must
      // NOT size a trade against imaginary funds — the auto-execute below treats
      // a non-positive balance as a hard stop.
      let accountBalance = 0;

      try {
        const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: userId },
        });
        if (dbUser) {
          traderEnvironment = dbUser.ai_trader_environment || 'demo';
          riskPercent = dbUser.ai_trader_risk_percent || 1.0;

          try {
            const { getAccountInfo } = await import('../../ai-trader/services/ai-trader.js');
            const accountInfo = await getAccountInfo(strapi, userId, traderEnvironment);
            // A $0 balance that could NOT be confirmed is a transient Capital.com
            // snapshot glitch, not a depleted account — do NOT size a trade
            // against a bogus 0. Leave the alert pending so it can be re-checked.
            if (accountInfo.balance <= 0 && accountInfo.depletedConfirmed !== true) {
              strapi.log.warn(
                `[AI Monitor] Auto-execute: unconfirmed $0 balance for user ${userId} ` +
                `(deposit ${accountInfo.deposit}) — deferring, alert stays pending.`
              );
              return;
            }
            accountBalance = accountInfo.balance;
          } catch (balErr: any) {
            strapi.log.warn(
              `[AI Monitor] Auto-execute: could not read account balance for user ${userId} ` +
              `(${balErr?.message}) — treating as 0 (no trade).`
            );
            return; // Do not auto-execute without a verified balance.
          }
        }
      } catch {
        // fallback
      }

      // 4. Parse entry zone to get an entry price (midpoint)
      let entryPrice: number | undefined;
      if (entryZone) {
        const numbers = entryZone.match(/[\d.]+/g);
        if (numbers && numbers.length > 0) {
          const prices = numbers.map(Number).filter(n => !isNaN(n));
          if (prices.length === 1) {
            entryPrice = prices[0];
          } else if (prices.length >= 2) {
            entryPrice = (prices[0] + prices[1]) / 2;
          }
        }
      }

      // Fallback: derive from SL/TP if entry zone wasn't parseable
      if (!entryPrice || entryPrice <= 0) {
        const sl = parseFloat(stopLoss);
        const tp = parseFloat(takeProfit);
        if (sl > 0 && tp > 0) {
          entryPrice = (sl + tp) / 2;
        } else if (sl > 0) {
          entryPrice = direction === 'BUY' ? sl * 1.005 : sl * 0.995;
        } else if (tp > 0) {
          entryPrice = direction === 'BUY' ? tp * 0.995 : tp * 1.005;
        }
      }

      if (!entryPrice || entryPrice <= 0) {
        strapi.log.warn(`[AI Monitor] Auto-execute: Could not determine entry price for ${pair}, aborting.`);
        // Update publishedAt to prevent the recovery loop from picking this up again.
        // Also release the daily-limit slot — no trade was executed.
        await strapi.db.query('api::ai-monitor.ai-monitor').update({
          where: { id: alertId },
          data: { status: 'pending_review', publishedAt: new Date(), isAutoExecuted: false },
        });
        return;
      }

      const parsedSL = parseFloat(stopLoss);
      const parsedTP = parseFloat(takeProfit);

      // 5. Calculate position size based on risk percentage
      // Use the suggestedSize from the alert if available (it was calculated when alert was created)
      let size = alert.suggestedSize || 1.0;
      
      // If suggestedSize wasn't stored (legacy alerts), calculate it now
      if (!alert.suggestedSize || alert.suggestedSize <= 0) {
        const riskAmount = accountBalance * (riskPercent / 100);
        const riskPerUnit = direction === 'BUY'
          ? (entryPrice - (parsedSL > 0 ? parsedSL : entryPrice * 0.995))
          : ((parsedSL > 0 ? parsedSL : entryPrice * 1.005) - entryPrice);

        if (riskPerUnit > 0) {
          // Floor (never round up) so the size can never exceed the configured risk.
          size = Math.floor((riskAmount / riskPerUnit) * 100) / 100;
          // Sanity guard only (see position-sizing.ts) — replaces the old hard cap
          // of 100 units, which under-sized forex/gold/index positions.
          size = capSizeByNotional(size, entryPrice, accountBalance).size;
          // Do NOT upsize to a minimum here — that would risk MORE than configured.
        }
      }

      strapi.log.info(
        `[AI Monitor] Auto-execute calculated: entryPrice=${entryPrice}, SL=${parsedSL}, TP=${parsedTP}, size=${size}, risk=${riskPercent}% of $${accountBalance}`
      );

      // ============================================================
      // 5b. PRICE-VALIDITY GATE (fail-closed)
      // ============================================================
      // This path fires a MARKET order with the alert's STORED levels, after a delay —
      // and the recovery loop can pick an alerted setup up again later. By then the
      // market may have moved through the stop or out of the entry zone, and the order
      // would be opened with a stop on the WRONG SIDE of the entry (which is exactly how
      // journal rows ended up showing "entry above stop" on a BUY). So: re-check the LIVE
      // price against the alert's levels and refuse to fire when they no longer describe
      // the market. If the price cannot be fetched, we do NOT trade blind.
      // Candles from the live price gate below are reused to build the entry signature,
      // so we do not pay for a second market-data round trip at execution time.
      let entryCandles: any[] = [];

      try {
        const { getMarketContext } = await import('../../agent/services/market-data.js');
        const liveCtx = await getMarketContext(
          strapi,
          userId,
          pair,
          (alert.timeframe as any) || '15m',
          traderEnvironment,
        );
        entryCandles = (liveCtx as any)?.candles || [];
        const bid = liveCtx?.price?.bid;
        const ask = liveCtx?.price?.ask;
        const mid = liveCtx?.price?.mid;
        const livePrice = Number.isFinite(mid as number) && (mid as number) > 0
          ? (mid as number)
          : (Number.isFinite(bid as number) && (bid as number) > 0 ? (bid as number) : Number(ask));

        if (!Number.isFinite(livePrice) || livePrice <= 0) {
          throw new Error('live price unavailable');
        }

        const slInvalid = parsedSL > 0 && (direction === 'BUY' ? parsedSL >= livePrice : parsedSL <= livePrice);
        const tpInvalid = parsedTP > 0 && (direction === 'BUY' ? parsedTP <= livePrice : parsedTP >= livePrice);
        const zone = parsePriceRange(entryZone);
        const zoneTolerance = zone ? Math.max(zone.max - zone.min, livePrice * 0.003) : livePrice * 0.003;
        const zoneInvalid = zone ? Math.abs(livePrice - zone.mid) > (zone.max - zone.min) / 2 + zoneTolerance : false;

        if (slInvalid || tpInvalid || zoneInvalid) {
          strapi.log.warn(
            `[AI Monitor] ⛔ Auto-execute SKIPPED for alert #${alertId} (${pair} ${direction}): ` +
            `live price ${livePrice} makes the stored levels invalid ` +
            `(SL=${parsedSL}${slInvalid ? ' [wrong side]' : ''}, TP=${parsedTP}${tpInvalid ? ' [wrong side]' : ''}, ` +
            `entry zone="${entryZone}"${zoneInvalid ? ' [price left the zone]' : ''}). Alert left pending.`
          );
          await strapi.db.query('api::ai-monitor.ai-monitor').update({
            where: { id: alertId },
            data: { status: 'pending_review', publishedAt: new Date(), isAutoExecuted: false },
          });
          return;
        }
      } catch (priceGateErr: any) {
        strapi.log.warn(
          `[AI Monitor] ⛔ Auto-execute ABORTED for alert #${alertId} (${pair}): could not verify the live price ` +
          `(${priceGateErr?.message}). Alert left pending — never trading blind.`
        );
        await strapi.db.query('api::ai-monitor.ai-monitor').update({
          where: { id: alertId },
          data: { status: 'pending_review', publishedAt: new Date(), isAutoExecuted: false },
        });
        return;
      }

      // 6. Execute the trade via AI Trader
      const { executeTrade } = await import('../../ai-trader/services/ai-trader.js');
      const result = await executeTrade(strapi, userId, traderEnvironment, {
        pair,
        direction: direction as 'BUY' | 'SELL',
        size,
        stopLoss: parsedSL > 0 ? parsedSL : undefined,
        takeProfit: parsedTP > 0 ? parsedTP : undefined,
        expectedEntryPrice: entryPrice,
      });

      if (result.status === 'ACCEPTED') {
        strapi.log.info(
          `[AI Monitor] ✅ Auto-executed ${direction} ${pair} (size: ${size}, dealRef: ${result.dealReference})`
        );

        // Save to journal — include all available fields so the trade appears
        // complete in the journal list from the start. Missing fields (exit_price,
        // exit_time, close_reason, profit_loss) will be filled in later by the
        // trade sync service when Capital.com closes the position (SL, TP, or manual).
        // Declared OUTSIDE the try so the Trade Manager (below) can reuse it.
        let setupSnapshot: any = null;
        try {
          // executeTrade returns { dealReference, positionId, status, actualSize }
          // positionId is the best identifier for matching on close — use it first
          const extId = result.positionId || result.dealReference || `auto-exec-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;

          // Freeze the approving AI's decision on the trade. The post-trade review and
          // the per-trade AI chat both read this, so they can judge the ORIGINAL thesis
          // instead of re-deriving it from the outcome.
          //
          // The setup SIGNATURE is included so it is persisted AT ENTRY. It used to live
          // only in the Trade Manager's in-memory map until close, so a restart lost it —
          // which is why the loss memory and any setup-scoped rule had nothing to match.
          let entrySignature: any = null;
          try {
            const { buildSetupSignature } = await import('../../../services/setup-signature.js');
            if (entryCandles.length > 0) {
              entrySignature = buildSetupSignature(entryCandles, {
                strategy: alert.type || 'ai-monitor',
                pair,
                timeframe: alert.timeframe || '15m',
                direction: (direction as 'BUY' | 'SELL') || 'BUY',
                entry: entryPrice,
                stopLoss: parsedSL > 0 ? parsedSL : entryPrice,
                takeProfit: parsedTP > 0 ? parsedTP : undefined,
                fallbackRR: 0,
              });
            }
          } catch (sigErr: any) {
            strapi.log.warn(`[AI Monitor] Could not build entry signature: ${sigErr.message}`);
          }

          setupSnapshot = buildSetupSnapshot({
            source: 'ai-monitor',
            approvalPath: 'trade_manager',
            tradeOrigin: 'engine',
            alertId,
            reasoning,
            confidence,
            entryZone,
            entryPrice,
            stopLoss: parsedSL > 0 ? parsedSL : null,
            takeProfit: parsedTP > 0 ? parsedTP : null,
            size,
            riskPercent,
            riskAmount: alert.riskAmount ?? null,
            accountBalance,
            pair,
            timeframe: alert.timeframe || null,
            direction,
            decisionTrigger: `AI Monitor alert #${alertId} (${alert.type || 'Market Analysis'}) auto-executed after ${AUTO_EXECUTE_DELAY_MS / 1000}s with no user response`,
            signature: entrySignature,
            entryCandles: buildEntryCandles(
              entryCandles,
              alert.timeframe || '15m',
              undefined,
              40,
              Math.abs(entryPrice) >= 100 ? 2 : 5
            ),
            sizeMath: {
              accountBalance: Math.round(accountBalance * 100) / 100,
              riskPercent,
              riskAmount: Math.round(accountBalance * (riskPercent / 100) * 100) / 100,
              submittedSize: size,
            },
            extra: { alertId },
          });

          await strapi.db.query('api::trade.trade').create({
            data: {
              instrument_name: pair,
              direction,
              entry_price: entryPrice,
              stop_loss: parsedSL > 0 ? parsedSL : null,
              take_profit: parsedTP > 0 ? parsedTP : null,
              lot_size: size,
              entry_time: new Date(),
              status_type: 'open',
              account_type: traderEnvironment,
              currency: 'USD',
              external_id: extId,
              owner: userId,
              close_reason: 'Still open',  // Default close reason - will be updated on close
              ai_review:
                `AI Monitor auto-executed (no response in ${AUTO_EXECUTE_DELAY_MS / 1000}s). ` +
                `Alert #${alertId}. Reasoning: ${reasoning || 'N/A'}. Deal ref: ${result.dealReference || 'N/A'}. Position ref: ${extId}.`,
              setup_snapshot: setupSnapshot,
              publishedAt: new Date(),
            },
          });
          strapi.log.info(`[AI Monitor] ✅ Saved auto-executed trade to journal for ${pair} (external_id=${extId})`);
        } catch (dbErr: any) {
          // If unique constraint on external_id fails, retry with timestamp-based ID.
          // This can happen if the Trade Sync created a trade for this position
          // before the auto-execute handler got to save it.
          if (dbErr.message && (dbErr.message.includes('unique') || dbErr.message.includes('duplicate'))) {
            strapi.log.warn(`[AI Monitor] Unique constraint on external_id (${result.positionId || result.dealReference}), retrying with fallback ID...`);
            try {
              const fallbackId = `auto-exec-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
              await strapi.db.query('api::trade.trade').create({
                data: {
                  instrument_name: pair,
                  direction,
                  entry_price: entryPrice,
                  stop_loss: parsedSL > 0 ? parsedSL : null,
                  take_profit: parsedTP > 0 ? parsedTP : null,
                  lot_size: size,
                  entry_time: new Date(),
                  status_type: 'open',
                  account_type: traderEnvironment,
                  currency: 'USD',
                  external_id: fallbackId,
                  owner: userId,
                  close_reason: 'Still open',
                  ai_review:
                    `AI Monitor auto-executed (retry after unique conflict). ` +
                    `Alert #${alertId}. Reasoning: ${reasoning || 'N/A'}. Deal ref: ${result.dealReference || 'N/A'}.`,
                  publishedAt: new Date(),
                },
              });
              strapi.log.info(`[AI Monitor] ✅ Saved auto-executed trade (retry) for ${pair} (external_id=${fallbackId})`);
            } catch (retryErr: any) {
              strapi.log.error(`[AI Monitor] ❌ Could not save auto-executed trade even after retry: ${retryErr.message}`);
            }
          } else {
            strapi.log.warn(`[AI Monitor] Could not save auto-executed trade to journal: ${dbErr.message}`);
          }
        }

        // ============================================================
        // TRADE MANAGER — track this position for partial TP + SL→BE
        // ============================================================
        // WITHOUT this, trades opened by the AI Monitor were invisible to the
        // Trade Manager, so the 1R partial close and the breakeven move never ran
        // for them (only Price Engine / AutoTrader trades were tracked).
        try {
          const { trackPosition } = await import('../../../services/trade-manager-monitor.js');
          const { resolveEpic } = await import('../../agent/services/market-data.js');

          // Resolve the Capital.com EPIC so the WS tick feed can match this rule.
          let epic = pair;
          try {
            const resolved = await resolveEpic(strapi, userId, pair);
            if (resolved) epic = resolved;
          } catch (epicErr: any) {
            strapi.log.warn(`[AI Monitor] Could not resolve EPIC for ${pair} (tracking): ${epicErr.message}`);
          }

          // Honour the strategy's partial-TP preference: find an active strategy
          // that governs this pair. `undefined` means "the strategy never said" — the
          // Trade Manager then uses the STYLE profile (scalping = 100% at 1R) instead of
          // silently forcing 50% + breakeven.
          let partialTpEnabled: boolean | undefined = undefined;
          let partialTpExplicit = false;
          try {
            const trackUser = await strapi.db.query('plugin::users-permissions.user').findOne({
              where: { id: userId },
            });
            const strategies: any[] = Array.isArray(trackUser?.trading_plan?.strategies)
              ? trackUser.trading_plan.strategies
              : [];
            const pairUpper = String(pair).toUpperCase();
            const governing = strategies.find((s: any) => {
              if (!s || s.active === false) return false;
              const pairs = Array.isArray(s.pairs) ? s.pairs : [];
              return pairs.length === 0 || pairs.some((p: string) => String(p).toUpperCase() === pairUpper);
            });
            if (governing) {
              partialTpEnabled = governing.partialTpEnabled === false ? false : undefined;
              partialTpExplicit = governing.partialTpExplicit === true;
            }
          } catch (stratErr: any) {
            strapi.log.warn(`[AI Monitor] Could not read partial-TP preference: ${stratErr.message}`);
          }

          const trackedEntry = result.fillPrice ?? entryPrice;
          const trackedSl = result.stopLoss ?? (parsedSL > 0 ? parsedSL : 0);
          const trackedTp = result.takeProfit ?? (parsedTP > 0 ? parsedTP : 0);

          // Only track when we have a real position id and a sane baseline
          // (entry != SL) — otherwise the 1R math is meaningless.
          if (result.positionId && trackedEntry > 0 && Math.abs(trackedEntry - trackedSl) > 0) {
            trackPosition({
              userId,
              environment: traderEnvironment,
              epic,
              positionId: result.positionId,
              direction: direction as 'BUY' | 'SELL',
              entryLevel: trackedEntry,
              stopLoss: trackedSl,
              takeProfit: trackedTp,
              partialTpEnabled,
              partialTpExplicit,
              size: result.actualSize || size,
              partialDone: false,
              setupSnapshot,
            });
            strapi.log.info(
              `[AI Monitor] 🎯 Tracked position ${result.positionId} (partialTp=${partialTpExplicit ? partialTpEnabled : 'style default'})`
            );
          } else {
            strapi.log.warn(
              `[AI Monitor] ⚠️ Not tracking ${pair} for partial TP: positionId=${result.positionId || 'none'}, ` +
              `entry=${trackedEntry}, sl=${trackedSl}`
            );
          }
        } catch (trackErr: any) {
          strapi.log.warn(`[AI Monitor] ⚠️ Could not track position for partial TP: ${trackErr.message}`);
        }
      } else {
        strapi.log.warn(
          `[AI Monitor] ❌ Auto-execution rejected for ${pair}: ${result.reason || 'Unknown error'}`
        );
        // Revert alert status back to pending_review.
        // Update publishedAt to prevent the recovery loop from re-scheduling this alert
        // on every subsequent cron cycle. Release the daily-limit slot too — the trade
        // did not execute, so it must not consume one of the day's auto-trade slots.
        await strapi.db.query('api::ai-monitor.ai-monitor').update({
          where: { id: alertId },
          data: { status: 'pending_review', publishedAt: new Date(), isAutoExecuted: false },
        });
      }
    } catch (err: any) {
      strapi.log.error(`[AI Monitor] Auto-execute error for alert #${alertId}: ${err.message}`);
    }
  }, AUTO_EXECUTE_DELAY_MS);
}

/**
 * Extract the setup from a parsed JSON object, handling both nested setupData
 * and flat structures. Returns null if no valid setup pattern found.
 */
function extractSetupFromParsed(parsed: any, strapi?: any, pair?: string): any | null {
  // Try setupData first (standard AgentResponse format)
  const setupData = parsed.setupData;
  if (setupData) {
    if (strapi) strapi.log.info(`[AI Monitor] 📦 Found setupData for ${pair}: status=${setupData.status}, direction=${setupData.direction}, entry="${setupData.entryZone}", SL="${setupData.stopLoss}", TP="${setupData.takeProfit}", confidence=${setupData.confidence}, type=${setupData.type}`);
    
    const result = {
      status: setupData.status,
      direction: setupData.direction,
      pair: setupData.pair,
      entryZone: setupData.entryZone,
      stopLoss: setupData.stopLoss,
      takeProfit: setupData.takeProfit,
      confidence: setupData.confidence,
      reasoning: setupData.reasoning,
      type: setupData.type,
    };
    
    const validated = validateAndFixSetupResult(result, strapi, pair, JSON.stringify(parsed));
    if (validated) {
      if (strapi) strapi.log.info(`[AI Monitor] ✅ After validation: status=${validated.status}, direction=${validated.direction}, needsFallback=${validated._needsLevelFallback === true}`);
    } else {
      if (strapi) strapi.log.info(`[AI Monitor] ⚠️ Validation returned null for ${pair}`);
    }
    return validated;
  }
  if (strapi) strapi.log.info(`[AI Monitor] ⚠️ No setupData property found in parsed response for ${pair}. Available keys: ${Object.keys(parsed).join(', ')}`);
  return null;
}

/**
 * Validate an extracted setup result. For approved setups, ensure we have
 * actual numeric levels (entryZone, stopLoss, takeProfit). 
 * 
 * NOTE: This function logs a warning for missing levels but does NOT downgrade
 * the result — the calling code (checkPairForSetup) will attempt to fill in
 * missing levels from market context before creating the alert.
 * Only if all fallback attempts fail will the setup be discarded.
 */
function validateAndFixSetupResult(result: any, strapi?: any, pair?: string, rawText?: string): any {
  if (!result) {
    if (strapi) strapi.log.warn(`[AI Monitor] ⚠️ validateAndFixSetupResult: result is null for ${pair}`);
    return null;
  }

  if (strapi) strapi.log.info(`[AI Monitor] 🔍 validateAndFixSetupResult for ${pair}: status=${result.status}, direction=${result.direction}`);

  // For approved setups, check if levels are present and log a warning if not
  // (the caller will try to fill them in)
  if (result.status === 'approved' && result.direction !== 'NEUTRAL') {
    const hasEntry = result.entryZone && typeof result.entryZone === 'string' && result.entryZone.trim().length > 0 && /\d/.test(result.entryZone);
    const hasSL = result.stopLoss && typeof result.stopLoss === 'string' && result.stopLoss.trim().length > 0 && /\d/.test(result.stopLoss);
    const hasTP = result.takeProfit && typeof result.takeProfit === 'string' && result.takeProfit.trim().length > 0 && /\d/.test(result.takeProfit);

    if (strapi) strapi.log.info(`[AI Monitor] 🔍 Level check for ${pair}: hasEntry=${hasEntry} ("${result.entryZone}"), hasSL=${hasSL} ("${result.stopLoss}"), hasTP=${hasTP} ("${result.takeProfit}")`);

    if (!hasEntry || !hasSL || !hasTP) {
      // Mark as needing fallback — the caller will try to fill in from market context
      result._needsLevelFallback = true;
      if (strapi) {
        strapi.log.info(
          `[AI Monitor] ⚠️ LEVEL CHECK: ${result.direction} ${result.pair || pair} approved but missing levels ` +
          `(entry="${result.entryZone}", SL="${result.stopLoss}", TP="${result.takeProfit}"). ` +
          `Setting _needsLevelFallback=true`
        );
      }
    } else {
      if (strapi) strapi.log.info(`[AI Monitor] ✅ All levels present for ${pair} — no fallback needed`);
    }
  } else {
    if (strapi) strapi.log.info(`[AI Monitor] 🔍 Not an approved setup (status=${result.status}, direction=${result.direction}) — no level validation needed`);
  }

  return result;
}

function parseMonitorResponse(rawText: string, strapi?: any, pair?: string) {
  if (!rawText || rawText.trim().length === 0) {
    if (strapi) strapi.log.warn(`[AI Monitor] ❌ EMPTY RESPONSE from LLM for ${pair || 'unknown'} — rawText is null or empty`);
    return null;
  }

  let jsonStr = rawText.trim();
  if (strapi) strapi.log.info(`[AI Monitor] 🔍 PARSE starting for ${pair}: rawText.length=${rawText.length}, first 100 chars="${rawText.substring(0, 100)}"`);

  // Remove markdown code block if present
  const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (jsonMatch) {
    jsonStr = jsonMatch[1].trim();
    if (strapi) strapi.log.info(`[AI Monitor] 🔍 Removed markdown code block: length went from ${rawText.length} to ${jsonStr.length}`);
  }

  // Find first { and last }
  const firstBrace = jsonStr.indexOf('{');
  const lastBrace = jsonStr.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1) {
    jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
    if (strapi) strapi.log.info(`[AI Monitor] 🔍 Extracted JSON object: firstBrace=${firstBrace}, lastBrace=${lastBrace}, jsonStr.length=${jsonStr.length}`);
  } else {
    if (strapi) {
      strapi.log.warn(`[AI Monitor] ❌ NO BRACES in LLM response for ${pair || 'unknown'}: first brace at ${firstBrace}, last at ${lastBrace}`);
      strapi.log.warn(`[AI Monitor] ❌ Raw text (first 300 chars): ${rawText.substring(0, 300)}`);
    }
    // Try fuzzy matching as fallback
    return fuzzyParseMonitorText(rawText, pair, strapi);
  }

  let parsed: any;
  try {
    parsed = JSON.parse(jsonStr);
    if (strapi) strapi.log.info(`[AI Monitor] ✅ JSON parsed successfully for ${pair}: parsed keys=${Object.keys(parsed).join(', ')}`);
  } catch (e: any) {
    if (strapi) {
      strapi.log.warn(`[AI Monitor] ❌ JSON PARSE FAILED for ${pair || 'unknown'}: ${e.message}`);
      strapi.log.warn(`[AI Monitor] ❌ JSON string (first 500 chars): ${jsonStr.substring(0, 500)}`);
      if (jsonStr.length > 500) {
        strapi.log.warn(`[AI Monitor] ❌ JSON string (last 300 chars): ...${jsonStr.substring(jsonStr.length - 300)}`);
      }
    }
    // Try fuzzy matching as fallback
    return fuzzyParseMonitorText(rawText, pair, strapi);
  }

  // Try setupData first (standard format), then fall back to top-level fields
  if (strapi) strapi.log.info(`[AI Monitor] 🔍 Checking for setupData in parsed response for ${pair}...`);
  const result = extractSetupFromParsed(parsed, strapi, pair);
  if (result) {
    if (strapi) strapi.log.info(`[AI Monitor] ✅ extractedSetup from setupData: status=${result.status}, direction=${result.direction}, entry="${result.entryZone}", _needsFallback=${result._needsLevelFallback === true}`);
    return result;
  }
  if (strapi) strapi.log.info(`[AI Monitor] ⚠️ No setupData found — trying fallback paths`);

  // Check if this is a raw response without setupData wrapper (legacy format)
  if (parsed.status || parsed.direction) {
    if (strapi) strapi.log.info(`[AI Monitor] Using top-level fields as fallback for ${pair || 'unknown'}: status=${parsed.status}, direction=${parsed.direction}`);
    const fallback = {
      status: parsed.status,
      direction: parsed.direction,
      pair: parsed.pair,
      entryZone: parsed.entryZone,
      stopLoss: parsed.stopLoss,
      takeProfit: parsed.takeProfit,
      confidence: parsed.confidence,
      reasoning: parsed.reasoning,
      type: parsed.type,
    };
    // Validate the fallback too
    return validateAndFixSetupResult(fallback, strapi, pair, rawText);
  }

  if (strapi) {
    strapi.log.warn(`[AI Monitor] ❌ RESPONSE MISSING setupData AND top-level fields for ${pair || 'unknown'}`);
    strapi.log.warn(`[AI Monitor] ❌ Full parsed object (first 500 chars): ${JSON.stringify(parsed).substring(0, 500)}`);
  }
  // One last try with fuzzy matching
  return fuzzyParseMonitorText(rawText, pair, strapi);
}

/**
 * Fuzzy-match a trading setup from raw text when JSON parsing fails.
 * Scans the text for keywords like "approved", "BUY", "SELL", etc.
 * Uses strict criteria to minimize false positives.
 */
function fuzzyParseMonitorText(rawText: string | undefined | null, pair: string | undefined, strapi?: any): any {
  if (!rawText) return null;
  
  const text = rawText.toLowerCase();
  
  // Strong rejection indicators (text primarily says no)
  const strongRejection = /\b(no clear|not a valid|rejected|invalid|no setup|no trade|do not|avoid|skip|no opportunity|not approved|wait for|no signal|no entry)\b/i.test(text);
  
  // Strong approval indicators
  const strongApproval = /\b(approved|valid setup|good entry|buy signal|sell signal|opportunity to|recommend|suggest)\b/i.test(text);
  
  // Check if the text predominantly contains rejection language vs approval language
  const wordCount = text.split(/\s+/).length;
  
  // Count positive vs negative indicators
  const positiveWords = (text.match(/\b(approved|valid|setup|opportunity|entry|signal|buy|sell|bounce|rejection|support|resistance)\b/gi) || []).length;
  const negativeWords = (text.match(/\b(no|not|rejected|invalid|avoid|skip|wait|neutral|unclear)\b/gi) || []).length;
  
  // If there's strong rejection, immediately return null (no alert)
  if (strongRejection && !strongApproval) {
    if (strapi) strapi.log.info(`[AI Monitor] Fuzzy match rejected for ${pair || 'unknown'}: strong rejection detected`);
    return null;
  }
  
  // If strong approval, proceed with extraction
  if (strongApproval) {
    // Extract direction
    const hasBuy = /\bbuy\b/i.test(text) && !/\b(no buy|not buy|avoid buy|do not buy)\b/i.test(text);
    const hasSell = /\bsell\b/i.test(text) && !/\b(no sell|not sell|avoid sell|do not sell)\b/i.test(text);
    
    if (hasBuy || hasSell) {
      // Extract numeric values
      const entryMatch = rawText.match(/entry[:\s]*([\d.\s\-–,]+?)(?:\s*(?:stop|sl|take|tp|profit|loss|target))?/i);
      const slMatch = rawText.match(/(?:stop loss|sl|stop)[:\s]*([\d.]+)/i);
      const tpMatch = rawText.match(/(?:take profit|tp|target)[:\s]*([\d.]+)/i);
      const confidenceMatch = rawText.match(/confidence[:\s]*(\d+)/i) || rawText.match(/(\d+)\s*%\s*confidence/i);
      
      const entryZone = entryMatch ? entryMatch[1].trim() : '';
      const stopLoss = slMatch ? slMatch[1].trim() : '';
      const takeProfit = tpMatch ? tpMatch[1].trim() : '';
      const confidence = confidenceMatch ? parseInt(confidenceMatch[1], 10) : 60;
      
      // Require at least one of: entry, stopLoss, or takeProfit to have a numeric value
      const hasNumericLevel = !!(entryZone.match(/\d+/) || stopLoss.match(/\d+/) || takeProfit.match(/\d+/));
      
      if (hasNumericLevel) {
        // Extract reasoning
        const reasoningMatch = rawText.match(/reason(?:ing)?[:\s]*"?([^"]+)"?/i) || 
                                rawText.match(/analysis[:\s]*"?([^"]+)"?/i);
        const reasoning = reasoningMatch ? reasoningMatch[1].trim().substring(0, 200) : 'Setup detected by AI monitor.';
        
        const direction = hasBuy && !hasSell ? 'BUY' : hasSell && !hasBuy ? 'SELL' : 'NEUTRAL';
        
        if (direction !== 'NEUTRAL') {
          if (strapi) strapi.log.info(`[AI Monitor] ✅ Fuzzy-matched setup for ${pair || 'unknown'}: ${direction}`);
          return {
            status: 'approved',
            direction,
            pair: pair || '',
            entryZone,
            stopLoss,
            takeProfit,
            confidence,
            reasoning,
            type: 'Market Analysis',
          };
        }
      }
    }
  }
  
  // If mostly negative words or no strong indicators, reject
  if (negativeWords > positiveWords || wordCount < 10) {
    if (strapi) strapi.log.info(`[AI Monitor] Fuzzy match: ${pair || 'unknown'} -> rejected (negatives ${negativeWords} > positives ${positiveWords} or too short ${wordCount} words)`);
    return null;
  }
  
  if (strapi) strapi.log.info(`[AI Monitor] Fuzzy match: ${pair || 'unknown'} -> no clear signal (pos=${positiveWords}, neg=${negativeWords})`);
  return null;
}

/**
 * Validate that stopLoss and takeProfit levels are logically placed for the given direction.
 * For BUY:  SL < entry < TP  (stopLoss BELOW entry, takeProfit ABOVE entry)
 * For SELL: TP < entry < SL  (takeProfit BELOW entry, stopLoss ABOVE entry)
 * 
 * Also calculates the risk-to-reward ratio (R:R).
 * Returns { valid, rr, risk, reward, avgEntry, error } where valid=true if levels make sense.
 */
function validateLevelsForDirection(
  direction: string,
  entryZone: string,
  stopLoss: string,
  takeProfit: string
): { valid: boolean; rr: number; risk: number; reward: number; avgEntry: number; error?: string } {
  const defaultResult = { valid: false, rr: 0, risk: 0, reward: 0, avgEntry: 0 };

  // Parse all numbers from entry zone
  const entryNumbers = entryZone.match(/[\d.]+/g)?.map(Number).filter(n => !isNaN(n)) || [];
  if (entryNumbers.length === 0) {
    return { ...defaultResult, error: 'No numeric values in entryZone' };
  }
  const avgEntry = entryNumbers.reduce((a, b) => a + b, 0) / entryNumbers.length;

  const slNum = parseFloat(stopLoss);
  const tpNum = parseFloat(takeProfit);

  if (isNaN(slNum) || isNaN(tpNum)) {
    return { ...defaultResult, error: 'SL or TP is not a valid number' };
  }

  if (slNum <= 0 || tpNum <= 0) {
    return { ...defaultResult, error: 'SL or TP must be positive' };
  }

  if (direction === 'BUY') {
    // BUY: SL < entry < TP
    if (slNum >= avgEntry) {
      return { ...defaultResult, error: `BUY but SL (${slNum}) is NOT below entry (${avgEntry})` };
    }
    if (tpNum <= avgEntry) {
      return { ...defaultResult, error: `BUY but TP (${tpNum}) is NOT above entry (${avgEntry})` };
    }
    if (tpNum <= slNum) {
      return { ...defaultResult, error: `BUY but TP (${tpNum}) <= SL (${slNum})` };
    }

    const risk = avgEntry - slNum;
    const reward = tpNum - avgEntry;
    const rr = risk > 0 ? reward / risk : 0;

    return { valid: true, rr, risk, reward, avgEntry };
  } else if (direction === 'SELL') {
    // SELL: TP < entry < SL
    if (slNum <= avgEntry) {
      return { ...defaultResult, error: `SELL but SL (${slNum}) is NOT above entry (${avgEntry})` };
    }
    if (tpNum >= avgEntry) {
      return { ...defaultResult, error: `SELL but TP (${tpNum}) is NOT below entry (${avgEntry})` };
    }
    if (tpNum >= slNum) {
      return { ...defaultResult, error: `SELL but TP (${tpNum}) >= SL (${slNum})` };
    }

    const risk = slNum - avgEntry;
    const reward = avgEntry - tpNum;
    const rr = risk > 0 ? reward / risk : 0;

    return { valid: true, rr, risk, reward, avgEntry };
  }

  return { ...defaultResult, error: `Unknown direction: ${direction}` };
}

/**
 * Check a single pair for a potential trade setup
 */
export async function checkPairForSetup(strapi: any, userId: number, pair: string, timeframe: string) {
  try {
    // ========== MARKET STATUS CHECK ==========
    // Skip immediately if markets are closed (weekend/holiday)
    try {
      const { getMarketStatus } = await import('../../agent/services/market-hours.js');
      const marketStatus = getMarketStatus(pair);
      if (!marketStatus.open) {
        strapi.log.info(`[AI Monitor] ⏭️ SKIPPING ${pair} for user ${userId}: Markets closed (${marketStatus.reason || 'unknown reason'})`);
        return null;
      }
    } catch {
      // market-hours module not available — assume open and proceed
    }
    // ========== END MARKET STATUS CHECK ==========

    const isDayTrading = timeframe === '5m' || timeframe === '15m';
    const tradingStyle = isDayTrading ? 'day_trading' as const : 'swing' as const;

    strapi.log.info(`[AI Monitor] 🟡 STEP 1/5: Starting check for ${pair} on ${timeframe} (style=${tradingStyle}, userId=${userId})`);

    // Fetch user settings for environment and trading plan
    let traderEnvironment: 'demo' | 'real' = 'demo';
    let tradingPlanText: string | undefined;
    let hasTradingPlan = false;
    // SAFETY: 0, not a fabricated 10000. An unreadable balance must never be
    // treated as real money for risk sizing — the prompt below reports 0, and the
    // downstream sizing guards against a non-positive balance.
    let accountBalance = 0;
    let riskPercent = 1.0; // fallback — user's configured risk per trade
    let userEmail: string | undefined; // Store user email for notifications
    try {
      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });
      if (dbUser) {
        traderEnvironment = dbUser.ai_trader_environment || 'demo';
        riskPercent = dbUser.ai_trader_risk_percent || 1.0; // load user's risk % setting
        userEmail = dbUser.email; // Get user email

        // ========== HARD TRADING-SESSION GATE ==========
        // Mirror the Price Engine / Auto-Trader gate: if every active strategy that
        // governs this pair is currently inside one of its "inactive" session
        // windows, skip the pair entirely (no alert, no auto-execute).
        // Previously only the PROMPT context excluded such strategies, so the LLM
        // could still emit a setup and the AI Monitor would execute it — which is
        // why the session pause worked for the Price Engine but not for users
        // whose trades run through the AI Monitor.
        const strategies: any[] = Array.isArray((dbUser as any).trading_plan?.strategies)
          ? (dbUser as any).trading_plan.strategies
          : [];
        const pairUpper = String(pair).toUpperCase();
        const monitorTimeZone = typeof (dbUser as any)?.timezone === 'string' && (dbUser as any).timezone.trim()
          ? (dbUser as any).timezone.trim()
          : null;
        const applicableStrategies = strategies.filter((s: any) => {
          if (!s || s.active === false) return false;
          const pairs = Array.isArray(s.pairs) ? s.pairs : [];
          if (pairs.length === 0) return true; // no pairs ⇒ applies to every pair
          return pairs.some((p: string) => String(p).toUpperCase() === pairUpper);
        });
        if (
          applicableStrategies.length > 0 &&
          applicableStrategies.every((s: any) =>
            isInAnyInactiveSession(normalizeInactiveSessions(s.inactiveSessions), new Date(), monitorTimeZone)
          )
        ) {
          strapi.log.info(
            `[AI Monitor] ⏸️ SKIPPING ${pair} for user ${userId}: strategy is inside an inactive trading session window.`
          );
          return null;
        }
        // ========== END HARD TRADING-SESSION GATE ==========
        if (dbUser.trading_plan) {
          tradingPlanText = formatTradingPlanForPrompt(dbUser.trading_plan);
          hasTradingPlan = !!(dbUser.trading_plan.checklistItems?.length || dbUser.trading_plan.strategies?.length);
        }

        // Fetch user's account balance from Capital.com
        try {
          const { getAccountInfo } = await import('../../ai-trader/services/ai-trader.js');
          const accountInfo = await getAccountInfo(strapi, userId, traderEnvironment);
          accountBalance = accountInfo.balance;
        } catch (balErr: any) {
          strapi.log.warn(
            `[AI Monitor] Could not fetch account balance for user ${userId} (${balErr?.message}) — reporting 0.`
          );
        }
      }
    } catch (err: any) {
      strapi.log.warn(`[AI Monitor] ⚠️ Error fetching user settings for ${pair}: ${err.message}`);
    }

    strapi.log.info(`[AI Monitor] 🟡 STEP 2/5: User settings for ${pair}: environment=${traderEnvironment}, email=${userEmail || 'none'}, hasTradingPlan=${hasTradingPlan}, accountBalance=${accountBalance}, riskPercent=${riskPercent}%`);

    const marketContext = await getMarketContext(
      strapi, userId, pair, timeframe as any, traderEnvironment, undefined, STYLE_ZONE_LOOKBACK[tradingStyle] || 100
    );
    const marketContextStr = formatMarketContext(marketContext);

    strapi.log.info(`[AI Monitor] 🟡 STEP 3/5: Market context for ${pair}: price=${marketContext?.price?.mid || 'N/A'}, bid=${marketContext?.price?.bid || 'N/A'}, ask=${marketContext?.price?.ask || 'N/A'}, trend=${marketContext?.trend || 'N/A'}, candles=${marketContext?.candles?.length || 0}, supportLevels=${marketContext?.supportLevels?.length || 0}, resistanceLevels=${marketContext?.resistanceLevels?.length || 0}, ema20=${marketContext?.ema20 || 'N/A'}, ema50=${marketContext?.ema50 || 'N/A'}, rsi=${marketContext?.rsi14 || 'N/A'}`);

    const systemPrompt = buildSystemPrompt(tradingPlanText);

    // Monitor message: aligned with system prompt rules
    const monitorMessage = `You are performing an AUTOMATED MARKET MONITOR check for ${pair} on ${timeframe}.
Your task: Analyze the market data below and determine if there is a valid trade setup.

## VALID SETUP CRITERIA
A setup is VALID if price is showing a clear rejection/bounce at a technically significant level:
- A clean EMA20/EMA50 touch with a rejection candle (pin bar, engulfing, or strong close against the level)
- Price bouncing from a support level or rejecting from a resistance level
- A clean VWAP touch with a reaction candle

## IMPORTANT — SINGLE SIGNAL IS ENOUGH
- A SINGLE strong signal (e.g., a clean EMA50 touch with a bullish rejection candle at support) IS a valid setup
- You do NOT need VWAP alignment, multiple EMAs aligned, or 3+ confirming factors
- You do NOT need RSI to be in a specific range
- Do NOT require the checklist items to all be "confirmed" — just look for a clean bounce/rejection at a key level

## RISK MANAGEMENT
- If you see a valid bounce/rejection, provide realistic SL beyond the level and TP at the next key level
- R:R should be at least 1:1 (prefer 1:1.5+)

## CRITICAL — SL/TP PLACEMENT RULES
For a BUY setup: takeProfit MUST be ABOVE entryZone, and stopLoss MUST be BELOW entryZone.
For a SELL setup: stopLoss MUST be ABOVE entryZone, and takeProfit MUST be BELOW entryZone.
If you cannot determine realistic levels where the price flows logically (entry between SL and TP in the correct order), set status to "rejected".
Do NOT provide levels that result in a negative or inverted risk-to-reward ratio.

If you find a valid setup: setupData.status = "approved", direction = "BUY" or "SELL".
If no valid setup: setupData.status = "rejected", direction = "NEUTRAL".

Return valid JSON with the setupData object as specified in the system prompt.`;

    strapi.log.info(`[AI Monitor] 📝 Building user prompt for ${pair}...`);
    strapi.log.info(`[AI Monitor] 📝 System prompt length: ${systemPrompt.length} chars`);
    strapi.log.info(`[AI Monitor] 📝 Market context string length: ${marketContextStr.length} chars`);

    const userPrompt = buildUserPrompt({
      message: monitorMessage,
      intent: 'setup_evaluation',
      pair,
      timeframe,
      marketContext: marketContextStr,
      accountBalance: accountBalance || 10000,
      dailyTradeCount: 0,
      dailyMaxTrades: 10,
      disciplineScore: 80,
      recentTradesSummary: 'No recent trades (automated monitoring check).',
    });

    const aiConfig = await getUserAiConfig(strapi, userId);
    strapi.log.info(`[AI Monitor] 🟡 STEP 4/5: Calling LLM for ${pair}: provider=${aiConfig.provider}, apiKeyPresent=${!!aiConfig.apiKey}`);
    strapi.log.info(`[AI Monitor] 📤 PROMPT for ${pair} (first 500 chars): ${userPrompt.substring(0, 500)}`);
    
    let rawResponse: string;
    try {
      rawResponse = await callLLM(aiConfig, systemPrompt, userPrompt);
    } catch (llmErr: any) {
      strapi.log.error(`[AI Monitor] ❌ LLM CALL FAILED for ${pair}: ${llmErr.message}`);
      strapi.log.error(`[AI Monitor] ❌ LLM provider=${aiConfig.provider}, apiKeyPresent=${!!aiConfig.apiKey}`);
      return null;
    }
    
    // Log raw LLM response in full for debugging
    strapi.log.info(`[AI Monitor] 🔵 RAW LLM RESPONSE (${aiConfig.provider}) for ${pair}:`);
    strapi.log.info(`[AI Monitor] 🔵 RESPONSE LENGTH: ${rawResponse.length} chars`);
    strapi.log.info(`[AI Monitor] 🔵 FULL RESPONSE START: ${rawResponse.substring(0, 3000)}`);
    if (rawResponse.length > 3000) {
      strapi.log.info(`[AI Monitor] 🔵 FULL RESPONSE END (last 500 chars): ...${rawResponse.substring(rawResponse.length - 500)}`);
    }

    strapi.log.info(`[AI Monitor] 🟡 STEP 5/5: Parsing LLM response for ${pair}...`);
    const response = parseMonitorResponse(rawResponse, strapi, pair);
    
    if (!response) {
      strapi.log.warn(`[AI Monitor] ❌ PARSE FAILED: parseMonitorResponse returned null for ${pair}. Raw response was ${rawResponse.length} chars. Check logs above for the full response.`);
    } else {
      strapi.log.info(`[AI Monitor] 📊 PARSED RESULT for ${pair}: status=${response.status}, direction=${response.direction}, confidence=${response.confidence}, type=${response.type}, entryZone="${response.entryZone}", stopLoss="${response.stopLoss}", takeProfit="${response.takeProfit}", reasoning="${(response.reasoning || '').substring(0, 200)}", needsFallback=${response._needsLevelFallback === true}`);
    }

    if (response && response.status === 'approved' && response.direction !== 'NEUTRAL') {
      strapi.log.info(`[AI Monitor] ✅ APPROVED SETUP for ${pair}: ${response.direction} (confidence: ${response.confidence})`);
      strapi.log.info(`[AI Monitor] ➡️ Levels before fallback: entry="${response.entryZone}", SL="${response.stopLoss}", TP="${response.takeProfit}"`);

      let entryZone = response.entryZone || '';
      let stopLoss = response.stopLoss || '';
      let takeProfit = response.takeProfit || '';

      // === FALLBACK: If LLM approved but didn't provide levels, derive them from market context ===
      const needsFallback = response._needsLevelFallback === true ||
        !entryZone || !stopLoss || !takeProfit ||
        !/\d/.test(entryZone) || !/\d/.test(stopLoss) || !/\d/.test(takeProfit);

      if (needsFallback) {
        strapi.log.info(`[AI Monitor] ⚠️ LEVEL FALLBACK NEEDED for ${pair}: _needsLevelFallback=${response._needsLevelFallback}, hasEntry=${!!/\d/.test(entryZone)}, hasSL=${!!/\d/.test(stopLoss)}, hasTP=${!!/\d/.test(takeProfit)}, hasMarketContext=${!!(marketContext && marketContext.price)}`);
      }

      if (needsFallback && marketContext && marketContext.price) {
        strapi.log.info(`[AI Monitor] ⚠️ Filling in missing levels from market data for ${pair}: price=${marketContext.price?.mid}, bid=${marketContext.price?.bid}, ask=${marketContext.price?.ask}`);

        const currentBid = marketContext.price?.bid || marketContext.price?.mid || 0;
        const currentAsk = marketContext.price?.ask || marketContext.price?.mid || 0;
        const currentPrice = marketContext.price?.mid || 0;
        const supportLevels = marketContext.supportLevels || [];
        const resistanceLevels = marketContext.resistanceLevels || [];
        const ema20 = marketContext.ema20;
        const ema50 = marketContext.ema50;

        if (response.direction === 'BUY') {
          if (!entryZone || !/\d/.test(entryZone)) {
            const mid = (currentBid + currentAsk) / 2;
            entryZone = `${(mid * 0.9995).toFixed(4)} - ${(mid * 1.0005).toFixed(4)}`;
          }
          if (!stopLoss || !/\d/.test(stopLoss)) {
            // SL: use the nearest support level below price, or EMA20/50, or 0.5% below
            const slPrice = supportLevels.length > 0
              ? supportLevels[0] * 0.999  // nearest support, with a small buffer
              : ema20 ? ema20 * 0.998
              : currentPrice * 0.995;
            stopLoss = slPrice.toFixed(4);
          }
          if (!takeProfit || !/\d/.test(takeProfit)) {
            // TP: use the NEAREST resistance level above price (index 0), not the furthest
            // The support/resistance arrays are sorted nearest-to-farthest from current price
            const tpPrice = resistanceLevels.length > 0
              ? resistanceLevels[0]      // nearest resistance — closest target
              : currentPrice * 1.008;     // fallback: 0.8% above
            takeProfit = tpPrice.toFixed(4);
          }
        } else if (response.direction === 'SELL') {
          if (!entryZone || !/\d/.test(entryZone)) {
            const mid = (currentBid + currentAsk) / 2;
            entryZone = `${(mid * 0.9995).toFixed(4)} - ${(mid * 1.0005).toFixed(4)}`;
          }
          if (!stopLoss || !/\d/.test(stopLoss)) {
            // SL: use the nearest resistance level above price
            const slPrice = resistanceLevels.length > 0
              ? resistanceLevels[0] * 1.001  // nearest resistance, with a small buffer
              : ema20 ? ema20 * 1.002
              : currentPrice * 1.005;
            stopLoss = slPrice.toFixed(4);
          }
          if (!takeProfit || !/\d/.test(takeProfit)) {
            // TP: use the NEAREST support level below price (index 0)
            const tpPrice = supportLevels.length > 0
              ? supportLevels[0]      // nearest support — closest target
              : currentPrice * 0.992;  // fallback: 0.8% below
            takeProfit = tpPrice.toFixed(4);
          }
        }
      }

      // === RR VALIDATION ===
      // Before creating the alert, validate that SL and TP are logically placed
      // for the given direction, and calculate the risk-to-reward ratio.
      const levelValidation = validateLevelsForDirection(response.direction, entryZone, stopLoss, takeProfit);

      if (!levelValidation.valid) {
        strapi.log.warn(
          `[AI Monitor] ❌ LEVEL VALIDATION FAILED for ${pair} ${response.direction}: ${levelValidation.error}. ` +
          `entry="${entryZone}", SL="${stopLoss}", TP="${takeProfit}". Discarding setup.`
        );
        return null;
      }

      // Log RR for debugging — even if RR is low (< 1.0), we still create the alert
      // to let the user decide. But we log a warning so we can track this.
      if (levelValidation.rr < 0.3) {
        strapi.log.warn(
          `[AI Monitor] ⚠️ VERY LOW RR for ${pair} ${response.direction}: RR=${levelValidation.rr.toFixed(2)} ` +
          `(risk=${levelValidation.risk.toFixed(4)}, reward=${levelValidation.reward.toFixed(4)}). ` +
          `Alert WILL be created — user can decide.`
        );
      } else if (levelValidation.rr < 1.0) {
        strapi.log.info(
          `[AI Monitor] 📉 LOW RR for ${pair} ${response.direction}: RR=${levelValidation.rr.toFixed(2)} ` +
          `(risk=${levelValidation.risk.toFixed(4)}, reward=${levelValidation.reward.toFixed(4)}). ` +
          `Alert WILL be created — may be a high-probability setup.`
        );
      } else {
        strapi.log.info(
          `[AI Monitor] ✅ ACCEPTABLE RR for ${pair} ${response.direction}: RR=${levelValidation.rr.toFixed(2)} ` +
          `(risk=${levelValidation.risk.toFixed(4)}, reward=${levelValidation.reward.toFixed(4)})`
        );
      }

      // === POSITION SIZE CALCULATION ===
      // Calculate the suggested trade size based on user's risk percentage and account balance.
      // This ensures that if the user executes this trade with the suggested size,
      // the dollar risk will match their configured risk % (e.g. 1% of $645 = $6.45).
      const avgEntryPrice = levelValidation.avgEntry;
      const riskPerUnit = levelValidation.risk; // price difference between entry and SL
      const riskAmount = accountBalance * (riskPercent / 100); // dollar amount at risk
      let suggestedSize = 1.0;
      if (riskPerUnit > 0) {
        // Floor (never round up) so the size can never exceed the configured risk.
        suggestedSize = Math.floor((riskAmount / riskPerUnit) * 100) / 100;
        // Sanity guard only (see position-sizing.ts) — replaces the old hard cap
        // of 100 units, which under-sized forex/gold/index positions.
        suggestedSize = capSizeByNotional(suggestedSize, avgEntryPrice, accountBalance).size;
        // Do NOT upsize to a minimum here — that would risk MORE than configured.
      }
      const riskAmountDisplay = riskAmount.toFixed(2);

      strapi.log.info(
        `[AI Monitor] 💰 Position size calc for ${pair}: riskPercent=${riskPercent}%, ` +
        `accountBalance=$${accountBalance}, riskAmount=$${riskAmountDisplay}, ` +
        `riskPerUnit=${riskPerUnit.toFixed(4)}, suggestedSize=${suggestedSize}`
      );

      const finalResult = {
        pair: response.pair || pair,
        direction: response.direction,
        entryZone,
        stopLoss,
        takeProfit,
        confidence: response.confidence || 50,
        reasoning: response.reasoning || 'Setup detected by AI monitor.',
        type: response.type || 'Market Analysis',
        userEmail, // Pass user email along with the result
        calculatedRR: parseFloat(levelValidation.rr.toFixed(2)), // Add RR to result for logging/display
        suggestedSize, // <-- ADDED: preporučena veličina pozicije na osnovu risk %
        riskAmount: parseFloat(riskAmountDisplay), // <-- ADDED: dolar iznos rizika
        accountBalance, // <-- ADDED: balans računa za prikaz
        riskPercent, // <-- ADDED: % rizika koji korisnik koristi
      };

      strapi.log.info(
        `[AI Monitor] ✅ FINAL RESULT for ${pair}: direction=${finalResult.direction}, ` +
        `entry="${finalResult.entryZone}", SL="${finalResult.stopLoss}", TP="${finalResult.takeProfit}", ` +
        `RR=${finalResult.calculatedRR}, confidence=${finalResult.confidence}, type=${finalResult.type}`
      );

      return finalResult;
    }

    if (response) {
      strapi.log.info(`[AI Monitor] ⏭️ SKIPPED ${pair}: status=${response.status}, direction=${response.direction}, reason="${(response.reasoning || '').substring(0, 200)}"`);
    } else {
      strapi.log.warn(`[AI Monitor] ❌ NO PARSEABLE RESPONSE for ${pair} — parseMonitorResponse returned null`);
    }

    return null;
  } catch (err: any) {
    strapi.log.warn(`[AI Monitor] Error checking ${pair}: ${err.message}`);
    return null;
  }
}

/**
 * Run a full monitoring check for a user
 * Automatically expires old pending alerts before creating new ones
 * Sends email notification when a new trade alert is created
 */
export async function runMonitoringCheck(strapi: any, userId: number): Promise<number> {
  const settings = await getMonitorSettings(strapi, userId);

  if (!settings.enabled || !settings.pairs.length) {
    strapi.log.info(`[AI Monitor] Skipping user ${userId}: monitoring disabled or no pairs`);
    return 0;
  }

  strapi.log.info(`[AI Monitor] Running check for user ${userId} on pairs: ${settings.pairs.join(', ')}`);

  // Auto-expire old pending alerts that are stale (older than 2x the timeframe duration)
  const timeframeMinutes = parseTimeframeToMinutes(settings.timeframe);
  const maxAlertAgeMs = timeframeMinutes * 2 * 60 * 1000; // 2x the timeframe
  const cutoffTime = new Date(Date.now() - maxAlertAgeMs);

  try {
    const expiredAlerts = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
      where: {
        user: userId,
        status: 'pending_review',
        createdAt: { $lt: cutoffTime.toISOString() },
      },
    });

    for (const alert of expiredAlerts) {
      await strapi.db.query('api::ai-monitor.ai-monitor').update({
        where: { id: alert.id },
        data: { status: 'expired' },
      });
    }

    if (expiredAlerts.length > 0) {
      strapi.log.info(`[AI Monitor] Auto-expired ${expiredAlerts.length} stale alert(s) for user ${userId}`);
    }
  } catch (err: any) {
    strapi.log.warn(`[AI Monitor] Could not expire old alerts: ${err.message}`);
  }

  let alertsCreated = 0;
  let lastUserEmail: string | undefined;

  // Recover any pending auto-execute alerts that were missed due to server restart.
  // If the server went down while a setTimeout was pending, those auto-executions
  // are lost. We check if any pending alerts are older than the auto-execute delay,
  // and if the user is on the allowed list, re-schedule them.
  try {
    const now = Date.now();
    const autoExecDelayMs = 60_000; // Same as AUTO_EXECUTE_DELAY_MS
    // Only recover setups that are still actionable. An alert older than this describes
    // a market that no longer exists (its SL/TP/zone are stale), and firing a market
    // order against stale levels is how stops end up on the wrong side of the entry.
    const autoExecRecoveryMaxAgeMs = 30 * 60 * 1000; // 30 minutes
    const pendingOwnerAlerts = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
      where: {
        user: userId,
        status: 'pending_review',
        publishedAt: {
          $lt: new Date(now - autoExecDelayMs).toISOString(),
          $gt: new Date(now - autoExecRecoveryMaxAgeMs).toISOString(),
        },
      },
    });

    // Check if this user is allowed auto-execute
    const allowed = await isUserAllowedAutoExecute(strapi, userId);

    for (const pendingAlert of pendingOwnerAlerts) {
      if (allowed) {
        strapi.log.info(`[AI Monitor] 🔄 Recovering missed auto-execute for alert #${pendingAlert.id} (${pendingAlert.pair} ${pendingAlert.direction})`);

        // IMPORTANT: Mark the alert's publishedAt to now BEFORE scheduling auto-execute.
        // This prevents the recovery loop from re-scheduling this alert on the next cron
        // cycle if auto-execute fails and reverts the status back to pending_review.
        await strapi.db.query('api::ai-monitor.ai-monitor').update({
          where: { id: pendingAlert.id },
          data: { publishedAt: new Date() },
        });

        scheduleAutoExecute(
          strapi,
          userId,
          pendingAlert.id,
          pendingAlert.pair,
          pendingAlert.direction,
          pendingAlert.entryZone || '',
          pendingAlert.stopLoss || '',
          pendingAlert.takeProfit || '',
          pendingAlert.confidence || 50,
          pendingAlert.reasoning || '',
        );
      }
    }
  } catch (err: any) {
    strapi.log.warn(`[AI Monitor] Could not recover missed auto-executes: ${err.message}`);
  }

  strapi.log.info(`[AI Monitor] 🔄 Starting pair loop for user ${userId}: ${settings.pairs.join(', ')}`);

  for (const pair of settings.pairs) {
    strapi.log.info(`[AI Monitor] 🔄 Checking pair ${pair} for user ${userId}...`);
    try {
      const result = await checkPairForSetup(strapi, userId, pair, settings.timeframe);
      
      if (!result) {
        strapi.log.info(`[AI Monitor] ➡️ No result from checkPairForSetup for ${pair} — moving to next pair`);
      }
      if (result) {
        strapi.log.info(`[AI Monitor] 🔵 RESULT PRESENT for ${result.pair} — checking for duplicates...`);
        
        // ---- DEDUPLICATION CHECK ----
        // Before creating a new alert, check if there's already a pending alert
        // for the same pair with the same direction within the current timeframe window.
        // This prevents alert flooding when the cron runs frequently.
        const existingPending = await strapi.db.query('api::ai-monitor.ai-monitor').findOne({
          where: {
            user: userId,
            pair: result.pair,
            direction: result.direction,
            status: 'pending_review',
            createdAt: { $gte: new Date(Date.now() - maxAlertAgeMs).toISOString() },
          },
        });

        if (existingPending) {
          strapi.log.info(`[AI Monitor] ⏭️ DUPLICATE SKIPPED: ${result.pair} ${result.direction} — already pending since ${existingPending.createdAt}`);
          continue;
        }
        
        strapi.log.info(`[AI Monitor] ✅ NO DUPLICATE — creating alert for ${result.pair} ${result.direction}`);
        // ---- END DEDUPLICATION ----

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
        alertsCreated++;
        strapi.log.info(
          `[AI Monitor] 🎉 ALERT CREATED: id=${alert.id}, pair=${result.pair}, direction=${result.direction}, ` +
          `entry="${result.entryZone}", SL="${result.stopLoss}", TP="${result.takeProfit}", ` +
          `RR=${result.calculatedRR !== undefined ? result.calculatedRR : 'N/A'}, ` +
          `suggestedSize=${result.suggestedSize || 1.0}, riskAmount=$${result.riskAmount || 0}`
        );

        // Save user email from the result for notification
        if (result.userEmail) {
          lastUserEmail = result.userEmail;
        }

        // ---- AUTO-EXECUTE ----
        // If this user is in the owner's allowed list (ai_monitor_auto_execute_users),
        // schedule an auto-execution of the trade if the user doesn't respond within 1 minute.
        const allowed = await isUserAllowedAutoExecute(strapi, userId);
        if (allowed) {
          scheduleAutoExecute(
            strapi,
            userId,
            alert.id,
            result.pair,
            result.direction,
            result.entryZone,
            result.stopLoss,
            result.takeProfit,
            result.confidence,
            result.reasoning,
          );
        }
        // ---- END AUTO-EXECUTE ----

        // Send email notification — to the user who triggered the alert AND to all
        // users who are in the owner's ai_monitor_auto_execute_users list.
        const emailRecipients: string[] = [];

        if (result.userEmail) {
          emailRecipients.push(result.userEmail);
        }

        // Also add all auto-execute-allowed users' emails
        try {
          const ownerEmail = process.env.JOURNAL_USER_EMAIL;
          if (ownerEmail) {
            const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
              where: { email: ownerEmail },
            });
            if (ownerUser) {
              const rawAllowed = ownerUser.ai_monitor_auto_execute_users;
              const allowedUserIds: number[] = Array.isArray(rawAllowed) ? rawAllowed : [];
              if (allowedUserIds.length > 0) {
                const allowedUsers = await strapi.db.query('plugin::users-permissions.user').findMany({
                  where: { id: { $in: allowedUserIds } },
                });
                for (const u of allowedUsers) {
                  if (u.email && !emailRecipients.includes(u.email)) {
                    emailRecipients.push(u.email);
                  }
                }
              }
            }
          }
        } catch (err: any) {
          strapi.log.warn(`[AI Monitor] Failed to fetch auto-execute users for email: ${err.message}`);
        }

        const emailAlertData = {
          pair: result.pair,
          direction: result.direction,
          entryZone: result.entryZone,
          stopLoss: result.stopLoss,
          takeProfit: result.takeProfit,
          confidence: result.confidence,
          reasoning: result.reasoning,
          type: result.type,
          timeframe: settings.timeframe,
          createdAt: alert.createdAt,
          suggestedSize: result.suggestedSize,
          riskAmount: result.riskAmount,
          accountBalance: result.accountBalance,
          riskPercent: result.riskPercent,
        };

        for (const recipientEmail of emailRecipients) {
          try {
            const { sendTradeAlertEmail } = await import('../../../services/email.js');
            const emailResult = await sendTradeAlertEmail(recipientEmail, emailAlertData);

            if (emailResult.success) {
              strapi.log.info(`[AI Monitor] 📧 Email sent to ${recipientEmail} for ${result.pair}`);
            } else {
              strapi.log.warn(`[AI Monitor] 📧 Email not sent to ${recipientEmail}: ${emailResult.message}`);
            }
          } catch (emailErr: any) {
            strapi.log.warn(`[AI Monitor] 📧 Failed to send email to ${recipientEmail}: ${emailErr.message}`);
          }
        }
      }
    } catch (err: any) {
      strapi.log.error(`[AI Monitor] ❌ EXCEPTION for ${pair}: ${err.message}`);
      strapi.log.error(`[AI Monitor] ❌ Stack: ${err.stack}`);
    }
  }

  strapi.log.info(`[AI Monitor] ✅ DONE for user ${userId}: created ${alertsCreated} alert(s) out of ${settings.pairs.length} pair(s)`);
  return alertsCreated;
}

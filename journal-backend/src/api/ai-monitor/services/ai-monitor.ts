/**
 * AI Monitor Service
 * Periodically checks market conditions and generates trade alerts
 */

import { getMarketContext } from '../../agent/services/market-data';
import { buildSystemPrompt, buildUserPrompt, formatMarketContext, formatTradingPlanForPrompt } from '../../agent/services/prompts';
import { getUserAiConfig, callLLM } from '../../agent/services/agent';
import { getMonitorSettings } from '../controllers/ai-monitor';

/**
 * Check a single pair for a potential trade setup
 */
export async function checkPairForSetup(strapi: any, userId: number, pair: string, timeframe: string) {
  try {
    const isDayTrading = timeframe === '5m' || timeframe === '15m';
    const tradingStyle = isDayTrading ? 'day_trading' as const : 'swing' as const;

    strapi.log.info(`[AI Monitor] Checking ${pair} on ${timeframe}...`);

    const marketContext = await getMarketContext(strapi, userId, pair, timeframe as any);
    const marketContextStr = formatMarketContext(marketContext, tradingStyle);

    // Fetch the user's trading plan for additional context
    let tradingPlanText: string | undefined;
    let hasTradingPlan = false;
    let accountBalance = 10000; // fallback
    try {
      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });
      if (dbUser?.trading_plan) {
        tradingPlanText = formatTradingPlanForPrompt(dbUser.trading_plan);
        hasTradingPlan = !!(dbUser.trading_plan.checklistItems?.length || dbUser.trading_plan.strategies?.length);
      }

      // Fetch user's account balance from Capital.com
      try {
        const { getAccountInfo } = await import('../../ai-trader/services/ai-trader.js');
        const env = dbUser?.ai_trader_environment || 'demo';
        const accountInfo = await getAccountInfo(strapi, userId, env);
        accountBalance = accountInfo.balance;
      } catch {
        // fallback
      }
    } catch {
      // Ignore errors
    }

    const systemPrompt = buildSystemPrompt(tradingStyle, tradingPlanText);

    // Improved monitor message: no contradiction with system prompt's "must return JSON" rule
    const monitorMessage = `You are performing an AUTOMATED MARKET MONITOR check for ${pair} on ${timeframe}.
Your task: Analyze the market data below and determine if there is a valid trade setup.

REQUIREMENTS for approval:
- Clear entry opportunity with proper risk management (stop loss and take profit)
- Good technical confluence (support/resistance, trend alignment, etc.)
- Risk-to-reward ratio of at least 1:1.5

If you find a valid setup, respond with setupData.status = "approved" and set direction to "BUY" or "SELL".
If there is NO valid setup, respond with setupData.status = "rejected" and direction = "NEUTRAL".

You MUST ALWAYS return valid JSON with the setupData object as specified in the system prompt.`;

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
    const rawResponse = await callLLM(aiConfig, systemPrompt, userPrompt);

    const response = parseMonitorResponse(rawResponse, strapi, pair);

    if (response && response.status === 'approved' && response.direction !== 'NEUTRAL') {
      strapi.log.info(`[AI Monitor] ✅ Approved setup for ${pair}: ${response.direction} (confidence: ${response.confidence})`);
      return {
        pair: response.pair || pair,
        direction: response.direction,
        entryZone: response.entryZone || '',
        stopLoss: response.stopLoss || '',
        takeProfit: response.takeProfit || '',
        confidence: response.confidence || 50,
        reasoning: response.reasoning || 'Setup detected by AI monitor.',
        type: response.type || 'Market Analysis',
      };
    }

    if (response) {
      strapi.log.info(`[AI Monitor] ⏭️ Skipped ${pair}: status=${response.status}, direction=${response.direction}`);
    } else {
      strapi.log.warn(`[AI Monitor] ⚠️ No parseable response for ${pair}`);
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

  for (const pair of settings.pairs) {
    try {
      const result = await checkPairForSetup(strapi, userId, pair, settings.timeframe);
      if (result) {
        await strapi.db.query('api::ai-monitor.ai-monitor').create({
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
        alertsCreated++;
      }
    } catch (err: any) {
      strapi.log.warn(`[AI Monitor] Check failed for ${pair}: ${err.message}`);
    }
  }

  strapi.log.info(`[AI Monitor] Created ${alertsCreated} alert(s) for user ${userId}`);
  return alertsCreated;
}

function parseMonitorResponse(rawText: string, strapi?: any, pair?: string) {
  if (!rawText || rawText.trim().length === 0) {
    if (strapi) strapi.log.warn(`[AI Monitor] Empty response from LLM for ${pair || 'unknown'}`);
    return null;
  }

  let jsonStr = rawText.trim();

  // Remove markdown code block if present
  const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (jsonMatch) {
    jsonStr = jsonMatch[1].trim();
  }

  // Find first { and last }
  const firstBrace = jsonStr.indexOf('{');
  const lastBrace = jsonStr.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1) {
    jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
  } else {
    if (strapi) strapi.log.warn(`[AI Monitor] No JSON object found in LLM response for ${pair || 'unknown'}: ${rawText.substring(0, 200)}`);
    return null;
  }

  let parsed: any;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    if (strapi) strapi.log.warn(`[AI Monitor] Failed to parse JSON from LLM for ${pair || 'unknown'}: ${jsonStr.substring(0, 300)}`);
    return null;
  }

  // Try setupData first (standard format), then fall back to top-level fields
  const setupData = parsed.setupData;
  if (setupData) {
    return {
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
  }

  // Fallback: try top-level fields (in case LLM didn't nest under setupData)
  if (parsed.status || parsed.direction) {
    if (strapi) strapi.log.info(`[AI Monitor] Using top-level fields as fallback for ${pair || 'unknown'}`);
    return {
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
  }

  if (strapi) strapi.log.warn(`[AI Monitor] LLM response missing setupData and top-level fields for ${pair || 'unknown'}: ${JSON.stringify(parsed).substring(0, 300)}`);
  return null;
}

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

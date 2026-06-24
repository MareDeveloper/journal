/**
 * AI Trading Mentor Agent Service
 *
 * Orchestrates the full pipeline:
 *   1. Parse user intent from analytics.ts payload
 *   2. Fetch live market data from Capital.com API
 *   3. Build the system prompt + user prompt with market context
 *   4. Call the LLM (Gemini or DeepSeek, whichever the user configured)
 *   5. Parse the structured JSON response
 *   6. Return AgentResponse to the frontend
 */

import axios from 'axios';
import 'dotenv/config';
import { getMarketContext, getMarketSnapshots } from './market-data';
import { buildSystemPrompt, buildUserPrompt, formatMarketContext } from './prompts';

interface AnalysisIntent {
  type: 'market_analysis' | 'setup_evaluation' | 'risk_assessment' | 'discipline_review' | 'performance_report' | 'help' | 'day_trading';
  pair: string | null;
  timeframe: string | null;
  userThesis: string;
  trading_style?: 'swing' | 'day_trading';
}

interface AgentRequest {
  userId: string;
  message: string;
  intent: AnalysisIntent;
  context: {
    accountBalance: number;
    recentTradesSummary: string;
    disciplineScore: number;
    dailyTradeCount: number;
    dailyMaxTrades: number;
    riskPercent: number;
    traderEnvironment: string;
    hasTradingPlan: boolean;
  };
}

interface SetupEvaluation {
  type: string;
  pair: string;
  timeframe: string;
  direction?: 'BUY' | 'SELL' | 'NEUTRAL';
  status: 'approved' | 'rejected' | 'pending';
  confidence: number;
  reasoning: string;
  riskLevel: 'low' | 'medium' | 'high';
  entryZone?: string;
  stopLoss?: string;
  takeProfit?: string;
  rMultiple?: number;
}

interface AgentResponse {
  analysis: string;
  setupValidity?: 'Approved' | 'Rejected' | 'Needs Adjustment' | null;
  calculatedRiskPercentage?: number | null;
  technicalSummary?: string | null;
  mentorFeedback?: string | null;
  actionItems: string[];
  setupData?: SetupEvaluation | null;
}

/**
 * Get the user's AI configuration (provider + API key)
 * Falls back to the app owner's config if the user doesn't have their own.
 */
async function getUserAiConfig(strapi: any, userId: number): Promise<{ provider: string; apiKey: string }> {
  const { decrypt } = await import('../../../utils/encryption.js');

  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId },
  });

  if (!dbUser) {
    throw new Error('User not found');
  }

  // Helper to decrypt a value
  const decryptValue = (val: string): string => {
    try {
      return decrypt(val);
    } catch {
      return val;
    }
  };

  // 1. Check if the current user has their own AI config
  if (dbUser.ai_api_key) {
    return {
      provider: dbUser.ai_provider || 'gemini',
      apiKey: decryptValue(dbUser.ai_api_key),
    };
  }

  // 2. Fall back to the app owner's AI config (global/shared)
  const ownerEmail = process.env.JOURNAL_USER_EMAIL;
  if (ownerEmail) {
    const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email: ownerEmail },
    });

    if (ownerUser?.ai_api_key) {
      strapi.log.info(`[Agent] Using owner's AI config as fallback for user ${userId}`);
      return {
        provider: ownerUser.ai_provider || 'gemini',
        apiKey: decryptValue(ownerUser.ai_api_key),
      };
    }
  }

  // 3. No config found at all
  return {
    provider: dbUser.ai_provider || 'gemini',
    apiKey: '',
  };
}

/**
 * Call the LLM with the system prompt + user prompt
 */
async function callLLM(
  config: { provider: string; apiKey: string },
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  if (!config.apiKey) {
    throw new Error('AI API key not configured. Please set your API key in Settings.');
  }

  if (config.provider === 'deepseek') {
    return callDeepSeek(config.apiKey, systemPrompt, userPrompt);
  }

  return callGemini(config.apiKey, systemPrompt, userPrompt);
}

async function callGemini(apiKey: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent';

  const response = await axios.post(
    url,
    {
      contents: [
        {
          role: 'user',
          parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }],
        },
      ],
    },
    {
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      timeout: 30000,
    }
  );

  const text = response.data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Empty response from Gemini');
  }

  return text;
}

async function callDeepSeek(apiKey: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const url = 'https://api.deepseek.com/chat/completions';

  const response = await axios.post(
    url,
    {
      model: 'deepseek-chat',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      response_format: { type: 'json_object' },
      stream: false,
    },
    {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      timeout: 30000,
    }
  );

  const text = response.data?.choices?.[0]?.message?.content;
  if (!text) {
    throw new Error('Empty response from DeepSeek');
  }

  return text;
}

/**
 * Parse the LLM response (which should be JSON) into our AgentResponse structure
 */
function parseLLMResponse(rawText: string): AgentResponse {
  // Try to extract JSON from the response (Gemini sometimes wraps in markdown)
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
  }

  let parsed: any;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    // If JSON parsing fails, wrap the raw text in our structure
    return {
      analysis: rawText.substring(0, 500),
      actionItems: [],
    };
  }

  // Build the response with defaults for missing fields
  return {
    analysis: parsed.analysis || 'Analysis complete.',
    setupValidity: parsed.setupValidity || null,
    calculatedRiskPercentage: parsed.calculatedRiskPercentage ?? null,
    technicalSummary: parsed.technicalSummary || null,
    mentorFeedback: parsed.mentorFeedback || null,
    actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems : [],
    setupData: parsed.setupData || null,
  };
}

// ================================================
// PUBLIC API — exported for use in other modules
// ================================================

export { getUserAiConfig, callLLM };

/**
 * Main entry point: analyze with the AI agent
 *
 * @param strapi - Strapi instance
 * @param params - The request payload from the frontend
 * @returns AgentResponse - Structured response for the UI
 */
export async function analyzeWithAgent(
  strapi: any,
  params: AgentRequest
): Promise<AgentResponse> {
  const { message, intent, context, userId } = params;

  // 1. Get user config
  const userIdNum = parseInt(userId, 10);
  if (isNaN(userIdNum)) {
    throw new Error('Invalid user ID');
  }

  const aiConfig = await getUserAiConfig(strapi, userIdNum);

  // 2. Determine trading style from intent
  const tradingStyle: 'swing' | 'day_trading' =
    intent.trading_style === 'day_trading' || intent.type === 'day_trading' ? 'day_trading' : 'swing';

  // 3. Check if markets are open or closed using market-hours service
  let marketStatus: { open: boolean; reason?: string; label: string; nextOpen?: string; lastClose?: string } = { open: true, label: 'open' };
  try {
    const { getMarketStatus } = await import('./market-hours.js');
    marketStatus = getMarketStatus();
  } catch {
    // market-hours module not available, assume open
  }

  // 4. Fetch market data if this is a market analysis or setup evaluation
  let marketContextStr: string | undefined;
  let marketContext: any = null;
  let isMarketClosedAnalysis = false;

  if (intent.type === 'market_analysis' || intent.type === 'setup_evaluation') {
    if (intent.pair) {
      if (marketStatus.open) {
        // Market is open — fetch live data as usual
        try {
          marketContext = await getMarketContext(
            strapi,
            userIdNum,
            intent.pair,
            (intent.timeframe as '5m' | '15m' | '1H' | '4H' | '1D') || '4H'
          );
          marketContextStr = formatMarketContext(marketContext, tradingStyle);
        } catch (err: any) {
          strapi.log.warn(`Market data fetch failed: ${err.message}`);
          marketContextStr = `Market data temporarily unavailable for ${intent.pair}. Error: ${err.message}`;
        }
      } else {
        // Market is CLOSED — fetch historical data for the last 7 trading days
        isMarketClosedAnalysis = true;
        strapi.log.info(`[Agent] Market closed for ${intent.pair}. Fetching historical data.`);

        try {
          const { getMarketStatusMessage, getClosedMarketAnalysisPrompt, getHistoricalPeriod } = await import('./market-hours.js');
          const { getHistoricalCandlesForPeriod, formatHistoricalSummary } = await import('./market-data.js');

          const period = getHistoricalPeriod();
          const { candles, price } = await getHistoricalCandlesForPeriod(
            strapi, userIdNum, intent.pair, period.from, period.to
          );

          // Build the market status message
          const statusMsg = getMarketStatusMessage(intent.pair);
          const historicalSummary = formatHistoricalSummary(intent.pair, candles, price);

          // Build the closed-market analysis prompt
          marketContextStr = getClosedMarketAnalysisPrompt(intent.pair, historicalSummary);

          // Add the market status at the top
          marketContextStr = `${statusMsg}\n\n${marketContextStr}`;

          // Create a minimal market context for the setupData fallback
          if (candles.length > 0) {
            const lastCandle = candles[candles.length - 1];
            marketContext = {
              price: {
                mid: price?.mid || lastCandle.close,
                bid: price?.bid || lastCandle.close,
                ask: price?.ask || lastCandle.close,
              },
              candles: candles.slice(-10),
              trend: lastCandle.close > candles[0].open ? 'bullish' as const : 'bearish' as const,
              rsi14: undefined,
            };
          }
        } catch (err: any) {
          strapi.log.warn(`Historical data fetch failed: ${err.message}`);
          marketContextStr = `Market is currently CLOSED. Historical data could not be retrieved. ${err.message}`;
        }
      }
    }
  }

  // 5. Fetch the user's trading plan (if they have one) for additional context
  let tradingPlanText: string | undefined;
  try {
    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userIdNum },
    });
    if (dbUser?.trading_plan) {
      const { formatTradingPlanForPrompt } = await import('./prompts.js');
      tradingPlanText = formatTradingPlanForPrompt(dbUser.trading_plan);
      if (tradingPlanText) {
        strapi.log.info(`[Agent] Loaded trading plan for user ${userIdNum}`);
      }
    }
  } catch (err: any) {
    strapi.log.warn(`[Agent] Could not load trading plan for user ${userIdNum}: ${err.message}`);
  }

  // 6. Build prompts with market status context and optional trading plan
  //
  // IMPORTANT: If the user HAS a custom trading plan (checklist + strategies),
  // the trading plan text is injected into the system prompt. The LLM will then
  // use the user's own rules as primary instructions instead of hardcoded defaults.
  // If they DON'T have a plan, the LLM falls back to the default built-in rules
  // (1% risk, R:R 1:1.5, etc.).
  const systemPrompt = buildSystemPrompt(tradingStyle, tradingPlanText);

  // Add market status to user prompt context
  let userPromptExtra = '';
  if (!marketStatus.open) {
    userPromptExtra = `\n\n## CURRENT MARKET STATUS\nMarket is CLOSED: ${marketStatus.reason || 'Weekend/holiday'}`;
    if (marketStatus.nextOpen) {
      const nextOpenDate = new Date(marketStatus.nextOpen);
      userPromptExtra += `\nNext open: ${nextOpenDate.toUTCString()}`;
    }
  }

  // Add user's actual risk settings
  userPromptExtra += `\n\n## USER'S RISK SETTINGS\n`;
  userPromptExtra += `- Risk per trade: ${context.riskPercent}% of account balance\n`;
  userPromptExtra += `- Trading environment: ${context.traderEnvironment}\n`;
  userPromptExtra += `- Account balance (live from Capital.com): $${context.accountBalance.toLocaleString()}\n`;
  if (context.hasTradingPlan && tradingPlanText) {
    userPromptExtra += `- Custom trading plan: YES (see system prompt for details)\n`;
  } else {
    userPromptExtra += `- Custom trading plan: NO (use default rules)\n`;
  }

  const userPrompt = buildUserPrompt({
    message: message + userPromptExtra,
    intent: intent.type,
    pair: intent.pair,
    timeframe: intent.timeframe,
    marketContext: marketContextStr,
    accountBalance: context.accountBalance,
    dailyTradeCount: context.dailyTradeCount,
    dailyMaxTrades: context.dailyMaxTrades,
    disciplineScore: context.disciplineScore,
    recentTradesSummary: context.recentTradesSummary,
  });

  // 7. Call the LLM
  let rawResponse: string;
  try {
    rawResponse = await callLLM(aiConfig, systemPrompt, userPrompt);
  } catch (err: any) {
    strapi.log.error('LLM call failed:', err.message);
    return {
      analysis: `❌ AI analysis failed: ${err.message || 'LLM service unavailable'}. Please check your API key in Settings.`,
      actionItems: ['Check your AI API key in Settings', 'Ensure you have sufficient API credits'],
    };
  }

  // 8. Parse the response
  const response = parseLLMResponse(rawResponse);

  // 9. If market analysis or setup evaluation, ensure setupData is present
  // The frontend needs setupData to show evaluation info in chat or trade suggestion card
  if (intent.type === 'market_analysis' || intent.type === 'setup_evaluation') {
    if (!response.setupData && marketContext) {
      // LLM didn't include setupData — build a fallback
      const currentPrice = marketContext.price?.mid || 0;
      const currentBid = marketContext.price?.bid || 0;
      const currentAsk = marketContext.price?.ask || 0;

      let fallbackStatus: 'approved' | 'rejected' | 'pending';
      let fallbackDirection: 'BUY' | 'SELL' | 'NEUTRAL';

      if (response.setupValidity === 'Approved') {
        fallbackStatus = 'approved';
        fallbackDirection = marketContext?.trend === 'bullish' ? 'BUY' : marketContext?.trend === 'bearish' ? 'SELL' : 'NEUTRAL';
      } else if (response.setupValidity === 'Rejected') {
        fallbackStatus = 'rejected';
        fallbackDirection = 'NEUTRAL';
      } else {
        fallbackStatus = 'pending';
        fallbackDirection = 'NEUTRAL';
      }

      response.setupData = {
        type: 'Market Analysis',
        pair: intent.pair || 'EUR/USD',
        timeframe: intent.timeframe || '4H',
        direction: fallbackDirection,
        status: fallbackStatus,
        confidence: fallbackStatus === 'approved' ? (marketContext?.rsi14 ? Math.round(Math.abs(marketContext.rsi14 - 50) * 2 + 30) : 50) : 0,
        reasoning: response.technicalSummary || response.mentorFeedback || response.analysis?.substring(0, 200) || 'Analysis complete.',
        riskLevel: response.calculatedRiskPercentage && response.calculatedRiskPercentage > 1 ? 'high' :
                   response.calculatedRiskPercentage && response.calculatedRiskPercentage > 0.5 ? 'medium' : 'low',
        entryZone: currentBid && fallbackStatus === 'approved' ? `${(currentBid - (currentPrice * 0.002)).toFixed(4)} - ${currentBid.toFixed(4)}` : undefined,
        stopLoss: currentBid && fallbackStatus === 'approved' ? `${(currentBid - (currentPrice * 0.005)).toFixed(4)}` : undefined,
        takeProfit: currentAsk && fallbackStatus === 'approved' ? `${(currentAsk + (currentPrice * 0.005)).toFixed(4)}` : undefined,
        rMultiple: fallbackStatus === 'approved' ? 2.0 : undefined,
      };
    }

    // Log what's being returned for debugging
    strapi.log.info(`[Agent] Returning setupData: ${JSON.stringify(response.setupData)}`);
  }

  // 10. Log the interaction for debugging
  strapi.log.debug(`[Agent] ${intent.type} | ${intent.pair || 'N/A'} | Response length: ${response.analysis.length} chars`);

  return response;
}

/**
 * Refresh market overview data for the dashboard strip
 * If optionalPairs is provided, fetches snapshots for only those pairs.
 */
export async function refreshMarketOverview(
  strapi: any,
  userId: number,
  optionalPairs?: string[]
): Promise<any[]> {
  try {
    const snapshots = await getMarketSnapshots(strapi, userId, optionalPairs);
    // Map instrument names back to our standard pair identifiers
    const instrumentToPair: Record<string, string> = {
      'EUR/USD': 'EUR/USD',
      'EURUSD': 'EUR/USD',
      'GBP/USD': 'GBP/USD',
      'GBPUSD': 'GBP/USD',
      'GOLD': 'XAU/USD',
      'Gold': 'XAU/USD',
      'USD/JPY': 'USD/JPY',
      'USDJPY': 'USD/JPY',
    };

    return snapshots.map((s: any) => {
      const rawName = s.instrumentName || s.epic || '';
      const pair = instrumentToPair[rawName] || instrumentToPair[s.epic] || rawName;

      return {
        pair,
        price: s.price.mid,
        change: s.price.change,
        changePercent: s.price.changePercent,
        trend: s.price.change >= 0 ? 'bullish' : 'bearish',
        signal: determineSignal(s.price.change, s.price.changePercent, s.price.change >= 0 ? 'bullish' : 'bearish'),
        status: s.status || 'closed',
      };
    });
  } catch (err: any) {
    strapi.log.warn('Market overview refresh failed:', err.message);
    return [];
  }
}

/**
 * Determine the trading signal based on price change %, magnitude, and trend direction.
 *
 * The threshold of 0.3% was too high for forex pairs, which typically move
 * 0.05%–0.20% daily. Now uses lower thresholds:
 *   - >= 0.10% → strong move → buy/sell regardless of previous trend
 *   - >= 0.05% → moderate move → buy/sell only when aligned with trend
 *   - < 0.05%  → minor move → wait
 */
function determineSignal(
  change: number,
  changePercent: number,
  trend: 'bullish' | 'bearish' | 'neutral'
): 'buy' | 'sell' | 'wait' {
  const absPct = Math.abs(changePercent);

  // Strong directional move — signal aligns with the move direction
  if (absPct >= 0.10) {
    return changePercent > 0 ? 'buy' : 'sell';
  }

  // Moderate move — only signal if the move aligns with the established trend
  if (absPct >= 0.05) {
    if (trend === 'bullish' && changePercent > 0) return 'buy';
    if (trend === 'bearish' && changePercent < 0) return 'sell';
  }

  // Small or inconclusive move — WAIT
  return 'wait';
}

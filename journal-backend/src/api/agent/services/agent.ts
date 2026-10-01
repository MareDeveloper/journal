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
import { GEMINI_MODEL, deepSeekModelParams } from '../../../services/llm-model';
import { STYLE_ZONE_LOOKBACK } from '../../../services/sl-tp-calculator';
import { capSizeByNotional } from '../../../services/position-sizing';
import { buildSystemPrompt, buildUserPrompt, formatMarketContext } from './prompts';

// ================================================
// NOVO: Candle interface (shared with market-data.ts)
// ================================================
interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timestamp: string;
}

interface MarketContext {
  epic: string;
  instrumentName: string;
  price: {
    bid: number;
    ask: number;
    mid: number;
    change: number;
    changePercent: number;
    timestamp: string;
  };
  candles: Candle[];
  ema20?: number;
  ema50?: number;
  vwap?: number;
  rsi14?: number;
  trend: 'bullish' | 'bearish' | 'neutral';
  supportLevels: number[];
  resistanceLevels: number[];
}

interface CalculatedLevels {
  entryZone: string;
  stopLoss: number;
  takeProfit: number;
  rMultiple: number;
  riskLevel: 'low' | 'medium' | 'high';
  suggestedSize: number;
  riskAmount: number;
  riskPercentOfAccount: number;
}

interface AnalysisIntent {
  type: 'market_analysis' | 'setup_evaluation' | 'risk_assessment' | 'discipline_review' | 'performance_report' | 'help' | 'day_trading';
  pair: string | null;
  /** All instruments named in the message (superset of `pair`). Enables multi-instrument analysis. */
  pairs?: string[] | null;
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
    monitorPairs?: string[];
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
  riskLevel?: 'low' | 'medium' | 'high';
  entryZone?: string;
  stopLoss?: string;
  takeProfit?: string;
  rMultiple?: number;
  suggestedSize?: number;
  riskAmount?: number;
  riskPercentOfAccount?: number;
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

// ================================================
// NOVO: Backend kalkulacija SL/TP/Size
// LLM više ne računa brojeve — backend radi matematiku.
// ================================================

/**
 * Calculate ATR (Average True Range) from candle data.
 */
function calculateATR(candles: Candle[], period: number = 14): number {
  if (!candles || candles.length <= period) return 0;
  
  const trueRanges: number[] = [];
  // Start from the most recent 'period' candles
  const startIndex = candles.length - period;
  
  for (let i = startIndex; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;
    
    const tr = Math.max(
      high - low, 
      Math.abs(high - prevClose), 
      Math.abs(low - prevClose)
    );
    trueRanges.push(tr);
  }
  
  if (trueRanges.length === 0) return 0;
  return trueRanges.reduce((a, b) => a + b, 0) / trueRanges.length;
}

/**
 * Calculate SL, TP, and position size in backend code.
 * This is called AFTER the LLM approves a setup (setupData.status === 'approved').
 *
 * @param direction - BUY or SELL (from LLM)
 * @param marketContext - Live market data with S/R levels, EMAs, ATR, etc.
 * @param accountBalance - Real account balance from Capital.com
 * @param riskPercent - User's configured risk per trade (e.g. 1.0 = 1%)
 * @param rrMultiplier - Optional custom Risk:Reward multiplier (e.g., 2.5 = 1:2.5).
 *                       If undefined, defaults to 2.0 (1:2).
 * @returns CalculatedLevels with all numeric values
 */
function calculateTradeLevels(
  direction: 'BUY' | 'SELL',
  marketContext: MarketContext,
  accountBalance: number,
  riskPercent: number,
  rrMultiplier?: number
): CalculatedLevels {
  const currentPrice = marketContext.price?.mid || 0;
  const currentBid = marketContext.price?.bid || 0;
  const currentAsk = marketContext.price?.ask || 0;
  const supportLevels = marketContext.supportLevels || [];
  const resistanceLevels = marketContext.resistanceLevels || [];
  const { candles } = marketContext;

  // ---- 1. Calculate ATR for dynamic SL ----
  const atr = calculateATR(candles);

  // ---- 2. Calculate Stop Loss ----
  let stopLoss: number;

  if (direction === 'BUY') {
    // For BUY: SL is below the nearest support level or 1.5× ATR below entry
    const bestSupport = supportLevels.length > 0
      ? Math.max(...supportLevels.filter(s => s < currentPrice))
      : null;
    
    if (bestSupport && bestSupport > 0 && (currentPrice - bestSupport) / currentPrice < 0.02) {
      // Use support level if it's within 2% of current price
      stopLoss = bestSupport * 0.999; // Just below support to avoid wick hunting
    } else if (atr > 0) {
      // Fallback: 1.5× ATR below entry
      stopLoss = currentBid - (atr * 1.5);
    } else {
      // Last resort: 0.5% below current price
      stopLoss = currentBid * 0.995;
    }
  } else {
    // For SELL: SL is above the nearest resistance level or 1.5× ATR above entry
    const bestResistance = resistanceLevels.length > 0
      ? Math.min(...resistanceLevels.filter(r => r > currentPrice))
      : null;
    
    if (bestResistance && bestResistance > 0 && (bestResistance - currentPrice) / currentPrice < 0.02) {
      stopLoss = bestResistance * 1.001; // Just above resistance
    } else if (atr > 0) {
      // Fallback: 1.5× ATR above entry
      stopLoss = currentAsk + (atr * 1.5);
    } else {
      // Last resort: 0.5% above current price
      stopLoss = currentAsk * 1.005;
    }
  }

  // Round SL to appropriate decimals (4 decimal places for forex)
  stopLoss = Math.round(stopLoss * 10000) / 10000;
  // Ensure SL is positive and not absurd
  if (stopLoss <= 0) stopLoss = direction === 'BUY' ? currentBid * 0.99 : currentAsk * 1.01;

  // ---- 3. Calculate Take Profit with dynamic RR ----
  const priceRisk = Math.abs(
    direction === 'BUY' ? currentBid - stopLoss : stopLoss - currentAsk
  );

  // Use provided rrMultiplier, or fallback to 2.0 (1:2)
  const effectiveRR = rrMultiplier && rrMultiplier > 0 ? rrMultiplier : 2.0;

  const takeProfit = direction === 'BUY'
    ? Math.round((currentBid + (priceRisk * effectiveRR)) * 10000) / 10000
    : Math.round((currentAsk - (priceRisk * effectiveRR)) * 10000) / 10000;

  const rMultiple = priceRisk > 0 ? effectiveRR : 0;

  // ---- 4. Calculate Position Size (risk %) ----
  const riskAmount = accountBalance * (riskPercent / 100);
  // Floor (never round up) so the size can never exceed the configured risk.
  const calculatedSize = priceRisk > 0
    ? Math.floor((riskAmount / priceRisk) * 100) / 100
    : 0;

  // Sanity guard only (see position-sizing.ts). Sizing stays risk-based.
  const { size: cappedSize } = capSizeByNotional(calculatedSize, currentPrice, accountBalance);
  // Hard guarantee: never risk more than riskAmount.
  const finalSize = (priceRisk > 0 && cappedSize * priceRisk > riskAmount + 1e-9)
    ? Math.floor((riskAmount / priceRisk) * 100) / 100
    : cappedSize;
  const actualRiskAmount = finalSize * priceRisk;
  const actualRiskPercent = accountBalance > 0
    ? (actualRiskAmount / accountBalance) * 100
    : 0;

  // ---- 5. Build entry zone using mid-point of bid/ask spread ----
  const entryMid = direction === 'BUY'
    ? (currentBid + currentAsk) / 2
    : (currentAsk + currentBid) / 2;
  // Zone width = 0.1% around mid-point (narrow but realistic)
  const entryZone = `${(entryMid * 0.9995).toFixed(4)} - ${(entryMid * 1.0005).toFixed(4)}`;

  // ---- 6. Risk level assessment ----
  const riskLevel: 'low' | 'medium' | 'high' = 
    rMultiple >= 1.5 ? 'low' : 
    rMultiple >= 1.0 ? 'medium' : 'high';

  return {
    entryZone,
    stopLoss,
    takeProfit,
    rMultiple,
    riskLevel,
    suggestedSize: finalSize,
    riskAmount: Math.round(actualRiskAmount * 100) / 100,
    riskPercentOfAccount: Math.round(actualRiskPercent * 100) / 100,
  };
}

/**
 * Get the user's AI configuration (provider + API key).
 *
 * POLICY: ONLY the app owner may supply/use an AI key. The owner always uses their
 * own config; every non-owner user (learning / AI-Trader / Auto-Trade users) uses
 * the OWNER's shared AI config — non-owners cannot add/use their own key, for all
 * engines (mentor, AI-Review, Backtesting, etc.). Their individually-set key on the
 * user row is ignored by design.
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

  const ownerEmail = process.env.JOURNAL_USER_EMAIL;
  const isOwner = !!ownerEmail && dbUser.email === ownerEmail;

  // POLICY: ONLY the app owner may use an AI API key. Non-owner users (learning /
  // AI-Trader / Auto-Trade users) always use the OWNER's shared AI config — they
  // must NOT fall back to (or provide) their own key, for any engine (including
  // Backtesting). An individually-added key on a non-owner row is intentionally
  // ignored so behaviour stays identical across all engines.
  const ownerUser = ownerEmail
    ? await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { email: ownerEmail },
      })
    : null;

  if (isOwner) {
    // Owner always uses their own config.
    if (dbUser.ai_api_key) {
      return {
        provider: dbUser.ai_provider || 'gemini',
        apiKey: decryptValue(dbUser.ai_api_key),
      };
    }
    // Owner could not use their own key → fall back to the (same) owner row.
    if (ownerUser?.ai_api_key) {
      return {
        provider: ownerUser.ai_provider || 'gemini',
        apiKey: decryptValue(ownerUser.ai_api_key),
      };
    }
    strapi.log.warn('[Agent] App owner has no AI API key configured.');
    return { provider: 'gemini', apiKey: '' };
  }

  // Non-owner → ALWAYS the owner's key, never their own.
  if (ownerUser?.ai_api_key) {
    return {
      provider: ownerUser.ai_provider || 'gemini',
      apiKey: decryptValue(ownerUser.ai_api_key),
    };
  }

  // No owner / owner has no key configured → no usable config for a non-owner.
  return { provider: 'gemini', apiKey: '' };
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
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

  const response = await axios.post(
    url,
    {
      system_instruction: {
        parts: [{ text: systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig: {
        response_mime_type: 'application/json',
      },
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

  // Model + thinking mode come from one place (src/services/llm-model.ts → DEEPSEEK_MODEL /
  // DEEPSEEK_THINKING). Thinking is DISABLED by default: DeepSeek enables it with effort=high
  // otherwise, which makes every engine decision slower and costlier.
  //
  // No `response_format: { type: 'json_object' }` here on purpose — DeepSeek's JSON mode can
  // occasionally return empty content, while the prompts already output JSON and
  // parseLLMResponse()/parseLLMConfirmation() extract it from the text.
  const response = await axios.post(
    url,
    {
      ...deepSeekModelParams(),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      stream: false,
    },
    {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      timeout: 120000,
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
  // NOTE: calculatedRiskPercentage is no longer returned by the LLM.
  // The backend now calculates all numeric values via calculateTradeLevels().
  return {
    analysis: parsed.analysis || 'Analysis complete.',
    setupValidity: parsed.setupValidity || null,
    calculatedRiskPercentage: null, // Backend handles this now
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

  // 3. Check if markets are open or closed using market-hours service
  // Pass the pair name so crypto pairs are correctly identified as 24/7 markets
  let marketStatus: { open: boolean; reason?: string; label: string; nextOpen?: string; lastClose?: string } = { open: true, label: 'open' };
  try {
    const { getMarketStatus } = await import('./market-hours.js');
    marketStatus = getMarketStatus(intent.pair || undefined);
  } catch {
    // market-hours module not available, assume open
  }

  // 4. Fetch market data if this is a market analysis or setup evaluation
  let marketContextStr: string | undefined;
  let marketContext: any = null;
  let isMarketClosedAnalysis = false;

  if (intent.type === 'market_analysis' || intent.type === 'setup_evaluation') {
    // Which instruments to feed the LLM?
    //   1. Everything explicitly named in the message (intent.pairs / intent.pair)
    //   2. If nothing specific was named, the user's MONITORED PAIRS — so a
    //      general "scan my markets / what's happening?" question still gets data.
    // Previously a null pair skipped the fetch ENTIRELY, which is why the mentor
    // replied "without live feed data in this request" even when asked directly.
    const namedPairs: string[] = [];
    if (Array.isArray(intent.pairs)) {
      for (const p of intent.pairs) {
        if (p && !namedPairs.includes(p)) namedPairs.push(p);
      }
    }
    if (intent.pair && !namedPairs.includes(intent.pair)) namedPairs.unshift(intent.pair);

    const monitoredPairs = Array.isArray(context.monitorPairs) ? context.monitorPairs : [];
    const targetPairs: string[] =
      namedPairs.length > 0 ? namedPairs : monitoredPairs;

    if (targetPairs.length > 0) {
      const timeframe = (intent.timeframe as '5m' | '15m' | '1H' | '4H' | '1D') || '4H';
      const styleLookback = intent.trading_style
        ? STYLE_ZONE_LOOKBACK[intent.trading_style.toLowerCase()] || 100
        : undefined;

      if (marketStatus.open) {
        // Market is open — fetch live data for every requested instrument.
        const blocks: string[] = [];
        for (const pair of targetPairs) {
          try {
            const ctx = await getMarketContext(
              strapi,
              userIdNum,
              pair,
              timeframe,
              context.traderEnvironment as 'demo' | 'real',
              undefined,
              styleLookback
            );
            if (!marketContext) marketContext = ctx; // primary pair for the setupData fallback
            blocks.push(formatMarketContext(ctx));
          } catch (err: any) {
            strapi.log.warn(`Market data fetch failed for ${pair}: ${err.message}`);
            blocks.push(`Instrument: ${pair}\nMarket data temporarily unavailable. Error: ${err.message}`);
          }
        }
        marketContextStr = blocks.join('\n\n==================================================\n\n');
      } else {
        // Market is CLOSED — fetch historical data for the last 7 trading days.
        // Named pairs are analysed in full; monitored pairs only when nothing was named.
        isMarketClosedAnalysis = true;
        strapi.log.info(`[Agent] Market closed. Fetching historical data for: ${targetPairs.join(', ')}`);

        const closedPairs = namedPairs.length > 0 ? namedPairs : targetPairs.slice(0, 5);
        const blocks: string[] = [];
        try {
          const { getMarketStatusMessage, getClosedMarketAnalysisPrompt, getHistoricalPeriod } = await import('./market-hours.js');
          const { getHistoricalCandlesForPeriod, formatHistoricalSummary } = await import('./market-data.js');
          const period = getHistoricalPeriod();

          for (const pair of closedPairs) {
            try {
              const { candles, price } = await getHistoricalCandlesForPeriod(
                strapi, userIdNum, pair, period.from, period.to
              );
              const statusMsg = getMarketStatusMessage(pair);
              const historicalSummary = formatHistoricalSummary(pair, candles, price);
              blocks.push(`${statusMsg}\n\n${getClosedMarketAnalysisPrompt(pair, historicalSummary)}`);

              // Minimal market context for the setupData fallback (first pair only).
              if (!marketContext && candles.length > 0) {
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
            } catch (pairErr: any) {
              blocks.push(`${pair}: historical data could not be retrieved (${pairErr.message}).`);
            }
          }
          marketContextStr = blocks.join('\n\n==================================================\n\n');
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
  const systemPrompt = buildSystemPrompt(tradingPlanText);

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

  // Add user's monitored pairs (from AI Monitor settings)
  const monitorPairs = context.monitorPairs;
  userPromptExtra += `\n## USER'S MONITORED PAIRS\n`;
  if (monitorPairs && monitorPairs.length > 0) {
    userPromptExtra += `Your configured pairs: ${monitorPairs.join(', ')}\n`;
    userPromptExtra += `When asked to scan markets, focus on these monitored pairs first, but you can also analyze any other instrument the user asks about.\n`;
  } else {
    userPromptExtra += `No specific pairs configured. The user can ask about any financial instrument.\n`;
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
    
    // Log the raw response for debugging (first 2000 chars to see full JSON)
    strapi.log.info(`[Agent] Raw LLM response from ${aiConfig.provider} (first 2000 chars): ${rawResponse.substring(0, 2000)}`);
    if (rawResponse.length > 2000) {
      strapi.log.info(`[Agent] Response total length: ${rawResponse.length} chars (truncated in log)`);
    }
  } catch (err: any) {
    strapi.log.error('LLM call failed:', err.message);
    return {
      analysis: `❌ AI analysis failed: ${err.message || 'LLM service unavailable'}. Please check your API key in Settings.`,
      actionItems: ['Check your AI API key in Settings', 'Ensure you have sufficient API credits'],
    };
  }

  // 8. Parse the response
  const response = parseLLMResponse(rawResponse);

  // 9. NOVA LOGIKA: Backend kalkulacija SL/TP/Size
  // LLM je samo kvalitativni filter (DA/NE). Backend računa sve brojeve.
  if (intent.type === 'market_analysis' || intent.type === 'setup_evaluation') {
    // Ako LLM nije vratio setupData, ali imamo market podatke, kreiramo ga
    if (!response.setupData && marketContext) {
      const trend = marketContext.trend || 'neutral';
      const currentPrice = marketContext.price?.mid || 0;
      const supportLevels = marketContext.supportLevels || [];
      const resistanceLevels = marketContext.resistanceLevels || [];
      const ema20 = marketContext.ema20;
      const ema50 = marketContext.ema50;
      const rsi14 = marketContext.rsi14;

      // Detektuj da li je cena blizu ključnog nivoa
      const nearSupport = supportLevels.length > 0 && supportLevels.some((s: number) => Math.abs(currentPrice - s) / currentPrice < 0.0015);
      const nearResistance = resistanceLevels.length > 0 && resistanceLevels.some((r: number) => Math.abs(currentPrice - r) / currentPrice < 0.0015);
      const nearEma20 = ema20 ? Math.abs(currentPrice - ema20) / currentPrice < 0.0015 : false;
      const nearEma50 = ema50 ? Math.abs(currentPrice - ema50) / currentPrice < 0.0015 : false;
      const hasKeyLevelTouch = nearSupport || nearResistance || nearEma20 || nearEma50;
      const rsiNeutral = rsi14 ? (rsi14 > 30 && rsi14 < 70) : true;

      let fallbackStatus: 'approved' | 'rejected' | 'pending';
      let fallbackDirection: 'BUY' | 'SELL' | 'NEUTRAL';

      if (response.setupValidity === 'Approved') {
        fallbackStatus = 'approved';
        fallbackDirection = trend === 'bullish' ? 'BUY' : trend === 'bearish' ? 'SELL' : 'NEUTRAL';
      } else if (response.setupValidity === 'Rejected') {
        fallbackStatus = 'rejected';
        fallbackDirection = 'NEUTRAL';
      } else if (hasKeyLevelTouch && rsiNeutral && trend !== 'neutral') {
        fallbackStatus = 'approved';
        fallbackDirection = trend === 'bullish' ? 'BUY' : 'SELL';
      } else if (hasKeyLevelTouch) {
        fallbackStatus = 'pending';
        fallbackDirection = trend === 'bullish' ? 'BUY' : trend === 'bearish' ? 'SELL' : 'NEUTRAL';
      } else {
        fallbackStatus = 'pending';
        fallbackDirection = 'NEUTRAL';
      }

      response.setupData = {
        type: hasKeyLevelTouch ? 'Key Level Touch' : 'Market Analysis',
        pair: intent.pair || 'EUR/USD',
        timeframe: intent.timeframe || '4H',
        direction: fallbackDirection,
        status: fallbackStatus,
        confidence: fallbackStatus === 'approved' ? 60 : (hasKeyLevelTouch ? 40 : 0),
        reasoning: response.technicalSummary || response.mentorFeedback || response.analysis?.substring(0, 200) || 'Analysis complete.',
      };
    }

    // AKO JE SETUP ODOBREN I POSTOJE MARKET PODACI — BACKEND RAČUNA SL/TP/SIZE
    if (response.setupData &&
        response.setupData.status === 'approved' &&
        response.setupData.direction !== 'NEUTRAL' &&
        response.setupData.direction &&
        marketContext) {

      strapi.log.info(`[Agent] Setup approved by LLM. Backend calculating SL/TP/Size for ${response.setupData.direction} ${response.setupData.pair}`);

      // Proveri da li korisnik ima definisan RR u strategiji (iz trading plana)
      // Ovo je prosleđeno kroz LLM response kontekst — agent nema direktan pristup zone.riskRewardRatio
      // Ali možemo proveriti da li je LLM vratio suggestedRR u setupData (ako ga je LLM predložio)
      let rrMultiplier: number | undefined;
      if (response.setupData.rMultiple && response.setupData.rMultiple > 0) {
        // Ako je LLM predložio RR (preko setupData), koristi ga
        rrMultiplier = response.setupData.rMultiple;
      }
      // Ako nema RR iz LLM-a, ostaje undefined → calculateTradeLevels koristi default 1:2

      // Backend izračunava SL, TP i veličinu pozicije (sa opcionim RR)
      const levels = calculateTradeLevels(
        response.setupData.direction,
        marketContext as MarketContext,
        context.accountBalance || 10000,
        context.riskPercent || 1.0,
        rrMultiplier  // NOVO: prosleđujemo opcioni RR
      );

      // Popuni setupData sa backend-izračunatim vrijednostima
      response.setupData.entryZone = levels.entryZone;
      response.setupData.stopLoss = String(levels.stopLoss);
      response.setupData.takeProfit = String(levels.takeProfit);
      response.setupData.rMultiple = levels.rMultiple;
      response.setupData.riskLevel = levels.riskLevel;

      strapi.log.info(`[Agent] Backend calculated levels: SL=${levels.stopLoss}, TP=${levels.takeProfit}, Size=${levels.suggestedSize}, RRR=1:${levels.rMultiple}`);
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
  optionalPairs?: string[],
  environment: 'demo' | 'real' = 'demo'
): Promise<any[]> {
  try {
    const snapshots = await getMarketSnapshots(strapi, userId, optionalPairs, environment);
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

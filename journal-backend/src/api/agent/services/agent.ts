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
  };
}

interface SetupEvaluation {
  type: string;
  pair: string;
  timeframe: string;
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

  // 3. Fetch market data if this is a market analysis or setup evaluation
  let marketContextStr: string | undefined;
  let marketContext: any = null;
  if (intent.type === 'market_analysis' || intent.type === 'setup_evaluation') {
    if (intent.pair) {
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
    }
  }

  // 4. Determine trading style from intent and build prompts
  const systemPrompt = buildSystemPrompt(tradingStyle);

  const userPrompt = buildUserPrompt({
    message,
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

  // 5. Call the LLM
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

  // 6. Parse the response
  const response = parseLLMResponse(rawResponse);

  // 7. If market analysis but no setupData returned, build one from available data
  if ((intent.type === 'market_analysis' || intent.type === 'setup_evaluation') && !response.setupData && marketContext) {
    const currentPrice = marketContext.price?.mid || 0;
    const currentBid = marketContext.price?.bid || 0;
    const currentAsk = marketContext.price?.ask || 0;

    response.setupData = {
      type: 'Market Analysis',
      pair: intent.pair || 'EUR/USD',
      timeframe: intent.timeframe || '4H',
      status: response.setupValidity === 'Approved' ? 'approved' :
              response.setupValidity === 'Rejected' ? 'rejected' : 'pending',
      confidence: marketContext?.rsi14 ? Math.round(Math.abs(marketContext.rsi14 - 50) * 2 + 30) : 50,
      reasoning: response.technicalSummary || response.mentorFeedback || response.analysis?.substring(0, 200) || 'Analysis complete.',
      riskLevel: response.calculatedRiskPercentage && response.calculatedRiskPercentage > 1 ? 'high' :
                 response.calculatedRiskPercentage && response.calculatedRiskPercentage > 0.5 ? 'medium' : 'low',
      entryZone: currentBid ? `${(currentBid - (currentPrice * 0.002)).toFixed(4)} – ${currentBid.toFixed(4)}` : undefined,
      stopLoss: currentBid ? `${(currentBid - (currentPrice * 0.005)).toFixed(4)}` : undefined,
      takeProfit: currentAsk ? `${(currentAsk + (currentPrice * 0.005)).toFixed(4)}` : undefined,
      rMultiple: 2.0,
    };
  }

  // 8. Log the interaction for debugging
  strapi.log.debug(`[Agent] ${intent.type} | ${intent.pair || 'N/A'} | Response length: ${response.analysis.length} chars`);

  return response;
}

/**
 * Refresh market overview data for the dashboard strip
 */
export async function refreshMarketOverview(
  strapi: any,
  userId: number
): Promise<any[]> {
  try {
    const snapshots = await getMarketSnapshots(strapi, userId);
    return snapshots.map((s: any) => ({
      pair: s.instrumentName,
      price: s.price.mid,
      change: s.price.change,
      changePercent: s.price.changePercent,
      trend: s.price.change >= 0 ? 'bullish' : 'bearish',
      // Pass the trend + change magnitude for a more meaningful signal
      signal: determineSignal(s.price.change, s.price.changePercent, s.price.change >= 0 ? 'bullish' : 'bearish'),
    }));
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

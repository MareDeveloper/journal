/**
 * AI Trade Review Service
 * 
 * When a trade is closed (via sync from Capital.com), this service:
 * 1. Gathers the trade details (entry, exit, P&L, close reason, strategy)
 * 2. Fetches the candles/history for that pair from Capital.com
 * 3. Fetches the user's trading plan (strategy rules & checklist)
 * 4. Sends everything to the LLM for post-trade analysis
 * 5. Writes the analysis into `lessons_learned`, `mistakes`, and `ai_review`
 * 
 * The LLM is asked to evaluate:
 * - Was the strategy followed correctly from entry to exit?
 * - Was there premature exit?
 * - How did price behave after entry?
 * - What mistakes were made?
 * - What lessons can be learned?
 */

import axios from 'axios';
import 'dotenv/config';
import { decrypt } from '../utils/encryption';

// Use the shared Capital.com auth module which has:
// - Concurrency lock to prevent hitting 1 req/sec rate limit
// - Auth cache with 8-hour TTL
// - Automatic 401 retry with session refresh
import { executeWithRetry, getBaseUrl } from '../api/agent/services/capital-auth';

const CAPITAL_API_BASE_URL = process.env.CAPITAL_API_BASE_URL + 'api/v1';
const CAPITAL_API_DEMO_URL = process.env.CAPITAL_DEMO_URL + 'api/v1';

/**
 * Fetch candles from Capital.com for a given epic and timeframe.
 * Uses the shared capital-auth module for rate-limited auth with 401 retry.
 * Returns the latest N candles (default 50) leading up to the given date.
 */
async function fetchCandles(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  epic: string,
  resolution: 'MINUTE_5' | 'MINUTE_15' | 'HOUR' | 'HOUR_4' | 'DAY' = 'HOUR_4',
  maxCount: number = 50
): Promise<any[]> {
  try {
    // Map epic from pair format (EUR/USD) to Capital format (EURUSD)
    const instrumentEpic = mapPairToEpic(epic);

    // Use executeWithRetry which:
    // 1. Gets a shared authenticated client (rate-limited via concurrency lock)
    // 2. Automatically retries on 401 (stale session refresh)
    const response = await executeWithRetry<any>(
      strapi,
      userId,
      environment,
      `candles/${instrumentEpic}`,
      (client) => client.get(`/prices/${instrumentEpic}`, {
        params: {
          resolution,
          max: maxCount,
        }
      })
    );

    const prices = response.data?.prices || [];
    strapi.log.info(`[AI Review] Fetched ${prices.length} candles for ${epic} (${resolution})`);

    return prices.map((p: any) => ({
      open: p.openPrice?.bid || 0,
      high: p.highPrice?.bid || 0,
      low: p.lowPrice?.bid || 0,
      close: p.closePrice?.bid || 0,
      volume: p.lastTradedVolume || 0,
      timestamp: p.snapshotTime || p.lastUpdated,
    }));
  } catch (err: any) {
    // Distinguish between rate limit (429) and other errors for better diagnostics
    if (err?.response?.status === 429) {
      strapi.log.warn(`[AI Review] Rate limited (429) fetching candles for ${epic} — will retry on next sync`);
    } else {
      strapi.log.warn(`[AI Review] Failed to fetch candles for ${epic}: ${err.message}`);
    }
    return [];
  }
}

/**
 * Map a pair string (e.g. "EUR/USD", "XAU/USD") to Capital.com epic (e.g. "EURUSD", "GOLD")
 */
function mapPairToEpic(pair: string): string {
  // Specijalni slucajevi: XAU/USD -> GOLD, XAG/USD -> SILVER
  const normalized = pair.trim().toUpperCase().replace(' ', '');
  if (normalized === 'XAU/USD' || normalized === 'XAUUSD' || normalized === 'GOLD') return 'GOLD';
  if (normalized === 'XAG/USD' || normalized === 'XAGUSD' || normalized === 'SILVER') return 'SILVER';
  // Za sve ostale: ukloni slash (npr. "EUR/USD" -> "EURUSD")
  return normalized.replace('/', '');
}

/**
 * Build a text summary of the trade for the LLM prompt.
 */
function buildTradeSummary(trade: any): string {
  const entryPrice = trade.entry_price || 'N/A';
  const exitPrice = trade.exit_price || 'N/A';
  const direction = trade.direction || 'N/A';
  const pair = trade.instrument_name || 'N/A';
  const lotSize = trade.lot_size || 'N/A';
  const profitLoss = trade.profit_loss || 0;
  const closeReason = trade.close_reason || 'N/A';
  const entryTime = trade.entry_time || 'N/A';
  const exitTime = trade.exit_time || 'N/A';
  const strategyName = trade.strategy_name || 'Not specified';
  const riskRR = trade.r_multiple ? `1:${trade.r_multiple}` : 'N/A';

  let summary = `
## TRADE DETAILS
- **Pair:** ${pair}
- **Direction:** ${direction}
- **Entry Price:** ${entryPrice}
- **Exit Price:** ${exitPrice}
- **Lot Size:** ${lotSize}
- **Entry Time:** ${entryTime}
- **Exit Time:** ${exitTime}
- **Close Reason:** ${closeReason}
- **P&L:** ${profitLoss >= 0 ? '+' : ''}${profitLoss.toFixed(2)} (${profitLoss >= 0 ? 'WINNER' : 'LOSER'})
- **R:R (planned):** ${riskRR}
- **Strategy Used:** ${strategyName}
`;

  return summary;
}

/**
 * Build the LLM prompt for post-trade review.
 */
function buildReviewPrompt(
  trade: any,
  tradeSummary: string,
  candlesText: string,
  tradingPlanText: string | null
): string {
  let prompt = `You are a professional trading mentor analyzing a completed trade for journaling purposes.

Your task is to review this trade and provide:

1. **Lessons Learned** — What can the trader learn from this trade? Was the strategy followed? What went well? What could be improved? (2-3 paragraphs of rich text with HTML formatting like <strong>, <ul>, <li>)

2. **Mistakes** — List specific mistakes that were made during this trade. If no mistakes were made (perfect trade), write "No significant mistakes. Strategy was followed correctly." Be specific. Use plain text, comma-separated.

3. **AI Review Summary** — A brief 1-2 sentence summary evaluating overall execution quality.

${tradeSummary}

## PRICE ACTION ANALYSIS
Below are the candlestick data for this pair around the time of the trade. Analyze:
- How did price behave after entry? Did it immediately go in our direction or against us?
- Was there a retracement that could have caused premature exit?
- Did price reach the target (TP) or stop loss (SL)?
- Was the entry timing good?

${candlesText}
`;

  if (tradingPlanText) {
    prompt += `
## TRADING PLAN
The trader has defined their own trading plan. Use this to evaluate whether the trade followed their own rules:

${tradingPlanText}

Specifically check:
- Did the entry follow the trader's strategy criteria?
- Was the pre-trade checklist followed?
- Were there any rules violated?
`;
  }

  prompt += `
## OUTPUT FORMAT
Respond with ONLY valid JSON. No markdown blocks. Start with the brace.

The JSON must contain ONLY these fields:

{
  "lessonsLearned": "HTML-formatted lessons learned text with <strong>, <ul>, <li> tags...",
  "mistakes": "Comma-separated list of specific mistakes. 'No significant mistakes.' if none.",
  "aiReviewSummary": "Brief 1-2 sentence summary."
}

IMPORTANT:
- lessonsLearned must use HTML formatting: <strong>bold</strong>, <ul><li>items</li></ul>
- mistakes must be plain text, comma-separated
- aiReviewSummary is plain text, 1-2 sentences
- Be honest and constructive. This is for learning, not judgment.
`;

  return prompt;
}

/**
 * Get user's AI config and call the LLM.
 */
async function callLLMForReview(
  strapi: any,
  userConfig: { provider: string; apiKey: string; model: string },
  prompt: string
): Promise<any> {
  const { provider, apiKey, model } = userConfig;

  if (!apiKey) {
    strapi.log.warn('[AI Review] No API key configured for user. Skipping AI review.');
    return null;
  }

  let responseText: string = '';

  if (provider === 'gemini') {
    const geminiModel = model || 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${apiKey}`;

    try {
      const response = await axios.post(url, {
        contents: [{
          parts: [{ text: prompt }]
        }],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 2000,
        }
      });

    responseText = response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    } catch (llmErr: any) {
      if (llmErr?.response?.status === 401) {
        strapi.log.error(`[AI Review] Gemini API returned 401 Unauthorized. The API key stored for this user is invalid or expired. Please update the AI API key in Settings.`);
      } else if (llmErr?.response?.status === 429) {
        strapi.log.warn(`[AI Review] Gemini API rate limited (429). Will retry on next sync.`);
      } else {
        strapi.log.warn(`[AI Review] Gemini API error: ${llmErr.message}`);
      }
      return null;
    }
  } else if (provider === 'deepseek') {
    const deepseekModel = model || 'deepseek-chat';
    const url = 'https://api.deepseek.com/chat/completions';

    try {
      const response = await axios.post(url, {
        model: deepseekModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        max_tokens: 2000,
      }, {
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        }
      });

    responseText = response.data?.choices?.[0]?.message?.content || '';
    } catch (llmErr: any) {
      if (llmErr?.response?.status === 401) {
        strapi.log.error(`[AI Review] DeepSeek API returned 401 Unauthorized. The API key stored for this user is invalid or expired. Please update the AI API key in Settings.`);
      } else if (llmErr?.response?.status === 429) {
        strapi.log.warn(`[AI Review] DeepSeek API rate limited (429). Will retry on next sync.`);
      } else {
        strapi.log.warn(`[AI Review] DeepSeek API error: ${llmErr.message}`);
      }
      return null;
    }
  } else {
    strapi.log.warn(`[AI Review] Unknown provider: ${provider}`);
    return null;
  }

  if (!responseText) {
    strapi.log.warn('[AI Review] Empty response from LLM');
    return null;
  }

  // Parse JSON from response
  try {
    // Clean the response - remove markdown code blocks if present
    let cleanText = responseText.trim();
    if (cleanText.startsWith('```json')) {
      cleanText = cleanText.substring(7);
    } else if (cleanText.startsWith('```')) {
      cleanText = cleanText.substring(3);
    }
    if (cleanText.endsWith('```')) {
      cleanText = cleanText.substring(0, cleanText.length - 3);
    }
    cleanText = cleanText.trim();

    const parsed = JSON.parse(cleanText);
    return {
      lessonsLearned: parsed.lessonsLearned || '',
      mistakes: parsed.mistakes || '',
      aiReviewSummary: parsed.aiReviewSummary || '',
    };
  } catch (err) {
    strapi.log.warn(`[AI Review] Failed to parse LLM response as JSON. Raw response: ${responseText.substring(0, 200)}`);
    return null;
  }
}

/**
 * Get the user's trading plan text (strategy + checklist) for the LLM prompt.
 */
async function getTradingPlanText(strapi: any, userId: number): Promise<string | null> {
  try {
    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    if (!dbUser?.trading_plan) return null;

    const plan = dbUser.trading_plan;
    const checklistItems = plan.checklistItems || [];
    const strategies = plan.strategies || [];
    const tags = plan.tags || [];

    if (checklistItems.length === 0 && strategies.length === 0) return null;

    let output = '';

    // Active strategies
    const activeStrategies = strategies.filter((s: any) => s.active !== false);
    if (activeStrategies.length > 0) {
      output += `### Active Strategies\n`;
      activeStrategies.forEach((s: any, i: number) => {
        output += `${i + 1}. **"${s.title}"**\n`;
        if (s.description) {
          output += `   Description: ${s.description}\n`;
        }
        if (s.tagIds && s.tagIds.length > 0) {
          const tagNames = s.tagIds
            .map((id: string) => tags.find((t: any) => t.id === id))
            .filter(Boolean)
            .map((t: any) => t.name);
          if (tagNames.length > 0) {
            output += `   Tags: ${tagNames.join(', ')}\n`;
          }
        }
      });
      output += '\n';
    }

    // Pre-trade checklist
    if (checklistItems.length > 0) {
      output += `### Pre-trade Checklist\n`;
      checklistItems.forEach((item: any, i: number) => {
        const status = item.checked ? '[✓]' : '[ ]';
        output += `${i + 1}. ${status} "${item.text}"\n`;
      });
    }

    return output.trim() || null;
  } catch (err) {
    strapi.log.warn(`[AI Review] Failed to get trading plan for user ${userId}: ${err.message}`);
    return null;
  }
}

/**
 * MAIN ENTRY POINT
 * 
 * Called after a trade is closed during sync.
 * Fetches market data, analyzes with LLM, and saves to trade.
 */
export async function reviewClosedTrade(
  strapi: any,
  trade: any,
  credentials: { apiKey: string; identifier: string; password: string },
  baseUrl: string,
  userId: number
): Promise<void> {
  try {
    const pair = trade.instrument_name;
    const direction = trade.direction;

    if (!pair) {
      strapi.log.warn(`[AI Review] Skipping trade #${trade.id}: no pair name`);
      return;
    }

    strapi.log.info(`[AI Review] Starting review for trade #${trade.id} (${pair} ${direction})`);

    // 1. Determine environment from the baseUrl
    // The sync service passes CAPITAL_API_DEMO_URL for demo, CAPITAL_API_BASE_URL for real
    const environment: 'demo' | 'real' = baseUrl.includes('demo') ? 'demo' : 'real';

    // 2. Fetch candles from Capital.com using the shared auth module
    // This uses executeWithRetry() which has:
    //   - Concurrency lock (prevents 1 req/sec rate limit violation)
    //   - Auth caching (8-hour TTL)
    //   - 401 auto-retry (stale session refresh)
    const resolution = 'HOUR_4'; // Default to 4H for swing
    const candles = await fetchCandles(strapi, userId, environment, pair, resolution, 50);

    if (candles.length === 0) {
      strapi.log.warn(`[AI Review] No candle data for ${pair}, skipping review`);
      return;
    }

    // Format candles for LLM
    const candlesText = candles.map((c: any, i: number) => {
      return `[${i + 1}] O: ${c.open} H: ${c.high} L: ${c.low} C: ${c.close} V: ${c.volume}`;
    }).join('\n');

    const formattedCandles = `Last ${candles.length} candles (${resolution}):\n${candlesText}`;

    // 2. Get trading plan
    const tradingPlanText = await getTradingPlanText(strapi, userId);

    // 3. Build the trade summary
    const tradeSummary = buildTradeSummary(trade);

    // 4. Build the prompt
    const reviewPrompt = buildReviewPrompt(trade, tradeSummary, formattedCandles, tradingPlanText);

    // 5. Get user's AI config
    const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    const aiConfig = {
      provider: dbUser?.ai_provider || 'gemini',
      apiKey: dbUser?.ai_api_key || process.env.AI_API_KEY || '',
      model: dbUser?.ai_model || (dbUser?.ai_provider === 'deepseek' ? 'deepseek-chat' : 'gemini-2.0-flash'),
    };

    if (!aiConfig.apiKey) {
      strapi.log.warn(`[AI Review] No AI API key for user ${userId}, skipping review`);
      return;
    }

    // 6. Call LLM
    strapi.log.info(`[AI Review] Calling ${aiConfig.provider} for trade #${trade.id}...`);
    const review = await callLLMForReview(strapi, aiConfig, reviewPrompt);

    if (!review) {
      strapi.log.warn(`[AI Review] LLM returned no valid review for trade #${trade.id}`);
      return;
    }

    // 7. Save to trade record
    const updateData: any = {};

    if (review.lessonsLearned) {
      updateData.lessons_learned = review.lessonsLearned;
    }
    if (review.mistakes) {
      updateData.mistakes = review.mistakes;
    }
    if (review.aiReviewSummary) {
      updateData.ai_review = review.aiReviewSummary;
    }

    if (Object.keys(updateData).length > 0) {
      await strapi.db.query('api::trade.trade').update({
        where: { id: trade.id },
        data: updateData,
      });
      strapi.log.info(`[AI Review] ✅ Updated trade #${trade.id} with AI review`);
      strapi.log.info(`[AI Review] Lessons: ${review.lessonsLearned?.substring(0, 100)}...`);
      strapi.log.info(`[AI Review] Mistakes: ${review.mistakes?.substring(0, 100)}...`);
    }
  } catch (err: any) {
    strapi.log.error(`[AI Review] Error reviewing trade #${trade.id}: ${err.message}`);
  }
}

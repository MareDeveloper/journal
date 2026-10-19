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

import 'dotenv/config';

// Use the shared Capital.com auth module which has:
// - Concurrency lock to prevent hitting 1 req/sec rate limit
// - Auth cache with 8-hour TTL
// - Automatic 401 retry with session refresh
import { executeWithRetry, getBaseUrl } from '../api/agent/services/capital-auth';
import { describeSetupSource } from './setup-snapshot';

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
 * Convert a (possibly) HTML-formatted string coming back from the LLM into clean
 * PLAIN TEXT.
 *
 * The journal renders these fields as plain text (a <textarea> for
 * lessons_learned / mistakes, and interpolation for ai_review), NOT as HTML — so
 * any tags the model emits would otherwise be shown literally to the user
 * (e.g. "<p>...</p><ul><li>...</li></ul>"). This both normalises new data and
 * keeps the stored values clean.
 */
export function stripHtmlToText(input: string | null | undefined): string {
  if (!input) return '';
  let text = String(input);

  // Preserve block/list structure as newlines / bullets BEFORE stripping tags.
  text = text.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  text = text.replace(/<\s*(p|div|ul|ol|h[1-6])\b[^>]*>/gi, '\n');
  text = text.replace(/<\s*\/\s*(p|div|ul|ol|h[1-6])\s*>/gi, '\n');
  text = text.replace(/<\s*li[^>]*>/gi, '- ');
  text = text.replace(/<\s*\/\s*li\s*>/gi, '\n');

  // Drop every remaining tag.
  text = text.replace(/<\/?[^>]+>/g, '');

  // Decode the few entities the model commonly emits.
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  // Tidy whitespace: no trailing spaces, collapse 3+ blank lines to 2.
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return text.trim();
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

  // Strategy / planned R:R / SL / TP — prefer the dedicated trade fields, then the
  // setup snapshot captured at entry. "Not recorded" = the value wasn't captured.
  const snapshot = trade.setup_snapshot || {};
  const strategyName = trade.strategy_name || snapshot.strategy || 'Not recorded';
  const plannedRR = trade.r_multiple ?? snapshot.riskReward ?? null;
  const riskRR = plannedRR ? `1:${plannedRR}` : 'Not recorded';

  // SL/TP — prefer the dedicated columns, then fall back to the setup snapshot
  // captured when the position was opened. "Not provided" means the level is
  // simply unknown to us (Capital.com does not expose SL/TP after a trade
  // closes), NOT that the trade had no SL/TP.
  const stopLoss = trade.stop_loss ?? snapshot.stopLoss ?? snapshot.stop_loss ?? null;
  const takeProfit = trade.take_profit ?? snapshot.takeProfit ?? snapshot.take_profit ?? null;
  const slText = stopLoss !== null && stopLoss !== undefined && stopLoss !== ''
    ? String(stopLoss)
    : 'Not provided';
  const tpText = takeProfit !== null && takeProfit !== undefined && takeProfit !== ''
    ? String(takeProfit)
    : 'Not provided';

  let summary = `
## TRADE DETAILS
- **Pair:** ${pair}
- **Direction:** ${direction}
- **Entry Price:** ${entryPrice}
- **Exit Price:** ${exitPrice}
- **Stop Loss (SL):** ${slText}
- **Take Profit (TP):** ${tpText}
- **Stop Loss (SL):** ${stopLoss ?? 'Not recorded'}
- **Take Profit (TP):** ${takeProfit ?? 'Not recorded'}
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
 * Render the approving AI's decision (from `setup_snapshot`) as a prompt section.
 *
 * Returns '' when there is no snapshot — legacy trades have `setup_snapshot: null`,
 * and inventing a thesis would be worse than omitting the section.
 */
function buildApprovingThesisSection(trade: any): string {
  const snapshot = trade?.setup_snapshot;
  if (!snapshot || typeof snapshot !== 'object') return '';

  const lines: string[] = [];
  const add = (label: string, value: unknown, suffix = '') => {
    if (value === null || value === undefined || value === '') return;
    lines.push(`- **${label}:** ${value}${suffix}`);
  };

  const sourceLabel =
    snapshot.source === 'ai-monitor'
      ? 'AI Monitor'
      : snapshot.source === 'auto-trader'
        ? 'Auto-Trader'
        : snapshot.source === 'price-engine'
          ? 'Price Engine'
          : snapshot.source === 'manual'
            ? 'Manual (the trader opened this by hand)'
            : 'an automated engine';

  lines.push(`- **Approved by:** ${sourceLabel}`);
  add('Confidence at approval', snapshot.confidence, '%');
  add('Decision trigger', snapshot.decisionTrigger);
  add('Strategy', snapshot.strategy);
  if (snapshot.strategyDescription) {
    lines.push(`- **Strategy description:** ${snapshot.strategyDescription}`);
  }
  add('Entry zone', snapshot.entryZone);
  add('Planned Risk:Reward', snapshot.riskReward, snapshot.riskReward ? ' (1:N)' : '');
  add('Risk at approval', snapshot.riskPercent, snapshot.riskPercent ? '% of balance' : '');
  add('Account balance at entry', snapshot.accountBalance, snapshot.accountBalance != null ? ' (USD)' : '');
  add('Risk amount at entry', snapshot.riskAmount, snapshot.riskAmount != null ? ' (USD)' : '');
  add('Position size at entry', snapshot.size);
  if (snapshot.spreadAtEntry != null) add('Spread at entry', snapshot.spreadAtEntry);
  add('Timeframe', snapshot.timeframe);
  add('Model', snapshot.model);

  // Contract specification — lets the AI verify the sizing math (point/pip value,
  // min deal size, increment) instead of guessing.
  if (snapshot.contractSpec && typeof snapshot.contractSpec === 'object') {
    const cs = snapshot.contractSpec;
    const parts = Object.entries(cs)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${v}`);
    if (parts.length) lines.push(`- **Contract spec:** ${parts.join(', ')}`);
  }

  // Calculated vs submitted size — surfaces rounding / point-value mismatches.
  if (snapshot.sizeMath && typeof snapshot.sizeMath === 'object') {
    const sm = snapshot.sizeMath;
    const parts = Object.entries(sm)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${v}`);
    if (parts.length) lines.push(`- **Size math:** ${parts.join(', ')}`);
  }

  // Market context (ATR / trend / regime ...) — printed compactly when present.
  if (snapshot.marketContext && typeof snapshot.marketContext === 'object') {
    for (const [k, v] of Object.entries(snapshot.marketContext)) {
      if (v === null || v === undefined || v === '') continue;
      lines.push(`- **Context — ${k}:** ${typeof v === 'object' ? JSON.stringify(v) : v}`);
    }
  }

  // The entry candle window AT THE TRADE'S OWN TIMEFRAME — lets the AI verify the
  // entry rule (rejection/confirmation candle in zone) and whether the stop was
  // structurally placed. Rendered as a compact OHLC table.
  const ec = snapshot.entryCandles;
  if (ec && Array.isArray(ec.bars) && ec.bars.length > 0) {
    lines.push(`- **Entry candles (${ec.timeframe || 'n/a'}${ec.resolution ? `, ${ec.resolution}` : ''}, last ${ec.bars.length}, oldest→newest):**`);
    for (const b of ec.bars) {
      lines.push(`    O=${b.o} H=${b.h} L=${b.l} C=${b.c}${b.v != null ? ` V=${b.v}` : ''}`);
    }
  }

  const reasoning =
    typeof snapshot.reasoning === 'string' && snapshot.reasoning.trim()
      ? snapshot.reasoning.trim()
      : '';

  // Nothing beyond the source label means there is no real thesis to share.
  if (lines.length <= 1 && !reasoning) return '';

  let section = `
## THE APPROVING AI'S ORIGINAL THESIS
This trade was opened by an ENTRY ENGINE (automation), not by the trader by hand — the
snapshot below was recorded for it. Below is the reasoning it recorded at
entry. Judge THIS DECISION — not just the outcome — and say explicitly whether the
original thesis was sound and whether the market behaviour validated or invalidated it.

${lines.join('\n')}
`;

  if (reasoning) {
    section += `
**Reasoning recorded at approval:**
${reasoning}
`;
  }

  return section;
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

1. **Lessons Learned** — What can the trader learn from this trade? Was the strategy followed? What went well? What could be improved? (2-3 short paragraphs of PLAIN TEXT — no HTML)

2. **Mistakes** — List specific mistakes that were made during this trade. If no mistakes were made (perfect trade), write "No significant mistakes. Strategy was followed correctly." Be specific. Use plain text, comma-separated.

3. **AI Review Summary** — A brief 1-2 sentence summary evaluating overall execution quality.

${tradeSummary}
`;

  // The thesis of the AI that APPROVED this trade (captured in setup_snapshot at
  // entry). Without it the review can only guess why the trade was taken — it saw
  // the outcome, never the reasoning. This is what makes the review an assessment
  // of that decision rather than a fresh, uninformed opinion.
  const approvingThesis = buildApprovingThesisSection(trade);
  if (approvingThesis) {
    prompt += approvingThesis;
  }

  prompt += `
## TRADE LEVELS (SL/TP) — IMPORTANT
The Stop Loss (SL) and Take Profit (TP) fields above may read "Not provided". That
means the level is simply UNKNOWN to you — it does NOT mean the trade had no stop
loss or take profit.
- If SL and/or TP are "Not provided", DO NOT state or imply that the trade had no
  stop loss or take profit, and do not speculate about whether they were set.
- You MAY still describe how price behaved (e.g. "price moved against the position"),
  but do not make claims about SL/TP placement you were not given.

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
  "lessonsLearned": "Plain-text lessons learned (2-3 short paragraphs). Use line breaks between paragraphs and '- ' to start list items. NO HTML tags.",
  "mistakes": "Comma-separated list of specific mistakes. 'No significant mistakes.' if none.",
  "aiReviewSummary": "Brief 1-2 sentence summary."
}

IMPORTANT:
- Output PLAIN TEXT only. Do NOT use any HTML tags (no <p>, <strong>, <ul>, <li>, <br>, <em>, etc.).
- Use a blank line between paragraphs and "- " (dash + space) for bullet lists.
- mistakes must be plain text, comma-separated
- aiReviewSummary is plain text, 1-2 sentences
- Be honest and constructive. This is for learning, not judgment.
`;

  return prompt;
}

/**
 * Call the LLM using the shared agent.ts callLLM function,
 * which supports both DeepSeek and Gemini through a single interface.
 * Sends the prompt as the user prompt with a system instruction for JSON output.
 */
async function callLLMForReview(
  strapi: any,
  userConfig: { provider: string; apiKey: string },
  prompt: string
): Promise<any> {
  const { callLLM } = await import('../api/agent/services/agent.js');

  if (!userConfig.apiKey) {
    strapi.log.warn('[AI Review] No API key configured for user. Skipping AI review.');
    return null;
  }

  // System prompt — instrukcija da odgovori samo JSON-om
  const systemPrompt = `You are a professional trading mentor analyzing a completed trade for journaling purposes.
You ALWAYS respond with valid JSON only. No markdown, no explanation outside the JSON.`;

  let responseText: string;
  try {
    responseText = await callLLM(userConfig, systemPrompt, prompt);
  } catch (llmErr: any) {
    if (llmErr?.response?.status === 401 || llmErr?.message?.includes('401') || llmErr?.message?.includes('Unauthorized')) {
      strapi.log.error(`[AI Review] LLM API returned 401 Unauthorized. The API key stored for this user is invalid or expired.`);
    } else if (llmErr?.response?.status === 429 || llmErr?.message?.includes('429') || llmErr?.message?.includes('rate limit')) {
      strapi.log.warn(`[AI Review] LLM API rate limited (429). Will retry on next sync.`);
    } else {
      strapi.log.warn(`[AI Review] LLM API error: ${llmErr.message}`);
    }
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
    // Defensive: strip any HTML the model may still emit despite instructions,
    // so the plain-text fields never contain raw tags.
    return {
      lessonsLearned: stripHtmlToText(parsed.lessonsLearned || ''),
      mistakes: stripHtmlToText(parsed.mistakes || ''),
      aiReviewSummary: stripHtmlToText(parsed.aiReviewSummary || ''),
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
): Promise<{ lessonsLearned: string; mistakes: string; aiReviewSummary: string } | null> {
  try {
    const pair = trade.instrument_name;
    const direction = trade.direction;

    if (!pair) {
      strapi.log.warn(`[AI Review] Skipping trade #${trade.id}: no pair name`);
      return null;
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
      return null;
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

    // 5. Get user's AI config — koristi getUserAiConfig() koji:
    //    - Dekriptuje enkriptovani API key iz baze
    //    - Ima fallback na owner-ov API key ako korisnik nema svoj
    const { getUserAiConfig } = await import('../api/agent/services/agent.js');
    let aiConfig: { provider: string; apiKey: string };
    try {
      aiConfig = await getUserAiConfig(strapi, userId);
    } catch (configErr: any) {
      strapi.log.warn(`[AI Review] Failed to get AI config for user ${userId}: ${configErr.message}`);
      return null;
    }

    if (!aiConfig.apiKey) {
      strapi.log.warn(`[AI Review] No AI API key for user ${userId}, skipping review`);
      return null;
    }

    // 6. Call LLM
    strapi.log.info(`[AI Review] Calling ${aiConfig.provider} for trade #${trade.id}...`);
    const review = await callLLMForReview(strapi, aiConfig, reviewPrompt);

    if (!review) {
      strapi.log.warn(`[AI Review] LLM returned no valid review for trade #${trade.id}`);
      return null;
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

    // Record provenance: WHICH AI produced this review, and what approved the trade.
    // The UI shows it next to the review so "reviewed by a different AI than the one
    // that approved" is visible rather than implied.
    const { describeReviewModel } = await import('./llm-model.js');
    updateData.review_context = {
      approvedBy: describeSetupSource(trade.setup_snapshot),
      reviewedBy: aiConfig.provider || 'AI',
      model: describeReviewModel(aiConfig.provider),
      reviewedAt: new Date().toISOString(),
      hasApprovingThesis: !!(trade.setup_snapshot && typeof trade.setup_snapshot === 'object'),
    };

    if (Object.keys(updateData).length > 0) {
      await strapi.db.query('api::trade.trade').update({
        where: { id: trade.id },
        data: updateData,
      });
      strapi.log.info(`[AI Review] ✅ Updated trade #${trade.id} with AI review`);
      strapi.log.info(`[AI Review] Lessons: ${review.lessonsLearned?.substring(0, 100)}...`);
      strapi.log.info(`[AI Review] Mistakes: ${review.mistakes?.substring(0, 100)}...`);
    }

    // Return the review so trade-sync can feed the losses-only learning memory
    // (the `mistakes` text) without a second DB read.
    return review;
  } catch (err: any) {
    strapi.log.error(`[AI Review] Error reviewing trade #${trade.id}: ${err.message}`);
    return null;
  }
}

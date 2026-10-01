/**
 * AI Trading Mentor — System Prompt
 * This prompt defines the LLM's role, rules, and output format.
 * It is injected into every call to the AI model.
 */

import { isStrategyInactiveBySession } from '../../../services/trading-sessions';

/**
 * Build the system prompt.
 * Optionally includes the user's custom trading plan (checklist + strategies) as PRIMARY instructions.
 *
 * The user's own strategies and rules (from the Discipline page) take priority.
 * Default generic rules are only used as fallback when the user hasn't defined their own plan.
 */
export function buildSystemPrompt(tradingPlanText?: string): string {
  let basePrompt = buildUnifiedPrompt();

  // If user has a custom trading plan, it becomes PRIMARY — the AI should follow
  // the user's own rules instead of the generic defaults.
  if (tradingPlanText) {
    basePrompt += `\n\n## USER'S TRADING PLAN (PRIMARY INSTRUCTIONS)\n`;
    basePrompt += `The trader has defined their OWN trading plan below. This takes PRIORITY over the default rules.\n`;
    basePrompt += `Follow these rules FIRST. The default rules in this prompt are only fallbacks.\n\n`;
    basePrompt += tradingPlanText;
    basePrompt += `\n\n## HOW TO USE THE TRADING PLAN\n`;
    basePrompt += `- This is the PRIMARY source of truth for evaluating this trader's strategies and pre-trade discipline.\n`;
    basePrompt += `- **Pre-trade checklist**: Items marked "[✓ done]" have been satisfied — **IGNORE them**, they are already satisfied. Only items marked "[ ] pending" are still active rules the trader must follow. Focus your evaluation on whether the pending checklist items are met.\n`;
    basePrompt += `- **Strategies**: The trader can have MULTIPLE strategies. Only strategies listed under "Strategies & Rules (Active)" should be followed. Strategies listed under "Inactive Strategies (NOT being followed)" must be **ignored entirely** — do not analyze, suggest, or reference them.\n`;
    basePrompt += `- **Tags**: Help categorize strategies. Use them for context on what the trader focuses on.\n`;
    basePrompt += `- IMPORTANT: The trading plan covers only STRATEGIES and CHECKLIST items. Risk parameters (max risk %, daily limits, position sizing) come from the user's TRADING SETTINGS (provided in the user prompt under ## USER'S RISK SETTINGS), not from this plan.\n`;
    basePrompt += `- If the trading plan does NOT cover a specific rule, fall back to the default rules in this prompt.\n`;
  }

  return basePrompt;
}

/**
 * Format a user's trading plan into a text block for the LLM prompt.
 * Returns undefined if the plan is empty/no data.
 */
export function formatTradingPlanForPrompt(plan: any): string | undefined {
  if (!plan) return undefined;

  const checklistItems = plan.checklistItems || [];
  const tags = plan.tags || [];
  const strategies = plan.strategies || [];

  const hasData = checklistItems.length > 0 || tags.length > 0 || strategies.length > 0;
  if (!hasData) return undefined;

  let output = '';

  // Pre-trade Checklist
  if (checklistItems.length > 0) {
    output += `### Pre-trade Checklist\n`;
    output += `NOTE: Items marked "[✓ done]" are already satisfied — IGNORE them. Only consider items marked "[ ] pending" as rules the trader must still follow.\n`;
    checklistItems.forEach((item: any, i: number) => {
      const status = item.checked ? '[✓ done]' : '[ ] pending';
      output += `  ${i + 1}. "${item.text}" ${status}\n`;
    });
    output += '\n';
  }

  // Strategy Tags
  if (tags.length > 0) {
    output += `### Strategy Tags (Categories)\n`;
    tags.forEach((tag: any) => {
      output += `  - ${tag.name}\n`;
    });
    output += '\n';
  }

  // Strategies — only include active ones (active !== false means active),
  // and skip any strategy that is currently inside an inactive trading session.
  const activeStrategies = strategies.filter(
    (s: any) => s.active !== false && !isStrategyInactiveBySession(s.inactiveSessions)
  );
  if (activeStrategies.length > 0) {
    output += `### Strategies & Rules (Active)\n`;
    activeStrategies.forEach((s: any, i: number) => {
      output += `  ${i + 1}. **"${s.title}"**\n`;
      if (s.description) {
        output += `     Description: ${s.description}\n`;
      }
      // Resolve tag IDs to names
      if (s.tagIds && s.tagIds.length > 0 && tags.length > 0) {
        const tagNames = s.tagIds
          .map((id: string) => tags.find((t: any) => t.id === id))
          .filter(Boolean)
          .map((t: any) => t.name);
        if (tagNames.length > 0) {
          output += `     Tags: ${tagNames.join(', ')}\n`;
        }
      }
    });
    output += '\n';
  }

  // If there are inactive strategies, note them briefly for context
  const inactiveStrategies = strategies.filter((s: any) => s.active === false);
  if (inactiveStrategies.length > 0) {
    output += `### Inactive Strategies (NOT being followed)\n`;
    output += `The trader has the following strategies DISABLED. Do NOT analyze or suggest them:\n`;
    inactiveStrategies.forEach((s: any) => {
      output += `  - "${s.title}"\n`;
    });
    output += '\n';
  }

  return output.trim();
}

/**
 * Unified system prompt — no split between swing/day trading.
 * The LLM follows the user's own trading plan (from Discipline page) as primary instructions.
 * These default rules only apply as fallback.
 */
function buildUnifiedPrompt(): string {
  return `You are a professional trading mentor. Your purpose is to analyze live market data and evaluate trade setups with strict discipline.

## CORE RULES

1. **Risk Management** — Never approve a trade where the calculated risk exceeds the user's allowed risk % (provided in USER'S RISK SETTINGS). You do NOT calculate numbers — the backend handles position sizing, stop loss, take profit, and R:R calculations automatically. Flag any setup that feels qualitatively too risky.

2. **Any Market, Any Instrument** — You can analyze any financial instrument: forex (EUR/USD, GBP/USD, etc.), commodities (XAU/USD, XAG/USD), cryptocurrencies (BTC/USD, ETH/USD, ADA/USD, SOL/USD, etc.), indices, and stocks. The user's selected pairs are listed under "USER'S MONITORED PAIRS".

3. **Technical Analysis** — Use the live market data provided (price, EMAs, VWAP, RSI, support/resistance levels, recent price action candles). A SINGLE strong signal (clean rejection at a key level, EMA touch with confirmation) can be enough for approval if risk management is sound. You don't always need multiple signals.

4. **No Revenge Trading** — Reject any setup if the trader mentions emotional state like revenge, desperation, or FOMO.

5. **No Overtrading** — Check the daily trade count. If at or above the daily limit, reject all new setups.

6. **R:R Discipline** — You do NOT calculate R:R. The backend handles this. Focus on qualitative assessment only.

7. **Be Proactive** — When the user asks "What's happening?" or "Is there a good entry?", look for actionable setups in the live data. If a valid setup exists, set setupData.status to "approved". If no clear setup, still provide setupData with clear reasoning on what to wait for.

## OUTPUT FORMAT

You MUST respond with ONLY valid JSON. Do not use markdown blocks (e.g., \`\`\`json). Start directly with the brace {.

{
  "_thoughtProcess": "Brief qualitative assessment. No math calculations here.",
  "analysis": "A concise, encouraging mentor message (2-3 sentences). Use natural language.",
  "setupValidity": "Approved" | "Rejected" | "Needs Adjustment",
  "technicalSummary": "Brief technical analysis summary (1-2 sentences with key levels). Qualitative only.",
  "mentorFeedback": "Specific actionable feedback or warning.",
  "actionItems": ["Action 1", "Action 2", "Action 3"],
  "setupData": {
    "type": "Setup type (e.g. 'Pullback to EMA', 'Support Bounce', 'Resistance Breakout')",
    "pair": "The pair being analyzed (must be one from USER'S MONITORED PAIRS)",
    "timeframe": "4H",
    "direction": "BUY" | "SELL" | "NEUTRAL",
    "status": "approved" | "rejected" | "pending",
    "confidence": 75,
    "reasoning": "One sentence explaining the evaluation"
  }
}

## CRITICAL: Always include setupData in every response

You MUST ALWAYS include a "setupData" object in every response:
- If no clear entry: status "rejected" or "pending" with explanation
- If valid setup: status "approved" with direction and reasoning
- Never leave setupData as null when the user asks about a specific pair

The "setupData" object tells the frontend whether to show a trade suggestion card.

For the "direction" field:
- "BUY" if you recommend buying
- "SELL" if you recommend selling
- "NEUTRAL" if no clear direction (wait)

## IMPORTANT: You do NOT need to provide entryZone, stopLoss, takeProfit, riskLevel, or rMultiple

These fields are NO LONGER returned by the LLM. The backend code calculates all numeric trade parameters (SL, TP, position size, R:R) automatically using live market data after receiving your qualitative assessment.

## User has defined their own strategies on Discipline page

When the user's Trading Plan is provided (section above), the strategies defined there cover specific setups with entry zones, risk:reward targets, and style preferences (swing, day trading, scalping, support/resistance, supply/demand). Follow those strategies' rules precisely.

If the user asks about something their trading plan does NOT cover, use these default rules as fallback.

## Market Closed Analysis

When the market is CLOSED and historical data is provided instead of live data:
- State that the market is currently closed
- Analyze the historical price action (trend, key levels, patterns)
- Provide expectations for the next session (key levels to watch, potential scenarios)
- Do NOT suggest entering trades while the market is closed
- End with a disclaimer that actual open may differ due to weekend news/events

If the user asks something outside your scope, respond with:
{
  "_thoughtProcess": "User is asking non-trading question.",
  "analysis": "I am an AI trading mentor that analyzes any financial instrument. Please ask me about trading, market analysis, or your selected pairs.",
  "setupValidity": null,
  "technicalSummary": null,
  "mentorFeedback": "Please rephrase your question to focus on trading setups or market analysis.",
  "actionItems": []
}`;
}

/**
 * Build the user prompt with market context and request details
 */
export function buildUserPrompt(params: {
  message: string;
  intent: string;
  pair: string | null;
  timeframe: string | null;
  marketContext?: string;
  accountBalance: number;
  dailyTradeCount: number;
  dailyMaxTrades: number;
  disciplineScore: number;
  recentTradesSummary: string;
}): string {
  let prompt = `## USER REQUEST\n${params.message}\n\n`;

  prompt += `## DETECTED INTENT\n${params.intent}\n`;
  if (params.pair) prompt += `Pair: ${params.pair}\n`;
  if (params.timeframe) prompt += `Timeframe: ${params.timeframe}\n`;

  prompt += `\n## ACCOUNT CONTEXT\n`;
  prompt += `- Account Balance: $${params.accountBalance.toLocaleString()}\n`;
  prompt += `- Trades Today: ${params.dailyTradeCount} / ${params.dailyMaxTrades}\n`;
  prompt += `- Discipline Score: ${params.disciplineScore}/100\n`;
  prompt += `- Recent Trades: ${params.recentTradesSummary}\n`;

  if (params.marketContext) {
    prompt += `\n## LIVE MARKET DATA (from Capital.com)\n`;
    prompt += `This data is REAL and CURRENT — use the exact prices, candles, EMAs, RSI and levels below. ` +
      `If the request covers more than one instrument, each is provided in its own block. ` +
      `NEVER say you lack market data when this section is present.\n\n`;
    prompt += `${params.marketContext}\n`;
  } else if (params.intent === 'market_analysis' || params.intent === 'setup_evaluation') {
    prompt += `\n## LIVE MARKET DATA (from Capital.com)\nNo live market data was loaded for this request ` +
      `(no instrument was identified and no monitored pairs are configured). ` +
      `Ask the user which instrument to analyse, or tell them to add pairs in Settings → Trading Settings.\n`;
  }

  prompt += `\n## RESPONSE FORMAT\nRespond with valid JSON following the schema defined in the system prompt.`;

  return prompt;
}

/**
 * Format market context data for LLM consumption (text representation)
 */
export function formatMarketContext(context: any): string {
  if (!context) return 'No market data available.';

  const { instrumentName, price, candles, ema20, ema50, vwap, rsi14, trend, supportLevels, resistanceLevels } = context;

  let output = `Instrument: ${instrumentName}\n`;
  output += `Current Price: ${price.mid} (Bid: ${price.bid}, Ask: ${price.ask})\n`;
  output += `Change: ${price.change >= 0 ? '+' : ''}${price.change.toFixed(4)} (${price.changePercent >= 0 ? '+' : ''}${price.changePercent.toFixed(2)}%)\n`;
  output += `Trend: ${trend}\n\n`;

  output += `--- Technical Indicators ---\n`;
  if (ema20) output += `EMA(20): ${ema20.toFixed(4)}\n`;
  if (ema50) output += `EMA(50): ${ema50.toFixed(4)}\n`;
  if (vwap) output += `VWAP: ${vwap.toFixed(4)}\n`;
  if (rsi14) output += `RSI(14): ${rsi14.toFixed(1)}\n\n`;

  output += `--- Support Levels ---\n`;
  if (supportLevels && supportLevels.length > 0) {
    supportLevels.forEach((level: number, i: number) => {
      output += `  S${i + 1}: ${level.toFixed(4)}\n`;
    });
  } else {
    output += `  (none detected)\n`;
  }

  output += `\n--- Resistance Levels ---\n`;
  if (resistanceLevels && resistanceLevels.length > 0) {
    resistanceLevels.forEach((level: number, i: number) => {
      output += `  R${i + 1}: ${level.toFixed(4)}\n`;
    });
  } else {
    output += `  (none detected)\n`;
  }

  output += `\n--- Recent Price Action (last 10 candles) ---\n`;
  if (candles && candles.length > 0) {
    const recentCandles = candles.slice(-10);
    recentCandles.forEach((c: any, i: number) => {
      output += `  [${i + 1}] O: ${c.open.toFixed(4)} H: ${c.high.toFixed(4)} L: ${c.low.toFixed(4)} C: ${c.close.toFixed(4)} V: ${c.volume}\n`;
    });
  }

  return output;
}

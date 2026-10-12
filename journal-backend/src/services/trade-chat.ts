/**
 * Per-trade AI chat.
 *
 * Lets the user question the AI about ONE specific trade, in the AI Review field of
 * the trade detail page. The assistant is primed with everything known about the
 * trade: the numbers, the approving AI's original thesis (`setup_snapshot`), the
 * existing review text, and the user's strategy/checklist.
 *
 * Design notes
 * ------------
 * - The conversation lives in `trade.chat_messages` (JSON), kept SEPARATE from
 *   `ai_review`. The review is an immutable record of what the AI concluded; a chat
 *   must never be able to overwrite it.
 * - History is sent to the LLM each turn (the providers are stateless), trimmed to
 *   the most recent `MAX_HISTORY_TURNS` exchanges so token growth stays bounded.
 * - Replies are plain text (the field is rendered as text, not HTML).
 */

import 'dotenv/config';
import { describeSetupSource } from './setup-snapshot';

/** Maximum stored messages; older ones are dropped so the JSON column cannot grow unbounded. */
export const MAX_STORED_MESSAGES = 100;
/** How many recent messages are replayed to the LLM per request. */
export const MAX_HISTORY_TURNS = 20;

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  at: string;
}

/** Coerce the stored JSON into a clean, well-formed message list. */
export function normalizeChatMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return [];
  const out: ChatMessage[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const role = (raw as any).role;
    const content = (raw as any).content;
    if (role !== 'user' && role !== 'assistant') continue;
    if (typeof content !== 'string' || !content.trim()) continue;
    out.push({
      role,
      content: content.trim(),
      at: typeof (raw as any).at === 'string' ? (raw as any).at : new Date().toISOString(),
    });
  }
  return out;
}

/** Append a message and enforce the storage cap (oldest first to go). */
export function appendChatMessage(existing: unknown, message: ChatMessage): ChatMessage[] {
  const messages = normalizeChatMessages(existing);
  messages.push(message);
  if (messages.length > MAX_STORED_MESSAGES) {
    return messages.slice(messages.length - MAX_STORED_MESSAGES);
  }
  return messages;
}

/** Strip anything HTML-ish the model may emit; the field renders as plain text. */
export function stripHtml(text: string): string {
  return String(text || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<li>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Compact trade facts for the prompt. */
function buildTradeFacts(trade: any): string {
  const v = (x: unknown) => (x === null || x === undefined || x === '' ? 'Not recorded' : x);
  const pnl = Number(trade.profit_loss || 0);

  return [
    `- Pair: ${v(trade.instrument_name)}`,
    `- Direction: ${v(trade.direction)}`,
    `- Entry price: ${v(trade.entry_price)}`,
    `- Exit price: ${v(trade.exit_price)}`,
    `- Stop loss: ${v(trade.stop_loss)}`,
    `- Take profit: ${v(trade.take_profit)}`,
    `- Lot size: ${v(trade.lot_size)}`,
    `- Entry time: ${v(trade.entry_time)}`,
    `- Exit time: ${v(trade.exit_time)}`,
    `- Close reason: ${v(trade.close_reason)}`,
    `- P&L: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} (${pnl >= 0 ? 'win' : 'loss'})`,
    `- Status: ${v(trade.status_type)}`,
    `- Account: ${v(trade.account_type)}`,
  ].join('\n');
}

/** The approving AI's thesis, when it was captured. */
function buildApprovingThesis(trade: any): string {
  const s = trade?.setup_snapshot;
  if (!s || typeof s !== 'object') return '';

  const lines: string[] = [];
  const add = (label: string, value: unknown, suffix = '') => {
    if (value === null || value === undefined || value === '') return;
    lines.push(`- ${label}: ${value}${suffix}`);
  };

  lines.push(`- Approved by: ${describeSetupSource(s)}`);
  add('Confidence at approval', s.confidence, '%');
  add('Decision trigger', s.decisionTrigger);
  add('Strategy', s.strategy);
  add('Strategy description', s.strategyDescription);
  add('Entry zone', s.entryZone);
  add('Planned Risk:Reward', s.riskReward, s.riskReward ? ' (1:N)' : '');
  add('Risk at approval', s.riskPercent, s.riskPercent ? '% of balance' : '');
  add('Account balance at entry', s.accountBalance, s.accountBalance != null ? ' USD' : '');
  add('Risk amount at entry', s.riskAmount, s.riskAmount != null ? ' USD' : '');
  add('Position size at entry', s.size);
  add('Timeframe', s.timeframe);
  add('Model', s.model);
  add('Captured at', s.capturedAt);

  if (s.contractSpec && typeof s.contractSpec === 'object') {
    const parts = Object.entries(s.contractSpec)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${v}`);
    if (parts.length) lines.push(`- Contract spec: ${parts.join(', ')}`);
  }

  if (s.sizeMath && typeof s.sizeMath === 'object') {
    const parts = Object.entries(s.sizeMath)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${v}`);
    if (parts.length) lines.push(`- Size math: ${parts.join(', ')}`);
  }

  if (s.marketContext && typeof s.marketContext === 'object') {
    for (const [k, val] of Object.entries(s.marketContext)) {
      if (val === null || val === undefined || val === '') continue;
      lines.push(`- Context — ${k}: ${typeof val === 'object' ? JSON.stringify(val) : val}`);
    }
  }

  // Entry candles at the trade's own timeframe (verify the entry rule).
  const ec = s.entryCandles;
  if (ec && Array.isArray(ec.bars) && ec.bars.length > 0) {
    lines.push(`- Entry candles (${ec.timeframe || 'n/a'}, last ${ec.bars.length}, oldest→newest):`);
    for (const b of ec.bars) {
      lines.push(`    O=${b.o} H=${b.h} L=${b.l} C=${b.c}${b.v != null ? ` V=${b.v}` : ''}`);
    }
  }

  const reasoning = typeof s.reasoning === 'string' ? s.reasoning.trim() : '';
  let out = lines.length > 1 ? lines.join('\n') : '';
  if (reasoning) {
    out += `${out ? '\n\n' : ''}Reasoning recorded at approval:\n${reasoning}`;
  }
  return out;
}

/** The user's active strategies + checklist, for "did I follow my own rules?" questions. */
export async function buildTradingPlanText(strapi: any, userId: number): Promise<string> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const plan = user?.trading_plan;
    if (!plan) return '';

    const strategies = Array.isArray(plan.strategies) ? plan.strategies : [];
    const checklist = Array.isArray(plan.checklistItems) ? plan.checklistItems : [];

    let out = '';
    const active = strategies.filter((s: any) => s?.active !== false);
    if (active.length > 0) {
      out += active
        .map((s: any, i: number) => {
          let line = `${i + 1}. "${s.title}"`;
          if (s.description) line += ` — ${s.description}`;
          if (s.timeframe) line += ` (timeframe ${s.timeframe})`;
          return line;
        })
        .join('\n');
    }
    if (checklist.length > 0) {
      const list = checklist
        .map((c: any, i: number) => `${i + 1}. ${c.checked ? '[x]' : '[ ]'} ${c.text}`)
        .join('\n');
      out += `${out ? '\n\n' : ''}Checklist:\n${list}`;
    }
    return out;
  } catch (err: any) {
    strapi?.log?.warn(`[TradeChat] Could not read trading plan for user ${userId}: ${err.message}`);
    return '';
  }
}

/**
 * Build the system prompt. This is what makes the assistant "the AI that reviewed
 * this trade" rather than a generic chatbot: it is given the trade, the approving
 * AI's original thesis, and the review that was written.
 */
export function buildChatSystemPrompt(trade: any, tradingPlanText: string): string {
  const thesis = buildApprovingThesis(trade);
  const review = stripHtml(trade.ai_review || '');
  const lessons = stripHtml(trade.lessons_learned || '');
  const mistakes = stripHtml(trade.mistakes || '');

  let prompt = `You are the trading AI that reviewed this specific journal trade. You are now
answering the trader's follow-up questions about it.

Rules:
- Answer ONLY about this trade and what can be learned from it. If asked something
  unrelated, briefly say so and steer back to the trade.
- Be specific and reference the actual numbers, levels, timings and reasoning below.
- Be honest about uncertainty. If something is not recorded, say "not recorded" rather
  than inventing a level, a rule, or a reason.
- Never give financial advice or predict future prices. Explain and educate.
- Reply in plain text. No HTML, no markdown tables. Short paragraphs; use "- " for
  lists. Be concise unless asked for depth.

## THE TRADE
${buildTradeFacts(trade)}
`;

  if (thesis) {
    prompt += `
## THE APPROVING AI'S ORIGINAL THESIS
This is the reasoning recorded when the trade was opened. Refer back to it when the
trader asks why the trade was taken, and judge honestly whether it held up.
${thesis}
`;
  } else {
    prompt += `
## THE APPROVING AI'S ORIGINAL THESIS
Not recorded for this trade (it predates thesis capture). If the trader asks why it
was taken, say the original reasoning was not stored rather than inventing one.
`;
  }

  if (review || lessons || mistakes) {
    prompt += `\n## THE REVIEW YOU ALREADY WROTE\n`;
    if (review) prompt += `Summary: ${review}\n`;
    if (lessons) prompt += `\nLessons: ${lessons}\n`;
    if (mistakes) prompt += `\nMistakes: ${mistakes}\n`;
  }

  if (tradingPlanText) {
    prompt += `
## THE TRADER'S OWN PLAN
Use this to answer "did I follow my rules?" accurately.
${tradingPlanText}
`;
  }

  return prompt;
}

/**
 * Ask the LLM for the next reply.
 *
 * The providers are stateless, so the whole (trimmed) history is replayed each turn.
 */
export async function generateChatReply(
  userConfig: { provider: string; apiKey: string },
  systemPrompt: string,
  history: ChatMessage[],
  userMessage: string
): Promise<string> {
  const { callLLM } = await import('../api/agent/services/agent.js');

  // Replay only the tail of the conversation to bound tokens. The current message is
  // appended explicitly so it can never be the one trimmed away.
  const tail = history.slice(-MAX_HISTORY_TURNS);
  const transcript = tail
    .map((m) => `${m.role === 'user' ? 'Trader' : 'You'}: ${m.content}`)
    .join('\n\n');

  const userPrompt = transcript
    ? `Conversation so far:\n\n${transcript}\n\nTrader: ${userMessage}\n\nAnswer the trader's latest message.`
    : `Trader: ${userMessage}\n\nAnswer the trader's message.`;

  const reply = await callLLM(userConfig, systemPrompt, userPrompt);
  return stripHtml(reply || '');
}


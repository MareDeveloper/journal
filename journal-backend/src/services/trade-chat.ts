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
import { buildRuleFromTrade } from './trade-rules';

/** Maximum stored messages; older ones are dropped so the JSON column cannot grow unbounded. */
export const MAX_STORED_MESSAGES = 100;
/** How many recent messages are replayed to the LLM per request. */
export const MAX_HISTORY_TURNS = 20;

/** Which rule a chat message can turn into. */
export type ChatRuleScope = 'setup' | 'pair_direction' | 'pair';

/** A rule the chat surfaced and the UI can activate with one click. */
export interface ChatRuleSuggestion {
  scope: ChatRuleScope;
  severity: 'block' | 'warning';
  title: string;
  /** What the rule will actually stop, in the user's terms. */
  description: string;
  /** One-line severity verb for the button ('Blocks' / 'Warns about'). */
  label: string;
  /** The rule could not be built from this trade (e.g. no context recorded). */
  unavailable?: boolean;
  /** Why it is unavailable. */
  unavailableReason?: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  at: string;
  /** Set on a USER turn when it reads like "don't do this again". */
  ruleSuggestion?: ChatRuleScope;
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
    const suggestion = (raw as any).ruleSuggestion;
    out.push({
      role,
      content: content.trim(),
      at: typeof (raw as any).at === 'string' ? (raw as any).at : new Date().toISOString(),
      ...(role === 'user' && isChatRuleScope(suggestion) ? { ruleSuggestion: suggestion } : {}),
    });
  }
  return out;
}

/** Narrow an untrusted value to a rule scope. */
export function isChatRuleScope(value: unknown): value is ChatRuleScope {
  return value === 'setup' || value === 'pair_direction' || value === 'pair';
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

/**
 * Phrases that mean "make this a rule".
 *
 * Only the actionable shapes are listed: a bare "rule" or "strategy" is NOT enough,
 * because most questions about a trade mention those words ("did I follow my rule?").
 */
/** Verbs that mean "trade / enter / repeat" (latin + cyrillic, Serbian/Croatian/Bosnian). */
const TRADE_VERB =
  '(?:tr[aе]jd\\w*|trejd\\w*|trad\\w*|ulaz\\w*|otvar\\w*|ponavl\\w*|uzim\\w*|рад\\w*)';

const RULE_INTENT_PATTERNS: RegExp[] = [
  // English
  new RegExp(`\\b(never|not|don'?t|do not|stop)\\b[^.?!]{0,40}\\b(tak(e|ing)|trad(e|ing)|enter(ing)?|open(ing)?|repeat(ing)?|approv(e|ing))\\b`, 'i'),
  /\b(never|not|don'?t|do not|stop)\b[^.?!]{0,25}\bagain\b/i,
  /\b(don'?t|do not|not)\b[^.?!]{0,15}\b(do|repeat|make)\b[^.?!]{0,10}\bagain\b/i,
  /\b(block|ban|forbid|prevent)\b[^.?!]{0,30}\b(trade|setup|entries|entry|this)\b/i,
  /\b(create|add|make|set)\b[^.?!]{0,25}\b(rule|restriction)\b/i,
  /\b(no more|avoid)\b[^.?!]{0,20}\b(trades?|setups?|entries|entr(?:y|ies)|this)\b/i,
  // Serbian / Croatian / Bosnian (latin) — the app's primary users speak these
  new RegExp(`\\bne(?:moj|mojmo)?\\b[^.?!]{0,40}${TRADE_VERB}`, 'i'),
  new RegExp(`\\bne(?:moj|mojmo)\\b[^.?!]{0,40}\\b(vi[šs]e|ovaj|ovakav|ovo|par)\\b`, 'i'),
  /\bne\b[^.?!]{0,20}\bvi[šs]e\b/i,
  /\bvi[šs]e\b[^.?!]{0,40}\bne\b/i,
  /\b(nikad|nikada)\b[^.?!]{0,30}\bvi[šs]e\b/i,
  /\b(zabrani\w*|blokira\w*|prevenira\w*|sprije[čc]i\w*|sprec[i]\w*)\b/i,
  /\b(napravi\w*|dodaj\w*|kreira\w*|postavi\w*)\b[^.?!]{0,25}\b(pravilo|zabranu)\b/i,
  new RegExp(`\\b(prestani|prekini)\\b[^.?!]{0,30}${TRADE_VERB}`, 'i'),
  // Serbian / Croatian / Bosnian (cyrillic — users often type in Cyrillic too).
  // NOTE: `\b` is ASCII-only, so Cyrillic uses `(?:^|\s)` instead.
  new RegExp(`(?:^|\\s)не(?:мој|мојмо)?(?:\\s|$)[^.!?]{0,40}${TRADE_VERB}`, 'i'),
  /(?:^|\s)не\s+[^.!?]{0,20}више(?:[.!?]|\s|$)/i,
  /(?:^|\s)више\s+[^.!?]{0,40}не(?:\s|$)/i,
  /(?:^|\s)(?:никад|никада)\s+[^.!?]{0,30}више/i,
  /(?:^|\s)(?:забрани|блокирај|спријеч|спречи)/i,
  /(?:^|\s)(?:направи|додај|креирај|постави)[^.!?]{0,25}(?:правило|забрану)/i,
  new RegExp(`(?:^|\\s)(?:престани|прекини)\\s[^.!?]{0,30}${TRADE_VERB}`, 'i'),
];

/** Openers that make a message a question even if it contains rule words. */
const QUESTION_OPENERS =
  /^\s*(why|what|how|when|where|who|which|should|would|could|can|is|are|was|did|do|does|za[šs]to|šta|sta|kako|kad|kada|gde|gdje|da li|je li|jel|treba li|bi li|mogu li|зашто|шта|како|кад|када|где|да ли|је ли|треба ли|би ли|могу ли)\b/i;

/**
 * Does this chat message mean "don't do this kind of trade again"?
 *
 * Returns the BROADEST scope the user asked for, or null when the message is a
 * question/explanation. The controller uses this to decide whether to offer an
 * "Activate rule" button — nothing is ever created without the user's click.
 */
export function detectRuleIntent(message: string): ChatRuleScope | null {
  const text = String(message || '').trim();
  if (text.length < 4) return null;

  // A question is an explanation request first; never offer a rule because of it.
  if (QUESTION_OPENERS.test(text)) return null;
  if (text.endsWith('?')) return null;

  const hit = RULE_INTENT_PATTERNS.some((re) => re.test(text));
  if (!hit) return null;

  // Widen the rule only when the message clearly names the whole pair.
  if (/\b(never|not|don'?t|stop|no more)\b[^.?!]{0,25}\b(this|that)\s+pair\b/i.test(text)) {
    return 'pair';
  }
  if (/\b(ovaj|ovaj\s+par|par)\b[^.?!]{0,10}\b(vi[šs]e|ne)\b/i.test(text) && /par/i.test(text)) {
    return 'pair';
  }
  return 'setup';
}

/**
 * Build the rule a chat suggestion would create, for the UI card.
 *
 * `buildRuleFromTrade()` is the single source of truth: the preview shown before the
 * click is exactly the rule that gets saved after it (same title, same description).
 */
export function buildChatRuleSuggestion(
  trade: any,
  scope: ChatRuleScope = 'setup',
  severity: 'block' | 'warning' = 'block'
): ChatRuleSuggestion {
  const built = buildRuleFromTrade(trade, scope);

  if (!built) {
    return {
      scope,
      severity,
      title: '',
      description: '',
      label: severity === 'block' ? 'Blocks' : 'Warns about',
      unavailable: true,
      unavailableReason:
        scope === 'setup'
          ? 'This trade has no recorded setup context, so a context rule cannot be built. A pair rule still works.'
          : 'This trade does not record enough data for that rule.',
    };
  }

  return {
    scope,
    severity,
    title: built.title,
    description: built.description,
    label: severity === 'block' ? 'Blocks' : 'Warns about',
  };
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

/** The user's active Trade Rules, rendered for the prompt (so the AI can spot a duplicate). */
export async function buildActiveRulesText(strapi: any, userId: number): Promise<string> {
  try {
    const svc = strapi.service('api::learned-pattern.learned-pattern');
    const rules = await svc.listPatterns(userId, { patternType: 'trade_rule' });
    const active = (rules || []).filter((r: any) => r?.enabled !== false && r?.status !== 'rejected');
    if (active.length === 0) return '';
    return active
      .map((r: any, i: number) => {
        const severity = r.severity === 'block' ? 'BLOCKS' : 'WARNS';
        return `${i + 1}. [${severity}] ${r.title}${r.description ? ` — ${r.description}` : ''}`;
      })
      .join('\n');
  } catch (err: any) {
    strapi?.log?.warn(`[TradeChat] Could not read trade rules for user ${userId}: ${err.message}`);
    return '';
  }
}

/**
 * Build the system prompt. This is what makes the assistant "the AI that reviewed
 * this trade" rather than a generic chatbot: it is given the trade, the approving
 * AI's original thesis, and the review that was written.
 */
export function buildChatSystemPrompt(
  trade: any,
  tradingPlanText: string,
  rulesText = ''
): string {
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
- The app has TRADE RULES: the trader can turn a trade into an enforced rule that
  blocks (or warns about) future entries matching it. When the trader says this kind
  of trade must not happen again, do NOT tell them "that's on you" and never claim
  you have already blocked anything. Instead: agree on the single concrete lesson,
  say which rule would enforce it, and tell them to press "Activate rule" — the
  button under your reply does the work (it saves the rule and lists it on the
  Discipline page). If an active rule already covers this, say so instead.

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

  if (rulesText) {
    prompt += `
## THE TRADER'S ACTIVE TRADE RULES
These are already enforced when an engine considers a new entry.
${rulesText}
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


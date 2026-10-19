/**
 * Per-trade AI chat controller.
 *
 *   GET  /api/trades/:id/chat  → stored conversation + provenance
 *   POST /api/trades/:id/chat  → send a message, persist both turns, return the reply
 *
 * The conversation is stored on `trade.chat_messages`, deliberately separate from
 * `ai_review` so a chat can never overwrite the original review text.
 */

import {
  normalizeChatMessages,
  appendChatMessage,
  buildChatSystemPrompt,
  buildTradingPlanText,
  buildActiveRulesText,
  buildChatRuleSuggestion,
  isChatRuleScope,
  detectRuleIntent,
  generateChatReply,
  ChatRuleScope,
} from '../../../services/trade-chat';
import { createRuleFromTrade, listRules } from '../../../services/trade-rules';
import { getUserAiConfig } from '../../agent/services/agent';
import { describeSetupSource } from '../../../services/setup-snapshot';

const MAX_MESSAGE_LENGTH = 2000;

/** Resolve the caller's numeric user id (the JWT may carry a documentId). */
async function resolveCallerId(user: any): Promise<number | undefined> {
  if (typeof user.id === 'number') return user.id;
  if (/^\d+$/.test(String(user.id))) return parseInt(String(user.id), 10);
  const byDocId = await strapi.db
    .query('plugin::users-permissions.user')
    .findOne({ where: { documentId: String(user.id) } });
  return byDocId?.id;
}

/**
 * Load a trade by numeric id or documentId, scoped to the requesting user, and attach
 * the numeric owner id. Returns null when not found or not owned — never leak another
 * user's trade.
 *
 * NOTE: `populate: ['owner']` is REQUIRED. Without it `trade.owner` is `undefined`
 * (the relation is a separate pivot row), so the ownership check below rejected every
 * request and the endpoint answered 404 "Trade not found" for perfectly valid trades.
 */
async function findOwnedTrade(rawId: string, user: any) {
  const where = /^\d+$/.test(String(rawId))
    ? { id: parseInt(String(rawId), 10) }
    : { documentId: String(rawId) };

  const trade = await strapi.db.query('api::trade.trade').findOne({
    where,
    populate: ['owner'],
  });
  if (!trade) return null;

  const ownerId = trade.owner && typeof trade.owner === 'object' ? trade.owner.id : trade.owner;
  const callerId = await resolveCallerId(user);

  if (!ownerId || ownerId !== callerId) return null;

  return { ...trade, ownerId };
}

/** Compact summary of the approving AI's thesis, for the UI header. */
function summarizeThesis(snapshot: any) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return {
    approvedBy: describeSetupSource(snapshot),
    confidence: typeof snapshot.confidence === 'number' ? snapshot.confidence : null,
    reasoning: typeof snapshot.reasoning === 'string' ? snapshot.reasoning : null,
    strategy: typeof snapshot.strategy === 'string' ? snapshot.strategy : null,
    capturedAt: typeof snapshot.capturedAt === 'string' ? snapshot.capturedAt : null,
  };
}

/**
 * Who opened the trade, for the UI badge.
 *
 * An engine entry is anything whose snapshot came from an engine (at entry by the Trade
 * Manager, or reconstructed later by the sync from the execution alert). A hand-opened
 * entry is the only case with `approvalPath: 'manual'`; when the origin could not be
 * established the label says so instead of blaming the trader.
 */
function summarizeProvenance(snapshot: any): {
  provenance: 'engine' | 'manual' | null;
  provenanceEngine: string | null;
  provenanceLabel: string | null;
} {
  if (!snapshot || typeof snapshot !== 'object') {
    return { provenance: null, provenanceEngine: null, provenanceLabel: null };
  }
  const engine = typeof snapshot.source === 'string' ? snapshot.source : null;
  if (snapshot.approvalPath === 'unknown') {
    return {
      provenance: null,
      provenanceEngine: engine,
      provenanceLabel: 'Unknown origin (could not be established)',
    };
  }
  if (engine && engine !== 'manual') {
    return { provenance: 'engine', provenanceEngine: engine, provenanceLabel: describeSetupSource(snapshot) };
  }
  if (snapshot.approvalPath === 'manual') {
    return { provenance: 'manual', provenanceEngine: null, provenanceLabel: 'Manual (opened by the trader)' };
  }
  return { provenance: null, provenanceEngine: engine, provenanceLabel: 'Unknown origin' };
}

export default {
  /**
   * GET /api/trades/:id/chat
   */
  async getThread(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const trade = await findOwnedTrade(ctx.params.id, user);
    if (!trade) return ctx.notFound('Trade not found');

    return {
      data: {
        messages: normalizeChatMessages(trade.chat_messages),
        review: trade.ai_review || null,
        reviewContext: trade.review_context || null,
        approvingThesis: summarizeThesis(trade.setup_snapshot),
        ...summarizeProvenance(trade.setup_snapshot),
      },
    };
  },

  /**
   * POST /api/trades/:id/chat
   * Body: { message: string, scope?: 'setup'|'pair_direction'|'pair', severity?: 'block'|'warning' }
   *
   * When the message reads like "don't do this again", the response also carries a
   * `suggestedRule` — the exact rule the UI's "Activate rule" button would create.
   * Nothing is persisted as a rule here: the user activates it explicitly
   * (POST /api/trades/:id/rule).
   */
  async postMessage(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const message = ctx.request.body?.message;
    if (typeof message !== 'string' || !message.trim()) {
      return ctx.badRequest('Missing required field: message');
    }
    if (message.length > MAX_MESSAGE_LENGTH) {
      return ctx.badRequest(`Message is too long (max ${MAX_MESSAGE_LENGTH} characters).`);
    }

    const trade = await findOwnedTrade(ctx.params.id, user);
    if (!trade) return ctx.notFound('Trade not found');

    // Which rule (if any) this turn is about. The client may widen/narrow it
    // explicitly; otherwise it is detected from the wording of the message.
    const requestedScope = ctx.request.body?.scope;
    const requestedSeverity = ctx.request.body?.severity;
    const ruleScope: ChatRuleScope | null = isChatRuleScope(requestedScope)
      ? requestedScope
      : detectRuleIntent(message);
    const ruleSeverity: 'block' | 'warning' =
      requestedSeverity === 'warning' ? 'warning' : 'block';

    let aiConfig: { provider: string; apiKey: string } | null = null;
    try {
      aiConfig = await getUserAiConfig(strapi, trade.ownerId);
    } catch (err: any) {
      strapi.log.warn(`[TradeChat] Could not read AI config for user ${trade.ownerId}: ${err.message}`);
    }
    if (!aiConfig?.apiKey) {
      return ctx.badRequest('AI is not configured. Add your API key in Settings and try again.');
    }

    // Persist the user's message FIRST so it is never lost if the LLM call fails.
    const history = normalizeChatMessages(trade.chat_messages);
    const withUser = appendChatMessage(history, {
      role: 'user',
      content: message.trim(),
      at: new Date().toISOString(),
      ...(ruleScope ? { ruleSuggestion: ruleScope } : {}),
    });
    await strapi.db.query('api::trade.trade').update({
      where: { id: trade.id },
      data: { chat_messages: withUser },
    });

    // Build the offer BEFORE the LLM call: the thread must show the button even when
    // the provider fails, and the button itself is a deterministic action.
    const rule = ruleScope ? buildChatRuleSuggestion(trade, ruleScope, ruleSeverity) : null;

    // Which of the three scopes are ALREADY covered by an active rule, so the card can
    // say "already active" per scope instead of offering a duplicate.
    const ruleExistingScopes: string[] = [];
    try {
      const existing = await listRules(strapi, trade.ownerId);
      const { buildRuleFromTrade, isRuleActive } = await import('../../../services/trade-rules.js');
      for (const scope of ['setup', 'pair_direction', 'pair'] as const) {
        const built = buildRuleFromTrade(trade, scope);
        if (built && isRuleActive(existing, built)) ruleExistingScopes.push(scope);
      }
    } catch {
      /* non-critical — the user can still activate and the backend de-duplicates */
    }
    const ruleExisting = !!ruleScope && ruleExistingScopes.includes(ruleScope);

    try {
      const planText = await buildTradingPlanText(strapi, trade.ownerId);
      const rulesText = await buildActiveRulesText(strapi, trade.ownerId);
      const systemPrompt = buildChatSystemPrompt(trade, planText, rulesText);
      const reply = await generateChatReply(aiConfig, systemPrompt, history, message.trim());

      if (!reply) {
        return {
          data: {
            messages: withUser,
            reply: null,
            error: 'The AI returned an empty response.',
            suggestedRule: rule,
            ruleExisting,
            ruleExistingScopes,
          },
        };
      }

      const withReply = appendChatMessage(withUser, {
        role: 'assistant',
        content: reply,
        at: new Date().toISOString(),
      });
      await strapi.db.query('api::trade.trade').update({
        where: { id: trade.id },
        data: { chat_messages: withReply },
      });

      return {
        data: { messages: withReply, reply, suggestedRule: rule, ruleExisting, ruleExistingScopes },
      };
    } catch (err: any) {
      strapi.log.error(`[TradeChat] Reply failed for trade #${trade.id}: ${err.message}`);
      // The user's message is already saved, so the thread stays consistent.
      return {
        data: {
          messages: withUser,
          reply: null,
          error: 'The AI could not respond. Please try again.',
          suggestedRule: rule,
          ruleExisting,
          ruleExistingScopes,
        },
      };
    }
  },

  /**
   * POST /api/trades/:id/rule
   * Body: { scope?: 'setup'|'pair_direction'|'pair'|'strategy', severity?: 'block'|'warning' }
   *
   * The "Activate rule" action behind the chat: creates (or re-enables) the rule from
   * THIS trade and returns the UI view so the client can confirm immediately. The same
   * rule then appears under Trading Rules on the Discipline page and is enforced by the
   * engines on future entries.
   */
  async createRule(ctx: any) {
    const user = ctx.state.user;
    if (!user) return ctx.unauthorized('You must be logged in');

    const trade = await findOwnedTrade(ctx.params.id, user);
    if (!trade) return ctx.notFound('Trade not found');

    const { scope, severity } = ctx.request.body || {};
    if (scope !== undefined && !['setup', 'pair_direction', 'pair', 'strategy'].includes(scope)) {
      return ctx.badRequest('Invalid scope. Expected one of: setup, pair_direction, pair, strategy');
    }
    if (severity !== undefined && severity !== 'block' && severity !== 'warning') {
      return ctx.badRequest('Invalid severity. Expected "block" or "warning".');
    }

    const result = await createRuleFromTrade(strapi, trade.ownerId, trade, {
      scope: scope || 'setup',
      severity: severity || 'block',
      createdFrom: 'trade_chat',
    });
    if (!result.ok) {
      return ctx.badRequest(result.reason || 'Could not create the rule.');
    }

    const pattern = result.pattern || {};
    return {
      data: {
        id: pattern.id,
        title: pattern.title || '',
        description: pattern.description || '',
        scope: pattern.conditions?.scope || scope || 'setup',
        severity: pattern.severity === 'block' ? 'block' : 'warning',
        enabled: pattern.enabled !== false,
        status: pattern.status || 'approved',
        createdAt: pattern.createdAt || null,
      },
    };
  },
};

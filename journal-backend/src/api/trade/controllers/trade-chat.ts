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
  generateChatReply,
} from '../../../services/trade-chat';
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
      },
    };
  },

  /**
   * POST /api/trades/:id/chat
   * Body: { message: string }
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
    });
    await strapi.db.query('api::trade.trade').update({
      where: { id: trade.id },
      data: { chat_messages: withUser },
    });

    try {
      const planText = await buildTradingPlanText(strapi, trade.ownerId);
      const systemPrompt = buildChatSystemPrompt(trade, planText);
      const reply = await generateChatReply(aiConfig, systemPrompt, history, message.trim());

      if (!reply) {
        return {
          data: { messages: withUser, reply: null, error: 'The AI returned an empty response.' },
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

      return { data: { messages: withReply, reply } };
    } catch (err: any) {
      strapi.log.error(`[TradeChat] Reply failed for trade #${trade.id}: ${err.message}`);
      // The user's message is already saved, so the thread stays consistent.
      return {
        data: {
          messages: withUser,
          reply: null,
          error: 'The AI could not respond. Please try again.',
        },
      };
    }
  },
};

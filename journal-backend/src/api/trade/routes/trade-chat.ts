/**
 * Per-trade AI chat routes.
 *
 * `:id` accepts either the numeric id or the documentId — the controller resolves
 * both and enforces ownership itself, so these routes deliberately do NOT use
 * `global::is-owner` (which compares raw `user.id` against the pivot table and
 * rejects requests whose JWT carries a documentId).
 */
export default {
  routes: [
    {
      method: 'GET',
      path: '/trades/:id/chat',
      handler: 'trade-chat.getThread',
      config: {
        policies: [],
      },
    },
    {
      method: 'POST',
      path: '/trades/:id/chat',
      handler: 'trade-chat.postMessage',
      config: {
        // LLM calls are the expensive part — same guardrail as the mentor chat.
        middlewares: ['global::rate-limiter'],
      },
    },
    // "Activate rule" behind the per-trade chat: turns THIS trade into an enforced
    // rule (no LLM call — a deterministic write, so no rate limiter needed).
    {
      method: 'POST',
      path: '/trades/:id/rule',
      handler: 'trade-chat.createRule',
      config: {
        policies: [],
      },
    },
  ],
};

/**
 * Trade Rules routes.
 *
 * `:id` accepts the numeric id or documentId of the learned-pattern row; ownership
 * is verified in the service layer on every mutation.
 */
export default {
  routes: [
    {
      method: 'GET',
      path: '/trade-rules',
      handler: 'trade-rules.list',
      config: { policies: [] },
    },
    {
      method: 'POST',
      path: '/trade-rules/from-trade',
      handler: 'trade-rules.createFromTrade',
      config: { policies: [] },
    },
    {
      method: 'PATCH',
      path: '/trade-rules/:id',
      handler: 'trade-rules.update',
      config: { policies: [] },
    },
    {
      method: 'DELETE',
      path: '/trade-rules/:id',
      handler: 'trade-rules.remove',
      config: { policies: [] },
    },
  ],
};

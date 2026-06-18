import { factories } from '@strapi/strapi';

export default factories.createCoreController('api::tag.tag', ({ strapi }) => ({
  async create(ctx) {
    if (ctx.state.user) {
      const { id } = ctx.state.user;
      // In Strapi v5, relations can be assigned directly by ID or documentId
      ctx.request.body.data.owner = id;
    }
    const response = await super.create(ctx);
    return response;
  },
}));
import { factories } from '@strapi/strapi';

export default factories.createCoreController('api::trade.trade', ({ strapi }) => ({
  async create(ctx) {
    console.log('Trade create method hit.');
    if (ctx.state.user) {
      const { id } = ctx.state.user;
      console.log('Authenticated user ID:', id);
      ctx.request.body.data.owner = id;
    }
    console.log('Request body data before super.create:', ctx.request.body.data);
    const response = await super.create(ctx);
    console.log('Response after super.create:', response);
    return response;
  },

  async update(ctx) {
    const { id } = ctx.params;
    const data = ctx.request.body.data;

    // Strapi 5 sa draftAndPublish: true cuva DVE verzije dokumenta sa istim documentId (UUID):
    //   - DRAFT verzija (published_at = null)
    //   - PUBLISHED verzija (published_at != null)
    //
    // Dokument API (GET /api/trades/:documentId) uvek vraca PUBLISHED verziju.
    // Ako azuriramo draft verziju, promene nece biti vidljive dok se ne publikuju.
    // Ako pozovemo strapi.documents.publish(), on kreira NOVI published red (novi id).
    //
    // RESENJE: Direktno azuriramo PUBLISHED red u bazi (onaj sa published_at != null).
    // Ovako dokument API odmah vidi sveze podatbe, ne kreiraju se novi redovi,
    // i ID ostaje konzistentan.

    let documentId: string;
    
    if (/^\d+$/.test(id)) {
      // Ako je prosledjen numeric ID, prvo nadjemo documentId (UUID)
      const trade = await strapi.db.query('api::trade.trade').findOne({
        where: { id: parseInt(id, 10) }
      });
      if (!trade || !trade.documentId) {
        return ctx.notFound('Trade not found');
      }
      documentId = trade.documentId;
    } else {
      // Prosledjen je documentId (UUID) direktno
      documentId = id;
    }

    // Pronalazimo PUBLISHED red (onaj sa published_at != null)
    const publishedTrade = await strapi.db.query('api::trade.trade').findOne({
      where: {
        documentId,
        publishedAt: { $notNull: true }
      }
    });

    if (!publishedTrade) {
      // Ako nema published verzije, koristimo draft (ili bilo koji red sa ovim documentId)
      const anyTrade = await strapi.db.query('api::trade.trade').findOne({
        where: { documentId }
      });
      if (!anyTrade) {
        return ctx.notFound('Trade not found');
      }
      // Azuriramo draft red direktno
      const updated = await strapi.db.query('api::trade.trade').update({
        where: { id: anyTrade.id },
        data
      });
      return { data: updated };
    }

    // Azuriramo PUBLISHED red direktno - ovako dokument API odmah vidi promene,
    // ne kreira se novi red, i ID ostaje isti.
    const updated = await strapi.db.query('api::trade.trade').update({
      where: { id: publishedTrade.id },
      data
    });

    if (!updated) {
      return ctx.notFound('Trade not found after update');
    }

    return { data: updated };
  },
}));


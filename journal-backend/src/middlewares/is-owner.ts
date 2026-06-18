import type { Core } from '@strapi/strapi';
import type { Context, Next } from 'koa';

type ID = number | string;

interface UserEntity {
  id: ID;
  documentId?: string;
}

export default (config: any, { strapi }: { strapi: Core.Strapi }) => {
  return async (ctx: Context, next: Next) => {
    const { id: documentId } = ctx.params;
    const user = ctx.state.user as UserEntity;

    if (!user) {
      return ctx.unauthorized('You must be logged in.');
    }

    let singularName: string | undefined;
    const route = ctx.state.route || (ctx as any).route;

    if (route && typeof route.handler === 'string' && route.handler.includes('.')) {
      const parts = route.handler.split('.');
      if (parts.length >= 3) {
        const apiPart = parts[0];
        const contentTypePart = parts[1];
        if (apiPart.includes('::')) {
          singularName = `${apiPart}.${contentTypePart}`;
        } else {
          singularName = `api::${apiPart}.${apiPart}`;
        }
      }
    }

    if (!singularName && ctx.request.url.startsWith('/api/')) {
      const urlParts = ctx.request.url.split('?')[0].split('/');
      if (urlParts[2]) {
        let apiName = urlParts[2];
        if (apiName === 'trades') {
          apiName = 'trade';
        } else if (apiName.endsWith('s')) {
          apiName = apiName.slice(0, -1);
        }
        singularName = `api::${apiName}.${apiName}`;
      }
    }

    if (!singularName) {
      return next();
    }

    // Only apply owner/account_type filters to content types that have these fields
    const isOwnedContentType = singularName === 'api::trade.trade';

    // GET Collection: Apply owner filter + account_type filter (only for owned content types)
    if (ctx.request.method === 'GET' && !documentId) {
      if (isOwnedContentType) {
        const filters = (ctx.query.filters || {}) as Record<string, any>;
        
        // Strapi 5: Filter by user ID for the owner relation
        // Using numeric ID because pivot table (trades_owner_lnk) stores user_id as numeric
        filters.owner = { id: { $eq: user.id } };
        
        // NOTE: account_type filter se primenjuje isključivo sa frontend strane,
        // preko query parametra filters[account_type][$eq]=xxx.
        // Backend middleware ne dodaje automatski account_type filter jer bi to
        // izazvalo race condition: kada korisnik promeni account_type u navbaru,
        // frontend šalje PUT za ažuriranje user profila, ali middleware možda
        // još čita staru vrednost iz baze.
        // Frontend kontroliše ovo slanjem odgovarajućeg URL query parametra.

      ctx.query.filters = filters;
      }
    } 
    // GET Single, PUT, DELETE: Verify document ownership (only for owned content types)
    else if (documentId && isOwnedContentType) {
      // Pronalazimo numeric ID (bilo da je documentId ili numeric ID prosledjen)
      let entityId: number | null = null;
      
      if (/^\d+$/.test(documentId)) {
        entityId = parseInt(documentId, 10);
      } else {
        // Ako je documentId (UUID), nadjemo numeric ID preko db.query
        const tradeByDocId = await strapi.db.query(singularName as any).findOne({
          where: { documentId }
        });
        if (tradeByDocId) {
          entityId = tradeByDocId.id;
        }
      }

      if (!entityId) {
        return ctx.notFound('Entity not found.');
      }

      // Proveravamo vlasnistvo koristeci db.query direktno (umesto entityService)
      // entityService ne radi sa draftAndPublish modelima u Strapi 5
      try {
        const dbEntity = await strapi.db.query(singularName as any).findOne({
          where: { id: entityId }
        });
        if (!dbEntity) {
        return ctx.notFound('Entity not found.');
      }

        // Nadji owner preko pivot tabele (npr. trades_owner_lnk)
        const tableName = singularName!.split('::')[1]; // api::trade.trade -> trade.trade
        const simplifiedName = tableName.split('.')[1]; // trade
        const pivotTable = `${simplifiedName}s_owner_lnk`; // trades_owner_lnk

        // Koristimo knex raw query za pivot tabelu
        const ownerLink = await strapi.db.getConnection()
          .from(pivotTable)
          .where(`${simplifiedName}_id`, entityId)
          .first();
        if (!ownerLink) {
        return ctx.unauthorized('Entity has no owner.');
      }

        if (ownerLink.user_id !== user.id) {
        return ctx.unauthorized('You are not the owner of this entity.');
      }
      } catch (err: any) {
        strapi.log.error(`is-owner error: ${err.message}`);
        return ctx.internalServerError('Error verifying ownership');
    }
    }

    await next();
  };
};
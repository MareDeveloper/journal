export default (config: any, { strapi }: any) => {
  return async (ctx: any, next: any) => {
    const authHeader = ctx.request.header.authorization;
    strapi.log.debug(`[Debug Auth] ${ctx.method} ${ctx.url}`);
    strapi.log.debug(`[Debug Auth] Authorization Header: ${authHeader ? 'Present' : 'MISSING'}`);
    
    await next();
    
    strapi.log.debug(`[Debug Auth] Response Status: ${ctx.status}`);
    if (ctx.state.user) {
      strapi.log.debug(`[Debug Auth] Authenticated User: ${ctx.state.user.username} (ID: ${ctx.state.user.id})`);
    } else {
      strapi.log.debug(`[Debug Auth] No user found in state.`);
    }
  };
};

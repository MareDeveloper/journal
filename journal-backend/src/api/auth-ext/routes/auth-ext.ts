export default {
  routes: [
    // Issue a refresh token ("Remember me") for the logged-in user.
    {
      method: 'POST',
      path: '/auth-ext/remember',
      handler: 'auth-ext.remember',
      config: { policies: [], middlewares: ['global::rate-limiter'] },
    },
    // Exchange a valid refresh token for a fresh access token (rolling session).
    {
      method: 'POST',
      path: '/auth-ext/refresh',
      handler: 'auth-ext.refresh',
      config: { policies: [], middlewares: ['global::rate-limiter'], auth: false },
    },
    // Revoke the current refresh token (client-side logout already clears the JWT).
    {
      method: 'POST',
      path: '/auth-ext/logout',
      handler: 'auth-ext.logout',
      config: { policies: [], middlewares: ['global::rate-limiter'], auth: false },
    },
    // Sign out of every device (bumps token_version + revokes the refresh token).
    {
      method: 'POST',
      path: '/auth-ext/sign-out-all',
      handler: 'auth-ext.signOutAll',
      config: { policies: [], middlewares: ['global::rate-limiter'] },
    },
  ],
};

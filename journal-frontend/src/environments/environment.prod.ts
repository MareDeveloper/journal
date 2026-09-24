export const environment = {
  production: true,
  geminiApiKey: '',
  apiUrl: 'https://api.trading.markodjokic.com/api',
  strapiUrl: 'https://api.trading.markodjokic.com',

  // CAPTCHA — the SITE KEY is the switch: set it to show the widget, leave it
  // empty to hide it. (No separate boolean, so the frontend can never be left
  // "configured but disabled" while the backend demands a token.)
  // The backend also needs the matching CAPTCHA_SECRET_KEY and CAPTCHA_ENABLED=true.
  // Provider: 'turnstile' (Cloudflare, default) or 'recaptcha' (Google) — keep in
  // sync with the backend's CAPTCHA_VERIFY_URL.
  captchaSiteKey: '0x4AAAAAAEv3zo3-2GDMuv6a',
  captchaProvider: 'turnstile' as 'turnstile' | 'recaptcha',

  termsVersion: '2026-09',
};



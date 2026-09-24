export default ({ env }) => {
  const smtpHost = env('SMTP_HOST');
  const smtpFromName = env('SMTP_FROM_NAME', 'Trading Journal');
  const smtpFromEmail = env('SMTP_FROM_EMAIL', env('SMTP_USER', 'no-reply@localhost'));

  const plugins: Record<string, any> = {
    upload: {
      config: {
        sizeLimit: 2 * 1024 * 1024, // 2 MB u bajtovima
      },
    },
    'users-permissions': {
      config: {
        register: {
          // Without this, Strapi strips unknown keys from POST /auth/local/register.
          // The terms columns are set by the frontend at sign-up time.
          allowedFields: ['terms_accepted_at', 'terms_version'],
        },
      },
    },
  };

  // Route Strapi's OWN emails (email confirmation, password reset) through the same
  // SMTP account our custom email service uses.
  //
  // Without this, Strapi falls back to its default `sendmail` provider, which shells
  // out to a local MTA. On a dev machine that returns "success" with a messageId
  // while silently dropping the message — so confirmation emails never arrive and
  // nothing appears in the logs.
  if (smtpHost) {
    plugins.email = {
      config: {
        provider: 'nodemailer',
        providerOptions: {
          host: smtpHost,
          port: env.int('SMTP_PORT', 587),
          secure: env.bool('SMTP_SECURE', false),
          auth: {
            user: env('SMTP_USER'),
            pass: env('SMTP_PASS'),
          },
          // Bound every phase: a misconfigured/unreachable SMTP host must never be
          // able to hold an /auth/* request open indefinitely.
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 15_000,
        },
        settings: {
          defaultFrom: `${smtpFromName} <${smtpFromEmail}>`,
          defaultReplyTo: smtpFromEmail,
        },
      },
    };
  }

  return plugins;
};


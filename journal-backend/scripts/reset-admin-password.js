/**
 * Reset a Strapi ADMIN panel (super-admin) password.
 *
 * Use this when you are locked out of /admin on a server and the normal
 * "forgot password" email flow is not usable.
 *
 * Usage (run on the machine that owns the database — normally the server):
 *
 *   # 1) list the admin accounts
 *   node scripts/reset-admin-password.js --list
 *
 *   # 2) reset by email
 *   node scripts/reset-admin-password.js --email you@example.com --password 'NewStrongPass123!'
 *
 *   # 3) reset by id (when the account has no usable email)
 *   node scripts/reset-admin-password.js --id 1 --password 'NewStrongPass123!'
 *
 * Notes:
 *  - Loads the app exactly like the server does, so it uses the same .env
 *    (DATABASE_*, APP_KEYS, ...). Run it with cwd = journal-backend.
 *  - Hashes with Strapi's own `admin::auth` service (bcrypt, cost 10), so the
 *    resulting hash is identical to what the admin login expects.
 *  - Also clears resetPasswordToken and sets isActive=true, so a previously
 *    disabled or half-reset account becomes usable again.
 */

const path = require('path');
const { createStrapi } = require('@strapi/strapi');

// This project has TypeScript configs (config/*.ts) that are compiled into
// dist/config/*.js. A bare createStrapi() would look for .ts configs at the
// project root, fail to load them, and throw
// "Cannot destructure property 'client' of 'db.config.connection'".
// Point Strapi at the compiled output exactly like server.js does in prod.
const APP_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(APP_DIR, 'dist');

function parseArgs(argv) {
  const out = { list: false, email: '', id: null, password: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--email') out.email = argv[++i] || '';
    else if (a === '--id') out.id = Number(argv[++i]);
    else if (a === '--password') out.password = argv[++i] || '';
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function usage() {
  console.log(`
Reset a Strapi admin (super-admin) password.

  node scripts/reset-admin-password.js --list
  node scripts/reset-admin-password.js --email <email> --password <newPassword>
  node scripts/reset-admin-password.js --id <numericId> --password <newPassword>

Options:
  --list              Show every admin account (id, email, username, active, roles).
  --email <email>     Target account by email.
  --id <id>           Target account by numeric id.
  --password <pass>   New password (min 6 chars, per the admin schema).
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    usage();
    return 0;
  }

  const strapi = await createStrapi({ appDir: APP_DIR, distDir: DIST_DIR }).load();

  try {
    const adminUserService = strapi.service('admin::user');

    // --list: show what exists so you can pick the right target.
    if (args.list) {
      const users = await strapi.db.query('admin::user').findMany({
        populate: ['roles'],
        orderBy: { id: 'asc' },
      });

      if (!users.length) {
        console.log('No admin users found. Create one at /admin/auth/register.');
        return 0;
      }

      console.log(`Found ${users.length} admin user(s):\n`);
      for (const u of users) {
        const roles = (u.roles || []).map((r) => r.code || r.name).join(', ') || '-';
        console.log(
          `  id=${u.id}  email=${u.email}  username=${u.username || '-'}  ` +
            `active=${u.isActive ? 'yes' : 'no'}  blocked=${u.blocked ? 'yes' : 'no'}  roles=[${roles}]`
        );
      }
      return 0;
    }

    // Resolve the target user.
    if (!args.email && (args.id === null || Number.isNaN(args.id))) {
      usage();
      console.error('ERROR: pass either --email <email> or --id <id> (or use --list).');
      return 1;
    }

    const where = args.email ? { email: args.email.trim().toLowerCase() } : { id: args.id };
    const user = await strapi.db.query('admin::user').findOne({ where, populate: ['roles'] });

    if (!user) {
      console.error(`ERROR: no admin user matches ${JSON.stringify(where)}.`);
      console.error('Run with --list to see the available accounts.');
      return 1;
    }

    // Validate the password against the same rule the admin schema enforces.
    if (!args.password || args.password.length < 6) {
      console.error('ERROR: --password is required and must be at least 6 characters.');
      return 1;
    }

    // Use Strapi's own service so the hash + event emission match the panel.
    await adminUserService.updateById(user.id, {
      password: args.password,
      isActive: true,
      blocked: false,
      resetPasswordToken: null,
    });

    // Verify the new password actually validates against the stored hash —
    // this catches any surprise (e.g. a custom provider) before you walk away.
    const authService = strapi.service('admin::auth');
    const fresh = await strapi.db.query('admin::user').findOne({ where: { id: user.id } });
    const ok = await authService.validatePassword(args.password, fresh.password);

    console.log(`\n✅ Password reset for admin user id=${user.id} (${user.email}).`);
    console.log(`   isActive=true, blocked=false, resetPasswordToken cleared.`);
    console.log(`   Self-check (new password validates against the hash): ${ok ? 'PASS' : 'FAIL'}`);
    console.log('\n   Log in at /admin with that email + the new password.');
    console.log('   Delete/rotate this password once you are back in.');

    return ok ? 0 : 1;
  } finally {
    // createStrapi().load() opens DB/other handles; destroy so the process exits.
    await strapi.destroy();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('Reset failed:', err?.message || err);
    process.exit(1);
  });

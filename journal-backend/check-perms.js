const { createStrapi } = require('@strapi/strapi');

async function run() {
  const strapi = await createStrapi().load();
  try {
    const role = await strapi.db.query('plugin::users-permissions.role').findOne({
      where: { type: 'authenticated' },
      populate: ['permissions']
    });

    if (!role) {
      console.log('Authenticated role not found.');
    } else {
      console.log('Permissions for Authenticated role:');
      console.log(JSON.stringify(role.permissions.map(p => p.action), null, 2));
    }
  } catch (err) {
    console.error(err);
  } finally {
    process.exit(0);
  }
}
run();

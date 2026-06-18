/**
 * Script to backfill account_type for existing trades.
 * 
 * This script updates all existing trades that have the default "demo" account_type.
 * You can choose to set them all to "real" if you know they were from your real account,
 * or you can update them individually.
 * 
 * Usage: node scripts/backfill-account-type.js
 */

const { Strapi } = require('@strapi/strapi');

async function main() {
  // Initialize Strapi programmatically
  const strapi = await Strapi().load();
  
  console.log('Strapi loaded, starting backfill...');

  try {
    // Get first user (or find by email)
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email: process.env.JOURNAL_USER_EMAIL || 'markodjdev@gmail.com' }
    });

    if (!user) {
      console.error('User not found!');
      process.exit(1);
    }

    console.log(`User: ${user.username} (${user.email})`);
    console.log(`Current account_type setting: ${user.account_type}`);

    // Find all trades with default "demo" account_type
    const demoDefaultTrades = await strapi.db.query('api::trade.trade').findMany({
      where: {
        owner: { id: user.id },
        account_type: 'demo'
      }
    });

    console.log(`\nFound ${demoDefaultTrades.length} trades with account_type="demo":`);
    
    for (const trade of demoDefaultTrades) {
      console.log(`  Trade: ${trade.external_id || trade.id} | ${trade.instrument_name} | PnL: ${trade.profit_loss}`);
    }

    // ============================================
    // OPTION 1: Set ALL existing trades to "real"
    // Uncomment if you want this:
    // ============================================
    /*
    const result = await strapi.db.query('api::trade.trade').updateMany({
      where: { owner: { id: user.id } },
      data: { account_type: 'real' }
    });
    console.log(`\nUpdated ${result.count || result} trades to account_type="real"`);
    */

    // ============================================
    // OPTION 2: Update specific trades by external_id
    // Add your real trade external_ids here:
    // ============================================
    const realTradeIds = [
      // 'PUT YOUR REAL TRADE IDs HERE',
      // Example: 'DIAAAAABCDEFG',
    ];

    if (realTradeIds.length > 0) {
      const result = await strapi.db.query('api::trade.trade').updateMany({
        where: { external_id: { $in: realTradeIds } },
        data: { account_type: 'real' }
      });
      console.log(`\nUpdated ${result.count || result} specific trades to "real"`);
    }

    // ============================================
    // OPTION 3: Update by dealId pattern or date range
    // ============================================
    
    console.log('\n\nDone!');
    console.log('Suggested next steps:');
    console.log('1. If ALL your trades are from real account, uncomment OPTION 1 above');
    console.log('2. If you have a mix, find the real ones and add their external_ids to OPTION 2');
    console.log('3. Re-run: node scripts/backfill-account-type.js');

  } catch (error) {
    console.error('Error:', error);
  }

  await strapi.destroy();
}

main();

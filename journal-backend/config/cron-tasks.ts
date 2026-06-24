module.exports = {
  // Run AI Monitor every 5 minutes (to support 5m / 15m timeframes)
  // Lower timeframes like 5m need frequent checks to catch setups before they expire
  '*/5 * * * *': async ({ strapi }) => {
    try {
      // The cron file runs from dist/config/cron-tasks.js at runtime.
      // The compiled module is at dist/src/api/ai-monitor/services/ai-monitor.js
      // So relative to dist/config/ we need: ../src/api/ai-monitor/services/ai-monitor
      const { runMonitoringCheck } = await import(
                `${__dirname}/../src/api/ai-monitor/services/ai-monitor.js`
            );
      const users = await strapi.db.query('plugin::users-permissions.user').findMany({
        where: {
          ai_monitor_enabled: true,
        },
      });

      for (const user of users) {
        const pairs = user.ai_monitor_pairs || [];
        if (pairs.length === 0) continue;
        
        await runMonitoringCheck(strapi, user.id);
      }
    } catch (err) {
      console.error('[AI Monitor Cron] Error:', err.message);
    }
  },
};
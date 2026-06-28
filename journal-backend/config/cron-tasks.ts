/**
 * In-memory tracker for per-user last check timestamps.
 * This lets us track actual check times regardless of whether alerts were created.
 * Key: user ID, Value: timestamp (ms) of last LLM check
 */
const lastCheckTimestamps = new Map<number, number>();

export default {
  // AI Monitor — checks ALL users every 2 minutes
  // This is a lightweight "tick" that dispatches checks based on each user's interval setting.
  // The actual heavy LLM work only happens when enough time has passed since the last check.
  '*/2 * * * *': async ({ strapi }) => {
    try {
      const { runMonitoringCheck } = await import(
                `${__dirname}/../src/api/ai-monitor/services/ai-monitor.js`
            );
      const users = await strapi.db.query('plugin::users-permissions.user').findMany({
        where: {
          ai_monitor_enabled: true,
        },
      });

      const now = Date.now();

      for (const user of users) {
        const pairs = user.ai_monitor_pairs || [];
        if (pairs.length === 0) continue;

        // Use the user's configured interval (in minutes) from settings.
        // Default to 15 minutes if not set.
        const intervalMinutes = user.ai_monitor_interval || 15;
        const checkIntervalMs = intervalMinutes * 60 * 1000;

        // Track actual last check time in memory (not based on alert creation).
        // This prevents running heavy LLM calls more often than the user's configured interval.
        const lastCheckTime = lastCheckTimestamps.get(user.id) || 0;
        const timeSinceLastCheck = now - lastCheckTime;

        if (timeSinceLastCheck < checkIntervalMs) {
          // Not enough time has passed — skip this check cycle
          continue;
        }
        
        // Mark as checked BEFORE the async call to prevent overlapping checks
        lastCheckTimestamps.set(user.id, now);
        
        await runMonitoringCheck(strapi, user.id);
      }
    } catch (err) {
      console.error('[AI Monitor Cron] Error:', err.message);
    }
  },
};
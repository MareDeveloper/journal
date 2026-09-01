/**
 * backtest-candle service
 *
 * Storage helpers for the Backtest Candle cache (OHLCV).
 * Each candle is keyed by (user, epic, resolution, open_time).
 */

export default ({ strapi }: { strapi: any }) => ({
  /**
   * Find cached candles for a user/epic/resolution within a time range.
   * Covers from-timestamp inclusive.
   */
  async findRange(
    userId: number,
    epic: string,
    resolution: string,
    fromMs: number
  ): Promise<any[]> {
    const rows = await strapi.db.query('api::backtest-candle.backtest-candle').findMany({
      where: {
        user: userId,
        epic,
        resolution,
        open_time: { $gte: new Date(fromMs).toISOString() },
      },
      sort: { open_time: 'asc' },
      limit: 20000,
    });
    return rows || [];
  },

  /**
   * Count of cached candles for a user/epic/resolution (for progress reporting).
   */
  async countForEpic(userId: number, epic: string, resolution: string): Promise<number> {
    return await strapi.db.query('api::backtest-candle.backtest-candle').count({
      where: { user: userId, epic, resolution },
    });
  },

  /**
   * Upsert a batch of candles. Duplicates (same key) are skipped.
   * Used after a Capital.com fetch to persist history without refetching.
   */
  async upsertBatch(userId: number, epic: string, resolution: string, candles: any[]): Promise<number> {
    let inserted = 0;
    for (const c of candles) {
      if (!c.open_time || typeof c.open !== 'number' || typeof c.high !== 'number') continue;
      const existing = await strapi.db.query('api::backtest-candle.backtest-candle').findOne({
        where: {
          user: userId,
          epic,
          resolution,
          open_time: new Date(c.open_time).toISOString(),
        },
      });
      if (existing) continue;
      await strapi.db.query('api::backtest-candle.backtest-candle').create({
        data: {
          user: userId,
          epic,
          resolution,
          open_time: new Date(c.open_time).toISOString(),
          ohclv: {
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume ?? 0,
          },
        },
      });
      inserted++;
    }
    return inserted;
  },

  /**
   * Clear the cache for a user (e.g. reset / force refetch).
   */
  async clearForUser(userId: number): Promise<void> {
    await strapi.db.query('api::backtest-candle.backtest-candle').deleteMany({
      where: { user: userId },
    });
  },
});

/**
 * learned-pattern service
 *
 * Central persistence layer for the Learning Engine's memory:
 * winning setups (Playbook), anti-patterns, and trade rules.
 * These records are created by pattern-miner (from journal + backtests)
 * and consumed by memory-check.ts at every trade decision.
 */

export default ({ strapi }: { strapi: any }) => ({
  /**
   * List patterns for a user, optionally filtered by type/enabled.
   */
  async listPatterns(
    userId: number,
    opts: { patternType?: string; enabled?: boolean } = {}
  ): Promise<any[]> {
    const where: any = { user: userId };
    if (opts.patternType) where.pattern_type = opts.patternType;
    if (opts.enabled !== undefined) where.enabled = opts.enabled;

    const rows = await strapi.db.query('api::learned-pattern.learned-pattern').findMany({
      where,
      sort: { createdAt: 'desc' },
      limit: 500,
    });
    return rows || [];
  },

  /**
   * Get a single pattern by document id (or numeric id).
   */
  async getPattern(strapi: any, id: string | number): Promise<any | null> {
    return await strapi.db.query('api::learned-pattern.learned-pattern').findOne({
      where: { id },
    });
  },

  /**
   * Create a pattern for a user. Idempotent-ish: if an identical `title`
   * exists for the user, update its meta/conditions instead of duplicating.
   */
  async upsertPattern(
    userId: number,
    input: {
      pattern_type?: string;
      title: string;
      description?: string;
      category?: string;
      conditions?: any;
      meta?: any;
      source?: string;
      severity?: string;
      enabled?: boolean;
      actor?: string;
      status?: string; // 'pending' | 'approved' | 'rejected'
    }
  ): Promise<any> {
    const existing = await strapi.db.query('api::learned-pattern.learned-pattern').findOne({
      where: { user: userId, title: input.title },
    });

    // Default to 'approved' for journal-mined patterns and manual rules (these
    // come from confirmed history / user intent). Backtest candidates explicitly
    // pass 'pending' so the user reviews them before they can gate live entry.
    const defaultStatus = existing?.status || 'approved';

    const data: any = {
      ...(input.pattern_type ? { pattern_type: input.pattern_type } : {}),
      title: input.title,
      description: input.description ?? '',
      category: input.category ?? '',
      conditions: input.conditions ?? {},
      meta: input.meta ?? {},
      source: input.source ?? 'historical',
      severity: input.severity ?? 'warning',
      enabled: input.enabled ?? true,
      actor: input.actor ?? 'ai',
      status: input.status ?? defaultStatus,
    };

    if (existing) {
      const mergedMeta = { ...(existing.meta || {}), ...(input.meta || {}) };
      return await strapi.db.query('api::learned-pattern.learned-pattern').update({
        where: { id: existing.id },
        data: { ...data, meta: mergedMeta },
      });
    }

    return await strapi.db.query('api::learned-pattern.learned-pattern').create({
      data: { user: userId, ...data },
    });
  },

  /**
   * Update an existing pattern (e.g. enabled toggle, severity, meta refresh).
   */
  async updatePattern(id: string | number, data: any): Promise<any> {
    return await strapi.db.query('api::learned-pattern.learned-pattern').update({
      where: { id },
      data,
    });
  },

  /**
   * Delete a pattern.
   */
  async deletePattern(id: string | number): Promise<void> {
    await strapi.db.query('api::learned-pattern.learned-pattern').delete({
      where: { id },
    });
  },

  /**
   * Delete all patterns for a user (reset memory).
   */
  async deleteAllPatterns(userId: number): Promise<void> {
    await strapi.db.query('api::learned-pattern.learned-pattern').deleteMany({
      where: { user: userId },
    });
  },

  /**
   * Record that a pattern was triggered by a live setup (updates lastTriggeredAt).
   */
  async recordTrigger(id: string | number): Promise<void> {
    await strapi.db.query('api::learned-pattern.learned-pattern').update({
      where: { id },
      data: { lastTriggeredAt: new Date().toISOString() },
    });
  },
});


/**
 * AI ZONE SCOUT — API service
 *
 * Orkestrira generisanje nacrta za sve nadgledane parove, čuva ih u shadow režimu
 * (ništa se NE upisuje u trading plan) i meri da li feature ima vrednost:
 *   - accept rate (koliko nacrta trader prihvati),
 *   - ishod retesta zone u narednih 24h.
 *
 * Dizajn: generisanje je IDEMPOTENTNO po trading danu (07:00 UTC granica) — jedno
 * pritiskanje dugmeta generiše nacrte za sve parove, i ponovni poziv istog dana
 * vraća postojeće nacrte umesto da troši LLM pozive ponovo.
 */

import { getMarketContext } from '../../agent/services/market-data';
import {
  buildScoutFacts,
  generateStrategyDraft,
  tradingDayKey,
  isDraftExpired,
  nextUnlockAt,
  DRAFT_TTL_MS,
  DAILY_UNLOCK_HOUR_UTC,
} from '../../../services/zone-scout';
import {
  STYLE_ZONE_LOOKBACK,
  RETEST_WINDOW_MS,
  getMonitoredPairs,
  serializeDraft,
  summarizeFacts,
} from './helpers';

export default ({ strapi }: { strapi: any }) => ({
  /**
   * Generiše nacrte za sve nadgledane parove (jedan LLM poziv po paru).
   * Vraća kreirane + preskočene (jer već postoje za ovaj trading dan).
   */
  async generate(userId: number, environment: 'demo' | 'real', options: { force?: boolean } = {}) {
    const { getUserAiConfig } = await import('../../agent/services/agent.js');
    const config = await getUserAiConfig(strapi, userId);

    if (!config.apiKey) {
      throw new Error('AI API key not configured. Please set your API key in Settings.');
    }

    const pairConfigs = await getMonitoredPairs(strapi, userId);
    if (pairConfigs.length === 0) {
      return { drafts: [], skipped: [], errors: [], message: 'No monitored pairs configured.' };
    }

    const day = tradingDayKey();
    const results: any[] = [];
    const skipped: any[] = [];
    const errors: any[] = [];

    for (const pairConfig of pairConfigs) {
      const { pair, timeframe, description, existingStrategy, direction } = pairConfig;

      // Idempotencija: ako za ovaj trading dan već postoji važeći nacrt, ne troši LLM.
      if (!options.force) {
        const existing = await strapi.db.query('api::zone-scout.zone-scout-draft').findOne({
          where: { user: userId, pair, tradingDay: day },
          orderBy: { generatedAt: "desc" },
        });
        if (existing) {
          skipped.push({ pair, reason: 'already generated for this trading day', draftId: existing.id });
          continue;
        }
      }

      try {
        const context = await getMarketContext(
          strapi,
          userId,
          pair,
          (timeframe as '5m' | '15m' | '1H' | '4H' | '1D') || '15m',
          environment,
          undefined,
          STYLE_ZONE_LOOKBACK[pairConfig.style] || 100,
        );

        const facts = buildScoutFacts(context, pair, timeframe, STYLE_ZONE_LOOKBACK[pairConfig.style] || 100);

        const result = await generateStrategyDraft(config.apiKey, facts, {
          existingDescription: description,
          existingStrategy,
          preferredDirection: direction || null,
        });

        if (!result.ok || !result.draft) {
          // Nevalidan nacrt se ODBACUJE i BELEŽI — trader vidi "nema nacrta danas",
          // ali merenje zna da je LLM nešto predložio što nije prošlo validaciju.
          const rejected = await strapi.db.query('api::zone-scout.zone-scout-draft').create({
            data: {
              user: userId,
              pair,
              timeframe,
              bias: 'NO_SETUP',
              title: `${pair} — rejected draft`,
              summary: 'The AI draft did not pass node validation.',
              zones: [],
              status: 'rejected',
              validationProblems: result.problems,
              generatedAt: new Date(),
              expiresAt: new Date(Date.now() + DRAFT_TTL_MS),
              tradingDay: day,
              llmDurationMs: result.durationMs,
              marketSnapshot: summarizeFacts(facts),
            },
          });
          errors.push({ pair, problems: result.problems, draftId: rejected.id });
          continue;
        }

        const draft = result.draft;
        const row = await strapi.db.query('api::zone-scout.zone-scout-draft').create({
          data: {
            user: userId,
            pair,
            timeframe: draft.timeframe || timeframe,
            bias: draft.bias,
            title: draft.title,
            description: draft.description,
            descriptionSource: draft.descriptionSource || 'inherited',
            summary: draft.summary,
            confidence: draft.confidence ?? 50,
            riskRewardRatio: draft.riskRewardRatio ?? undefined,
            style: draft.style,
            trendMode: draft.trendMode || 'soft',
            avoidRangingMarket: draft.avoidRangingMarket === true,
            requireConfirmationCandle: draft.requireConfirmationCandle !== false,
            inactiveSessions: draft.inactiveSessions || [],
            invalidations: draft.invalidations || [],
            zones: draft.zones || [],
            gates: {
              trendMode: draft.trendMode,
              avoidRangingMarket: draft.avoidRangingMarket === true,
              requireConfirmationCandle: draft.requireConfirmationCandle !== false,
              inactiveSessions: draft.inactiveSessions || [],
            },
            marketSnapshot: summarizeFacts(facts),
            generatedAt: new Date(draft.generatedAt),
            expiresAt: new Date(draft.expiresAt),
            tradingDay: day,
            status: 'pending',
            validationProblems: result.problems,
            llmDurationMs: result.durationMs,
          },
        });

        results.push(serializeDraft(row, facts));
      } catch (error: any) {
        errors.push({ pair, problems: [error?.message || 'unknown error'] });
        strapi.log.warn(`[ZoneScout] ${pair} generation failed: ${error?.message}`);
      }
    }

    // Notifikacija: pošalji socket event tek kad ima bar jedan upotrebljiv nacrt.
    // (Shadow režim: ovo samo obaveštava — ne aktivira ništa.)
    if (results.length > 0) {
      emitScoutNotification(strapi, userId, results);
    }

    return { drafts: results, skipped, errors };
  },


  /** Vraća nacrte za tekući trading dan (i opciono istoriju za merenje). */
  async list(userId: number, options: { includeHistory?: boolean; limit?: number } = {}) {
    const day = tradingDayKey();
    const limit = Math.min(Math.max(options.limit || 50, 1), 200);

    const where: Record<string, any> = { user: userId };
    if (!options.includeHistory) {
      where.tradingDay = day;
    }

    const rows = await strapi.db.query('api::zone-scout.zone-scout-draft').findMany({
      where,
      orderBy: { generatedAt: "desc" },
      limit,
    });

    return {
      tradingDay: day,
      drafts: rows.map((row: any) => serializeDraft(row)),
    };
  },

  /**
   * Accept / Discard.
   *
   * U SHADOW REŽIMU ovo NE piše strategiju u trading plan — samo beleži odluku
   * (to je jedini način da izmerimo accept rate pre nego što pustimo upis).
   */
  async decide(userId: number, draftId: number, decision: 'accept' | 'discard') {
    const row = await strapi.db.query('api::zone-scout.zone-scout-draft').findOne({
      where: { id: draftId, user: userId },
    });

    if (!row) {
      throw new Error('Draft not found');
    }
    if (row.status === 'rejected') {
      throw new Error('This draft was rejected by validation and cannot be decided.');
    }
    if (row.status !== 'pending') {
      throw new Error(`Draft already ${row.status}.`);
    }
    if (isDraftExpired(row.generatedAt)) {
      // Stale zone se NE smeju prihvatiti kasnije — nacrt je bio za tadašnje tržište.
      await strapi.db.query('api::zone-scout.zone-scout-draft').update({
        where: { id: draftId },
        data: { status: 'expired' },
      });
      throw new Error('Draft expired — zones are stale and cannot be accepted.');
    }

    const updated = await strapi.db.query('api::zone-scout.zone-scout-draft').update({
      where: { id: draftId },
      data: {
        status: decision === 'accept' ? 'accepted' : 'discarded',
        decidedAt: new Date(),
      },
    });

    return {
      draft: serializeDraft(updated),
      // Eksplicitno: shadow režim = ništa se ne upisuje u plan.
      shadow: true,
      wroteToPlan: false,
    };
  },

  /** Da li je dugme otključano + koliko nacrta čeka odluku. */
  async status(userId: number) {
    const day = tradingDayKey();
    const rows = await strapi.db.query('api::zone-scout.zone-scout-draft').findMany({
      where: { user: userId, tradingDay: day },
      orderBy: { generatedAt: "desc" },
    });

    const pending = rows.filter((r: any) => r.status === 'pending' && !isDraftExpired(r.generatedAt));
    const now = new Date();
    const unlocked = now.getUTCHours() >= DAILY_UNLOCK_HOUR_UTC;

    // Broj nadgledanih parova dolazi iz trading plana; ako taj deo padne, status i
    // dalje mora da radi (dugme ne sme da bude blokirano zbog statistike).
    let pairsMonitored = 0;
    try {
      pairsMonitored = (await getMonitoredPairs(strapi, userId)).length;
    } catch (error: any) {
      strapi.log.warn(`[ZoneScout] getMonitoredPairs failed: ${error?.message}`);
    }

    return {
      tradingDay: day,
      unlocked,
      nextUnlockAt: nextUnlockAt(now),
      hasDraftsToday: rows.length > 0,
      pendingCount: pending.length,
      expiresAt: pending.length > 0 ? pending[0].expiresAt : null,
      pairsMonitored,
      shadowMode: true,
    };
  },

  /**
   * MERENJE: accept rate + ishod retesta zone.
   * Ovo je jedini izlaz shadow faze — ako brojevi ne pokažu vrednost, ne puštamo upis.
   */
  async stats(userId: number, days: number = 7) {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const rows = await strapi.db.query('api::zone-scout.zone-scout-draft').findMany({
      where: { user: userId, generatedAt: { $gte: since } },
      orderBy: { generatedAt: "desc" },
    });

    const total = rows.length;
    const accepted = rows.filter((r: any) => r.status === 'accepted').length;
    const discarded = rows.filter((r: any) => r.status === 'discarded').length;
    const expired = rows.filter((r: any) => r.status === 'expired').length;
    const rejected = rows.filter((r: any) => r.status === 'rejected').length;
    const decided = accepted + discarded;

    const retested = rows.filter((r: any) => r.retestOutcome === 'retested_held' || r.retestOutcome === 'retested_failed');
    const held = rows.filter((r: any) => r.retestOutcome === 'retested_held').length;

    return {
      windowDays: days,
      total,
      accepted,
      discarded,
      expired,
      rejected,
      decided,
      acceptRate: decided > 0 ? Math.round((accepted / decided) * 1000) / 10 : null,
      retestChecked: retested.length,
      retestHeldRate: retested.length > 0 ? Math.round((held / retested.length) * 1000) / 10 : null,
      shadowMode: true,
    };
  },

  /**
   * MERENJE: proverava da li je cena vratila u zonu unutar 24h od generisanja.
   *
   * Bez ovoga accept rate ništa ne znači — moramo znati da li su zone koje je AI
   * predložio uopšte bile posećene i da li su držale. Poziva se ručno (ili cron-om).
   */
  async checkRetests(userId: number, environment: 'demo' | 'real' = 'demo') {
    const since = new Date(Date.now() - RETEST_WINDOW_MS);
    const rows = await strapi.db.query('api::zone-scout.zone-scout-draft').findMany({
      where: {
        user: userId,
        status: { $in: ['accepted', 'discarded', 'expired'] },
        generatedAt: { $lte: since },
      },
      orderBy: { generatedAt: "desc" },
      limit: 50,
    });

    const checked: any[] = [];
    const errors: any[] = [];

    for (const row of rows) {
      if (row.retestOutcome && row.retestOutcome !== 'pending') continue;
      const zones: any[] = Array.isArray(row.zones) ? row.zones : [];
      if (zones.length === 0) continue; // NO_SETUP / rejected — nema šta da se retestira

      try {
        // Cene od generisanja do sada — da vidimo da li je cena ušla u zonu.
        const { getHistoricalCandlesForPeriod } = await import('../../agent/services/market-data.js');
        const from = new Date(row.generatedAt).toISOString().slice(0, 10);
        const to = new Date().toISOString().slice(0, 10);
        const { candles } = await getHistoricalCandlesForPeriod(strapi, userId, row.pair, from, to, environment);

        if (!Array.isArray(candles) || candles.length === 0) {
          errors.push({ pair: row.pair, draftId: row.id, reason: 'no candles returned' });
          continue;
        }

        const zone = zones[0];
        const lo = Math.min(zone.min, zone.max);
        const hi = Math.max(zone.min, zone.max);

        const touched = candles.find((c: any) => c.low <= hi && c.high >= lo);
        let outcome: 'not_retested' | 'retested_held' | 'retested_failed' = 'not_retested';

        if (touched) {
          // "Held" = cena je ušla u zonu ali je zatvorila NA PRAVOJ strani zone
          // (BUY: close iznad donje granice; SELL: close ispod gornje).
          const held = row.bias === 'BUY'
            ? touched.close >= lo
            : touched.close <= hi;
          outcome = held ? 'retested_held' : 'retested_failed';
        }

        const updated = await strapi.db.query('api::zone-scout.zone-scout-draft').update({
          where: { id: row.id },
          data: {
            retestOutcome: outcome,
            retestCheckedAt: new Date(),
            actualEntryPrice: touched ? touched.close : null,
            retestNotes: touched
              ? `Price touched ${lo.toFixed(5)}-${hi.toFixed(5)} and closed at ${touched.close.toFixed(5)}.`
              : 'Price never returned to the zone within the measurement window.',
          },
        });

        checked.push({ draftId: row.id, pair: row.pair, outcome: updated.retestOutcome });
      } catch (error: any) {
        errors.push({ pair: row.pair, draftId: row.id, reason: error?.message || 'unknown error' });
      }
    }

    return { checked, errors, shadowMode: true };
  },
});

/**
 * Šalje socket notifikaciju korisniku da su nacrti spremni za pregled.
 *
 * Isti mehanizam kao price-engine/auto-trader (user room + global fallback),
 * tako da frontend već ima socket listener koji ovo može da primi.
 */
function emitScoutNotification(strapi: any, userId: number, drafts: any[]): void {
  try {
    const io = (strapi as any).io;
    if (!io) return;

    const payload = {
      userId,
      type: 'zone_scout_drafts_ready',
      count: drafts.length,
      pairs: drafts.map(d => d.pair),
      // NO_SETUP je legitiman ishod, ali nije "setup za čekanje" — prebroj odvojeno.
      actionableCount: drafts.filter(d => d.bias !== 'NO_SETUP').length,
      createdAt: new Date().toISOString(),
      message: `${drafts.length} AI Zone Scout draft${drafts.length === 1 ? '' : 's'} ready for review.`,
    };

    io.to(`user:${userId}`).emit('zone_scout_drafts_ready', payload);
    io.emit('zone_scout_drafts_ready', payload);

    strapi.log.info(`[ZoneScout] Notified user ${userId}: ${payload.count} draft(s).`);
  } catch (error: any) {
    strapi.log.warn(`[ZoneScout] Notification failed: ${error?.message}`);
  }
}

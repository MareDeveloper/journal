import { getUserAiConfig, callLLM } from '../../agent/services/agent';
import { normalizeInactiveSessions } from '../../../services/trading-sessions';
import { resolveTradingEnvironment } from '../../../services/trading-environment';

/**
 * Helper: validira da li strategija ima validne zone.
 */
function validateStrategyZones(strategies: any[]): string[] {
  const errors: string[] = [];
  if (!Array.isArray(strategies)) return errors;

  for (const s of strategies) {
    if (!s || s.active === false) continue;

    // Validate zones array (new format) or fallback to old entryZoneMin/Max
    if (s.zones !== undefined) {
      if (!Array.isArray(s.zones)) {
        errors.push(`Strategy "${s.title || 'untitled'}": zones must be an array`);
        continue;
      }
      if (s.zones.length === 0) {
        errors.push(`Strategy "${s.title || 'untitled'}": zones cannot be an empty array. Remove the zones field if you don't want zones.`);
        continue;
      }
      for (let zi = 0; zi < s.zones.length; zi++) {
        const z = s.zones[zi];
        if (!z || typeof z.min !== 'number' || typeof z.max !== 'number') {
          errors.push(`Strategy "${s.title || 'untitled'}": zone ${zi + 1} must have min and max (numbers)`);
        }
      }
    } else if (s.entryZoneMin !== undefined || s.entryZoneMax !== undefined) {
      // Old format backward compat
      if (s.entryZoneMin === undefined || s.entryZoneMax === undefined) {
        errors.push(`Strategy "${s.title || 'untitled'}": you must provide both entryZoneMin and entryZoneMax`);
        continue;
      }
      if (typeof s.entryZoneMin !== 'number' || typeof s.entryZoneMax !== 'number') {
        errors.push(`Strategy "${s.title || 'untitled'}": entryZoneMin and entryZoneMax must be numbers`);
        continue;
      }
    }

    // Validate pairs — allow any pairs the user added in Settings
    if (s.pairs && Array.isArray(s.pairs)) {
      for (const pair of s.pairs) {
        if (typeof pair !== 'string' || !pair.trim()) {
          errors.push(`Strategy "${s.title || 'untitled'}": pair must be a string`);
        }
      }
    }

    // Validiraj timeframe — samo proveri da li je poznat format
    if (s.timeframe) {
      const validTimeframes = ['5m', '15m', '1H', '4H', '1D'];
      if (!validTimeframes.includes(s.timeframe)) {
        errors.push(`Strategy "${s.title || 'untitled'}": invalid timeframe "${s.timeframe}". Supported: ${validTimeframes.join(', ')}`);
      }
    }


    // Validiraj riskPercent
    if (s.riskPercent !== undefined) {
      if (typeof s.riskPercent !== 'number' || s.riskPercent <= 0 || s.riskPercent > 100) {
        errors.push(`Strategy "${s.title || 'untitled'}": riskPercent must be a number between 0.1 and 100`);
      }
    }

    // Validiraj partialTpEnabled — boolean toggle, default true
    if (s.partialTpEnabled !== undefined && typeof s.partialTpEnabled !== 'boolean') {
      errors.push(`Strategy "${s.title || 'untitled'}": partialTpEnabled must be a boolean (true/false)`);
    }
  }

  return errors;
}

/**
 * Helper: Osveži zone u Price Engine-u nakon promene trading plana.
 */
async function refreshZonesAfterSave(strapi: any, userId: number): Promise<void> {
  try {
    const priceEngine = (strapi as any).priceEngine;
    if (priceEngine && typeof priceEngine.refreshUserZones === 'function') {
      await priceEngine.refreshUserZones(strapi, userId);
      strapi.log.info(`[TradingPlan] Refreshed active zones for user ${userId}`);
    }
  } catch (err: any) {
    strapi.log.warn(`[TradingPlan] Could not refresh zones for user ${userId}: ${err.message}`);
  }

  // The realtime webSocket must follow the active trading environment. Capital.com
  // allows one session per API key, so a single re-pointed feed serves whichever
  // account is active — keep it in sync whenever the plan (and thus env) changes.
  try {
    const { reconfigureCapitalStream } = require('../../../services/capital-stream');
    await reconfigureCapitalStream(strapi);
  } catch (err: any) {
    strapi.log.warn(`[TradingPlan] Could not re-point Capital stream: ${err.message}`);
  }
}

export default {
  /**
   * GET /api/trading-plan/mine
   * Returns the current user's trading plan
   */
  async getMine(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId }
      });

      if (!dbUser) {
        return ctx.notFound('User not found');
      }

      // Return the trading_plan JSON or default empty structure
      return {
        data: dbUser.trading_plan || {
          checklistItems: [],
          tags: [],
          strategies: [],
        },
      };
    } catch (error) {
      strapi.log.error('Failed to get trading plan:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * PUT /api/trading-plan/mine
   * Saves the current user's trading plan
   * Body: { checklistItems?, tags?, strategies? }
   */
  async saveMine(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { checklistItems, tags, strategies } = ctx.request.body;

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      // ============================================
      // VALIDACIJA ZONA PRE ČUVANJA
      // ============================================
      if (strategies) {
        const validationErrors = validateStrategyZones(strategies);
        if (validationErrors.length > 0) {
          return ctx.badRequest({
            message: 'Strategy validation errors',
            errors: validationErrors,
          });
        }
      }

      // Normalizuj `inactiveSessions` na svakoj strategiji PRE upisa:
      //  - odbaci nepoznate id-jeve (sesija je preimenovana/uklonjena),
      //  - deduplikuj i trim-uj,
      //  - nepoznat/nevalidan tip pretvori u [] umesto da ostane u JSON koloni.
      // Trading plan je `json` kolona, pa nema schema-level zaštite — bez ovoga
      // bi nevalidna vrednost tiho stigla do runtime gate-a.
      const sanitizedStrategies = Array.isArray(strategies)
        ? strategies.map((s: any) => {
            if (!s || typeof s !== 'object') return s;
            const had = s.inactiveSessions;
            const normalized = normalizeInactiveSessions(had);
            if (had === undefined && normalized.length === 0) return s;
            // Zadrži polje samo kada ima smisla (izbegavamo `inactiveSessions: []`
            // šum u svakoj strategiji).
            return normalized.length > 0
              ? { ...s, inactiveSessions: normalized }
              : (({ inactiveSessions, ...rest }: any) => rest)(s);
          })
        : strategies;

      // Get existing plan and merge
      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId }
      });

      const existingPlan = dbUser?.trading_plan || {
        checklistItems: [],
        tags: [],
        strategies: [],
      };

      const updatedPlan = {
        checklistItems: checklistItems !== undefined ? checklistItems : existingPlan.checklistItems,
        tags: tags !== undefined ? tags : existingPlan.tags,
        strategies: sanitizedStrategies !== undefined ? sanitizedStrategies : existingPlan.strategies,
      };

      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { trading_plan: updatedPlan },
      });

      // ============================================
      // OSVEŽI ZONE U PRICE ENGINE-U (fire-and-forget)
      // ============================================
      refreshZonesAfterSave(strapi, numericId).catch((err: any) => {
        strapi.log.warn(`[TradingPlan] Background zone refresh failed: ${err.message}`);
      });

      // ============================================
      // OSVEŽI AUTO-TRADER KONFIGURACIJE (fire-and-forget)
      // ============================================
      try {
        const { getAutoTrader } = require('../../../services/auto-trader');
        const autoTrader = getAutoTrader();
        if (autoTrader) {
          autoTrader.refresh().catch((err: any) => {
            strapi.log.warn(`[TradingPlan] Auto-Trader refresh failed: ${err.message}`);
          });
        }
      } catch {
        // auto-trader service nije dostupan
      }

      return {
        ok: true,
        message: 'Trading plan saved successfully',
        data: updatedPlan,
      };
    } catch (error) {
      strapi.log.error('Failed to save trading plan:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /api/trading-plan/analyze
   * Sends the user's trading plan to AI for analysis and suggestions
   */
  async analyze(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId }
      });

      const plan = dbUser?.trading_plan || {
        checklistItems: [],
        tags: [],
        strategies: [],
      };

      // Get AI config (uses global fallback for non-owner users)
      const aiConfig = await getUserAiConfig(strapi, numericId);

      if (!aiConfig.apiKey) {
        return ctx.badRequest('AI API key not configured. Please ask the app owner to set it up in Settings.');
      }

      // Build the prompt with the user's plan data
      const checklistText = plan.checklistItems?.length
        ? plan.checklistItems.map((item, i) => `  ${i + 1}. "${item.text}"${item.checked ? ' [✓ done]' : ' [ ] pending'}`).join('\n')
        : '  (none defined)';

      const tagsText = plan.tags?.length
        ? plan.tags.map(t => `  - ${t.name || t}`).join('\n')
        : '  (none defined)';

      const strategiesText = plan.strategies?.length
        ? plan.strategies.map((s, i) => {
            let text = `  ${i + 1}. "${s.title || 'Untitled'}"`;
            if (s.description) text += `\n     Description: ${s.description}`;
            if (s.pairs && s.pairs.length) text += `\n     Pairs: ${s.pairs.join(', ')}`;
            // Handle zones (new format) and fallback to old entryZoneMin/Max
            const zones = s.zones && s.zones.length > 0
              ? s.zones
              : (s.entryZoneMin !== undefined ? [{ min: s.entryZoneMin, max: s.entryZoneMax }] : []);
            if (zones.length > 0) {
              text += `\n     Entry Zones:`;
              zones.forEach((z, zi) => {
                const dir = z.min < z.max ? 'BUY' : 'SELL';
                text += `\n       Zone ${zi + 1} (${dir}): ${z.min} - ${z.max}`;
              });
            }
            if (s.timeframe) text += `\n     Timeframe: ${s.timeframe}`;
            if (s.riskPercent) text += `\n     Risk: ${s.riskPercent}%`;
            if (s.autoExecute !== undefined) text += `\n     Auto-execute: ${s.autoExecute ? 'YES' : 'NO'}`;
            if (s.tagIds?.length && plan.tags?.length) {
              const tagNames = s.tagIds
                .map(id => plan.tags.find(t => (t.id === id || t.name === id)))
                .filter(Boolean)
                .map(t => t.name || t);
              if (tagNames.length) text += `\n     Tags: ${tagNames.join(', ')}`;
            }
            return text;
          }).join('\n')
        : '  (none defined)';

      const prompt = `You are an expert trading coach. Analyze this trader's trading plan and provide constructive suggestions for improvement.

## TRADING PLAN

### Pre-trade Checklist
${checklistText}

### Strategy Tags
${tagsText}

### Strategies & Rules
${strategiesText}

## INSTRUCTIONS
Analyze the plan and provide feedback in the following JSON format (no markdown, just JSON):
{
  "overallAssessment": "Brief overall assessment of the plan (1-2 sentences)",
  "strengths": ["List 1-3 strengths of this plan"],
  "weaknesses": ["List 1-3 areas for improvement"],
  "checklistSuggestions": ["Suggestions for improving the pre-trade checklist"],
  "strategySuggestions": ["Suggestions for improving strategies or rules"],
  "missingElements": ["Any important elements that are missing from the plan"],
  "score": 85
}

The score should be a number from 0-100 indicating the plan's completeness and quality. Be honest and constructive.`;

      // Call the LLM
      const systemPrompt = 'You are an expert trading coach. Respond only with valid JSON.';
      const rawResponse = await callLLM(aiConfig, systemPrompt, prompt);

      // Parse the JSON response
      let jsonStr = rawResponse.trim();
      const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (jsonMatch) jsonStr = jsonMatch[1].trim();

      const firstBrace = jsonStr.indexOf('{');
      const lastBrace = jsonStr.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1) {
        jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
      }

      let analysis;
      try {
        analysis = JSON.parse(jsonStr);
      } catch (e) {
        analysis = {
          overallAssessment: 'Analysis completed, but could not parse structured feedback.',
          strengths: [],
          weaknesses: [],
          checklistSuggestions: [],
          strategySuggestions: [],
          missingElements: [],
          score: 0,
          rawResponse: rawResponse.substring(0, 500),
        };
      }

      return { data: analysis };
    } catch (error) {
      strapi.log.error('Failed to analyze trading plan:', error);
      return ctx.internalServerError(error.message || 'AI analysis failed');
    }
  },

  /**
   * POST /api/trading-plan/validate-zones
   * Manually triggers AI zone validation for all strategies.
   * Body: { strategyId?: string } — optional, validates all if omitted
   */
  async validateZones(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { strategyId } = ctx.request.body || {};

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      // Dohvati Price Engine instancu
      const priceEngine = (strapi as any).priceEngine;
      if (!priceEngine || typeof priceEngine.runZoneValidation !== 'function') {
        return ctx.badRequest('Price Engine not initialized or zone validation not available');
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId }
      });

      if (!dbUser?.trading_plan?.strategies) {
        return ctx.badRequest('No strategies found in your trading plan. Add a strategy with entry zones first.');
      }

      // Parsiraj zone da dobijemo ActiveZone objekte
      const { parseTradingPlan } = await import('../../../services/zone-parser.js');
      const accountType = resolveTradingEnvironment(dbUser);
      const parsed = parseTradingPlan(dbUser, dbUser.trading_plan, accountType as 'demo' | 'real');

      // Zonska upozorenja (strategija bez zona / zona izvučena iz opisa) — vidljiva u logu
      // da korisnik zna zašto neka strategija nije pod monitoringom Price Engine-a.
      for (const warning of parsed.warnings || []) {
        strapi.log.warn(`[TradingPlan] 🟡 ${warning}`);
      }

      if (parsed.zones.length === 0) {
        // Check if strategies exist but are all inactive or have no zones
        const activeStrategies = dbUser.trading_plan.strategies.filter((s: any) => s.active !== false);
        if (activeStrategies.length === 0) {
          return ctx.badRequest('All your strategies are inactive. Activate at least one strategy with entry zones to validate.');
        }
        return ctx.badRequest('No valid entry zones found to validate. Add entry zones to your active strategies first.');
      }

      // Filtriraj po strategyId ako je prosleđen
      const strategies = dbUser.trading_plan.strategies.filter((s: any) => {
        if (strategyId) return s.id === strategyId;
        return true;
      });

      if (strategies.length === 0) {
        return ctx.badRequest('No matching strategies found for the given strategy ID.');
      }

      // Pokreni validaciju (ručno pokretanje — manualTrigger = true)
      const validationPromise = priceEngine.runZoneValidation(
        strapi,
        numericId,
        dbUser,
        parsed.zones,
        dbUser.trading_plan.strategies,
        true // manualTrigger — skip 6h cache, koristi 1h umesto toga
      );

      // Čekamo do 120 sekundi za rezultat (LLM poziv može trajati 30-60s)
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Validation timed out')), 120000)
      );

      let result: any;
      try {
        result = await Promise.race([validationPromise, timeoutPromise]);
      } catch (timeoutError: any) {
        // Timeout nastupio — LLM je možda još uvek u procesu, ali zone su verovatno već sačuvane u bazi.
        // Vraćamo delimičan uspeh umesto error-a, frontend će prikazati info poruku.
        strapi.log.warn(`[TradingPlan] Zone validation timed out (120s) for user ${numericId}, but may still complete in background.`);

        // Pokušaj da dobavimo ažurirane strategije iz baze (ako je LLM već sačuvao)
        const partiallyUpdatedUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: numericId }
        });

        return {
          ok: true,
          message: '⏳ Validation is still processing. The results will appear shortly — please refresh the page in a moment.',
          data: {
            strategies: partiallyUpdatedUser?.trading_plan?.strategies || [],
          },
        };
      }

      // Vrati ažuriranu strategiju nakon validacije
      const updatedUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId }
      });

      // ============================================
      // OSVEŽI ZONE U PRICE ENGINE-U (fire-and-forget)
      // ============================================
      // LLM je možda ažurirao zone u bazi (autoUpdateZones)
      // ili dodao aiZoneAnalysis. Bez ovoga, PriceEngine
      // ne zna za nove zone i ne prati ih na WebSocket-u.
      // Radi se fire-and-forget da ne blokiramo HTTP response
      // i da izbegnemo WebSocket reconnect delay koji bi mogao
      // da izazove timeout na front-endu.
      refreshZonesAfterSave(strapi, numericId).catch((err: any) => {
        strapi.log.warn(`[TradingPlan] Zone refresh after validation failed: ${err.message}`);
      });

      // Sastavi poruku na osnovu toga šta je urađeno
      let message: string;
      if (result.analyzed > 0 && result.skipped === 0) {
        message = `✅ Zone validation completed for ${result.analyzed} strateg${result.analyzed === 1 ? 'y' : 'ies'}.`;
      } else if (result.analyzed > 0 && result.skipped > 0) {
        message = `✅ ${result.analyzed} strateg${result.analyzed === 1 ? 'y' : 'ies'} validated, ${result.skipped} skipped (validated less than 1h ago).`;
      } else if (result.analyzed === 0 && result.skipped > 0) {
        // Pronađi najmanje preostalo vreme za bilo koju strategiju
        let minRemaining = 60;
        for (const s of dbUser.trading_plan.strategies) {
          if (s.aiZoneAnalysis?.lastAnalyzed) {
            const diff = Date.now() - s.aiZoneAnalysis.lastAnalyzed;
            const remaining = Math.ceil((60 * 60 * 1000 - diff) / 60000);
            if (remaining > 0 && remaining < minRemaining) {
              minRemaining = remaining;
            }
          }
        }
        return ctx.badRequest(`⚠️ All strategies were validated recently. Please wait ${minRemaining} minute(s) before validating again.`);
      } else {
        message = 'Zone validation completed.';
      }

      return {
        ok: true,
        message,
        data: {
          strategies: updatedUser?.trading_plan?.strategies || [],
        },
      };
    } catch (error: any) {
      strapi.log.error('Failed to validate zones:', error);
      return ctx.internalServerError(error.message || 'Zone validation failed');
    }
  },
};

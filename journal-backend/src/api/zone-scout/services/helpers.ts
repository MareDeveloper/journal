/**
 * AI ZONE SCOUT — helpers
 *
 * Čitanje nadgledanih parova iz traderovog plana + serijalizacija i merenje.
 * Ovde se NIKAD ne piše u trading plan — shadow režim.
 */

import { isDraftExpired } from '../../../services/zone-scout';

/** Koliko sveća unazad se koristi za građenje S/D zona, po stilu (parity sa agent.ts). */
export const STYLE_ZONE_LOOKBACK: Record<string, number> = {
  swing: 60,
  day_trading: 100,
  scalping: 48,
  's_and_r': 100,
  's_and_d': 100,
  combined: 100,
};

/** Trajanje retest prozora — da li je cena vratila u zonu u naredna 24h. */
export const RETEST_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface MonitoredPairConfig {
  pair: string;
  timeframe: string;
  /** Traderov opis procesa (režim A nasleđivanja) */
  description: string;
  style: string;
  /** Smer ako ga je trader već odabrao na strategiji */
  direction?: 'BUY' | 'SELL';
  /** Postojeća strategija za kontekst */
  existingStrategy: { title?: string; timeframe?: string; zones?: number; riskRewardRatio?: number } | null;
}

/**
 * Skuplja parove koje trader nadgleda — iz aktivnih strategija trading plana.
 * Deduplikuje po paru (jedan nacrt po paru po danu), čuva prvi opaženi opis/stil.
 */
export async function getMonitoredPairs(strapi: any, userId: number): Promise<MonitoredPairConfig[]> {
  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId },
  });

  const strategies: any[] = Array.isArray(dbUser?.trading_plan?.strategies)
    ? dbUser.trading_plan.strategies
    : [];

  // Aktivne strategije nose parove koje trader zaista prati.
  const relevant = strategies.filter(s => s && s.active !== false && Array.isArray(s.pairs));

  const byPair = new Map<string, MonitoredPairConfig>();

  for (const strategy of relevant) {
    for (const rawPair of strategy.pairs) {
      const pair = String(rawPair || '').trim();
      if (!pair || byPair.has(pair)) continue;

      byPair.set(pair, {
        pair,
        timeframe: strategy.timeframe || '15m',
        description: String(strategy.description || '').trim(),
        style: String(strategy.style || 'day_trading').toLowerCase(),
        existingStrategy: {
          title: strategy.title,
          timeframe: strategy.timeframe,
          zones: Array.isArray(strategy.zones) ? strategy.zones.length : 0,
          riskRewardRatio: strategy.riskRewardRatio,
        },
      });
    }
  }

  return Array.from(byPair.values());
}

/** Kompaktan snapshot činjenica — dokaz ZAŠTO je nacrt predložen (za merenje i dijagnostiku). */
export function summarizeFacts(facts: any): Record<string, any> {
  return {
    price: facts.price,
    trend: facts.trend,
    higherTrend: facts.higherTrend,
    higherTimeframe: facts.higherTimeframe,
    ema20: facts.ema20,
    ema50: facts.ema50,
    vwap: facts.vwap,
    rsi14: facts.rsi14,
    atr: facts.atr,
    atrPercent: facts.atrPercent,
    volatility: facts.volatility,
    supplyZones: facts.supplyZones,
    demandZones: facts.demandZones,
    supportLevels: facts.supportLevels,
    resistanceLevels: facts.resistanceLevels,
  };
}

/** Serijalizacija reda za frontend (bez internih polja). */
export function serializeDraft(row: any, facts?: any): Record<string, any> {
  return {
    id: row.id,
    pair: row.pair,
    timeframe: row.timeframe,
    bias: row.bias,
    title: row.title,
    description: row.description,
    descriptionSource: row.descriptionSource,
    summary: row.summary,
    confidence: row.confidence,
    riskRewardRatio: row.riskRewardRatio,
    style: row.style,
    gates: row.gates || {},
    invalidations: row.invalidations || [],
    zones: row.zones || [],
    marketSnapshot: facts ? summarizeFacts(facts) : row.marketSnapshot,
    generatedAt: row.generatedAt,
    expiresAt: row.expiresAt,
    tradingDay: row.tradingDay,
    status: row.status,
    expired: isDraftExpired(row.generatedAt),
    decidedAt: row.decidedAt,
    retestOutcome: row.retestOutcome,
    validationProblems: row.validationProblems || [],
  };
}

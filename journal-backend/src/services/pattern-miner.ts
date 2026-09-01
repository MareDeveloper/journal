/**
 * Pattern Miner
 *
 * Distills real journal trade history into `learned-pattern` records:
 *   - winning setups (Playbook): named strategies / conditions with positive expectancy
 *   - anti-patterns: recurring losing mistakes or negative-expectancy setups
 *
 * Consumed by learning-engine.ts refreshPlaybookMemory(). The inputs are the
 * user's closed trades (with strategy_name, profit_loss, r_multiple, losses,
 * lessons_learned, mistakes, tags) plus their trading plan.
 */

interface TradeLike {
  id?: number;
  strategy_name?: string | null;
  profit_loss?: number;
  r_multiple?: number;
  tags?: string[] | null;
  mistakes?: string | null;
  lessons_learned?: string | null;
  instrument_name?: string;
  direction?: string;
  close_reason?: string;
}

export interface MiningResult {
  winningSetups: any[];
  antiPatterns: any[];
  rules?: any[];
}

const MIN_SAMPLES_FOR_WINNER = 4;
const MIN_WIN_RATE_FOR_WINNER = 0.6;
const MIN_AVG_R_FOR_WINNER = 1.2;
const MIN_SAMPLES_FOR_ANTI = 3;
const MAX_WIN_RATE_FOR_ANTI = 0.35;

/**
 * Mine closed trades into structured patterns.
 */
export function minePatternsFromTrades(trades: TradeLike[]): MiningResult {
  const byStrategy = new Map<string, TradeLike[]>();
  const mistakeCounts = new Map<string, number>();
  const mistakePnl = new Map<string, number>();

  for (const t of trades) {
    // Group by strategy name
    const key = (t.strategy_name || 'Unknown').trim();
    if (!byStrategy.has(key)) byStrategy.set(key, []);
    byStrategy.get(key)!.push(t);

    // Recurring mistakes (comma-separated from AI review / journal)
    if (t.mistakes && t.mistakes.trim() && t.mistakes.trim() !== 'No significant mistakes.') {
      const parts = t.mistakes
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);
      for (const part of parts) {
        mistakeCounts.set(part, (mistakeCounts.get(part) || 0) + 1);
        mistakePnl.set(part, (mistakePnl.get(part) || 0) + (t.profit_loss || 0));
      }
    }
  }

  const winningSetups: any[] = [];
  const antiPatterns: any[] = [];

  // Strategy-level winning setups
  for (const [name, sample] of byStrategy.entries()) {
    if (name === 'Unknown' || name === 'Not specified') continue;
    if (sample.length < MIN_SAMPLES_FOR_WINNER) continue;

    const wins = sample.filter((t) => (t.profit_loss || 0) > 0).length;
    const winRate = wins / sample.length;
    const avgR =
      sample.reduce((sum, t) => sum + (t.r_multiple ||  0), 0) / sample.length;
    const totalPnl = sample.reduce((sum, t) => sum + (t.profit_loss || 0), 0);

    if (winRate >= MIN_WIN_RATE_FOR_WINNER && avgR >= MIN_AVG_R_FOR_WINNER) {
      winningSetups.push({
        title: `Winning strategy: ${name}`,
        patternType: 'winning_setup',
        category: 'strategy',
        description: `Your "${name}" strategy shows a positive expectancy over ${sample.length} journaled trades.`,
        conditions: { strategyName: name },
        meta: {
          source: 'historical',
          count: sample.length,
          winRate,
          avgR,
          totalPnl,
          lastFive: sample.slice(-5).map((t) => t.profit_loss || 0),
        },
      });
    } else if (sample.length >= MIN_SAMPLES_FOR_ANTI && winRate <= MAX_WIN_RATE_FOR_ANTI) {
      antiPatterns.push({
        title: `Losing setup: ${name}`,
        patternType: 'anti_pattern',
        category: 'strategy',
        description: `Your "${name}" strategy has a ${(winRate * 100).toFixed(0)}% win rate over ${sample.length} trades — below your profitable threshold.`,
        conditions: { strategyName: name },
        severity: 'warning',
        meta: {
          source: 'historical',
          count: sample.length,
          winRate,
          avgR,
          totalPnl,
        },
      });
    }
  }

  // Recurring mistakes → anti-patterns
  for (const [mistake, count] of mistakeCounts.entries()) {
    if (count >= MIN_SAMPLES_FOR_ANTI) {
      const avgPnl = (mistakePnl.get(mistake) || 0) / count;
      antiPatterns.push({
        title: `Recurring mistake: ${mistake}`,
        patternType: 'anti_pattern',
        category: 'behavioral',
        description: `You made "${mistake}" ${count} times. Average P&L on those trades: ${avgPnl.toFixed(2)}.`,
        conditions: { mistake },
        severity: count >= 5 ? 'block' : 'warning',
        meta: { source: 'ai_review_extract', count, avgPnl },
      });
    }
  }

  return { winningSetups, antiPatterns };
}

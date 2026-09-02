/**
 * Backtest Engine
 *
 * Event-driven, 90-day backtest over cached Capital.com candles (loaded via
 * backtest-data.ts). It faithfully mirrors the live decision pipeline:
 *
 *   node-first (deterministic filters), LLM-as-filter for ambiguous cases.
 *
 * Flow per candidate entry:
 *   1. Node pre-filter: trend alignment + ATR-based range + (if zones defined)
 *      price-in-zone touch. Uses calculateSLTP / ATR helpers.
 *   2. Optional LLM setup discovery: given the user's strategy description, the
 *      LLM (with its own market knowledge) finds/confirms entry, SL, TP, and
 *      partial-exit — exactly like live Auto-Trader evaluates description-only
 *      strategies (no zones required).
 *   3. Simulate forward to exit using discovered levels; honor partialTpEnabled
 *      (50% @ 1R, SL→BE) when the strategy has it on.
 *   4. Aggregate per strategy: trades, win rate, avg R, expectancy, drawdown.
 *
 * Output shapes feed pattern-miner → learned-pattern ("Playbook" / "Anti-Pattern").
 */

import { ensureBacktestCandles, BacktestCandle, checkBacktestGate, setBacktestActive, clearBacktestAbort, checkBacktestAbort } from './backtest-data';
import { calculateSLTP, calculateATRFromCandles, STYLE_CANDLE_COUNT, DEFAULT_STYLE_CANDLE_COUNT } from './sl-tp-calculator';
import { buildSetupSignature, signatureKey, SetupSignature } from './setup-signature';

/** Thrown when a user requests a stop mid-backtest; the controller catches it
 *  distinctly from a real error so it can emit `{ status: 'stopped' }`. */
export class BacktestAbortedError extends Error {
  userId: number;
  constructor(userId: number) {
    super('Backtest stopped by user');
    this.userId = userId;
    this.name = 'BacktestAbortedError';
  }
}

export interface BacktestOptions {
  pair: string;
  timeframe: string;       // '5m' | '15m' | '1H' | '4H' | '1D'
  days?: number;           // default 90 (clamped by resolution policy)
  strategy: {
    title: string;
    description?: string;
    style?: string;
    direction?: 'BUY' | 'SELL';
    riskRewardRatio?: number;
    partialTpEnabled?: boolean;
    // Optional pre-defined zones (strategies WITHOUT zones are supported via
    // LLM discovery). If absent, deterministic + LLM discovery is used.
    zoneMin?: number;
    zoneMax?: number;
  };
  environment?: 'demo' | 'real';
  useLLM?: boolean;        // enable LLM setup discovery on candidates (default true)
  maxLLMCandidates?: number; // cap LLM calls per run to bound cost
  maxCandidates?: number;  // cap deterministic candidates scanned
  /** Optional real account balance (USD) so the backtest also reports dollar
   *  P&L + position sizes, exactly like the live Auto-Trader. If omitted the
   *  engine stays purely R-based (no money attached to trades). */
  accountBalance?: number;
  /** % of the account risked per trade (default 1.0). Only used with accountBalance. */
  riskPercent?: number;
}

export interface BacktestSignal {
  entryTime: number;
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  rMultiple: number;
  partialHit: boolean;
  partialTpUsed: boolean;
  heldBars: number;
  outcome: 'TP' | 'SL' | 'BE' | 'open';
  /** Compact entry signature captured for this setup (for memory learning). */
  signature?: SetupSignature;
  /** Short human-readable "why yes / why no" for the frontend table. */
  reason?: string;
  /** Canonical matching key derived from the signature. */
  signatureKey?: string;
  /** Dollar risked on this trade = accountBalance × riskPercent/100 (if money mode). */
  riskAmountUsd?: number;
  /** Simulated lot size (big points) = riskAmountUsd / |entry−SL| (if money mode). */
  positionSize?: number;
  /** Dollar P&L for this trade = rMultiple × riskAmountUsd (if money mode). */
  pnlUsd?: number;
  /** LLM's "why this is a valid setup / why I'm entering" reasoning (if LLM-discovered). */
  entryReason?: string;
  /** Simulated price level at which the position was closed. */
  exitPrice?: number;
  /** Best favorable excursion reached in R (e.g. +1.80R before reversing to SL). */
  maxFavorableR?: number;
  /** Worst adverse excursion reached in R (e.g. −0.90R before recovering to TP). */
  maxAdverseR?: number;
  /** True when the position reached the 1R partial target before exiting (notably on SL losses: it was winning first). */
  touchedPartialFirst?: boolean;
}

export interface StrategyBacktestStats {
  strategy: string;
  pair: string;
  timeframe: string;
  days: number;
  trades: number;
  winRate: number;
  avgR: number;
  expectancy: number;
  profitFactor: number;
  maxDrawdown: number;
  avgHoldingBars: number;
  partialTpEnabled: boolean;
  signals: BacktestSignal[];
  /** Account balance used for money-mode sizing (USD). Absent when R-only. */
  accountBalance?: number;
  /** Risk % used per trade. Absent when R-only. */
  riskPercent?: number;
  /** Sum of all closed trades' P&L in USD. Absent when R-only. */
  netPnlUsd?: number;
  /** Final account balance = accountBalance + netPnlUsd (when R-only: absent). */
  endingBalance?: number;
}

const DEFAULT_RR = 2.0;

/**
 * Run a backtest for a single (pair, strategy) over the monitored timeframe.
 * `loader` defaults to backtest-data's cached loader (request-budget safe).
 */
export async function runBacktest(
  strapi: any,
  userId: number,
  opts: BacktestOptions,
  loader?: (pair: string, tf: string, days: number) => Promise<BacktestCandle[]>
): Promise<StrategyBacktestStats> {
  const environment = opts.environment || 'real';
  const days = opts.days || 90;
  const partialTpUsed = opts.strategy.partialTpEnabled !== false; // default true
  const useLLM = opts.useLLM !== false;
  const maxLLMCandidates = opts.maxLLMCandidates ?? 20;
  const maxCandidates = opts.maxCandidates ?? 200;

  // ------------------------------------------------------------------
  // MONEY MODE — if the caller supplies an account balance, mirror the live
  // Auto-Trader's position sizing so the backtest reports dollar P&L and lot
  // sizes against the user's real Capital.com balance. Otherwise the engine
  // stays purely R-based (backwards compatible).
  //   riskAmount = accountBalance × riskPercent/100  (dollars risked / trade)
  //   size       = riskAmount / |entry − SL|         (lots, big points)
  //   pnlUsd     = rMultiple × riskAmount            (wins scale by R)
  // ------------------------------------------------------------------
  let money = {
    active: false,
    balance: 0,
    riskPercent: 1.0,
    riskAmount: 0,
  };
  if (typeof opts.accountBalance === 'number' && opts.accountBalance > 0) {
    const riskPct = typeof opts.riskPercent === 'number' && opts.riskPercent > 0
      ? opts.riskPercent
      : 1.0;
    money = {
      active: true,
      balance: opts.accountBalance,
      riskPercent: riskPct,
      riskAmount: opts.accountBalance * (riskPct / 100),
    };
    strapi.log.info(
      `[Backtest] Money mode ON: balance=$${money.balance.toFixed(2)}, risk=${riskPct}%, ` +
      `riskAmount=$${money.riskAmount.toFixed(2)}/trade`
    );
  }

  // Mark this backtest as active for the WHOLE run so live auto-execution
  // (Price Engine / Auto-Trader) is paused until it finishes. Clear any
  // stale abort request so a fresh run starts clean.
  setBacktestActive(true);
  clearBacktestAbort(userId);

  try {
    // Load candles (cache-first). If a custom loader is passed (tests), use it.
    let candles: BacktestCandle[];
    let progress: any = null;
    if (loader) {
      candles = await loader(opts.pair, opts.timeframe, days);
    } else {
      const res = await ensureBacktestCandles(
        strapi,
        userId,
        environment,
        opts.pair,
        opts.timeframe,
        days
      );
      candles = res.candles;
      progress = res.progress;
    }
    assertNotAborted(userId);

    const signals: BacktestSignal[] = [];

    // 1. Deterministic pre-filter to find candidate entry points.
    const candidates = findCandidates(candles, opts, maxCandidates);

    // 2. Optional LLM setup discovery (mirrors live node-first, LLM-as-filter).
    const llmResolved: Array<{ candidate: BacktestCandle; resolved: any }> = [];
    let llmCalls = 0;
    for (const cand of candidates) {
      assertNotAborted(userId);
      if (useLLM && llmCalls < maxLLMCandidates) {
        llmCalls++;
        const resolved = await resolveSetupLLM(strapi, userId, opts, cand, candles);
        if (resolved && resolved.approved) {
          llmResolved.push({ candidate: cand, resolved });
        } else if (resolved && resolved.llmError) {
          // The LLM could not run AT ALL for this user (no/invalid AI key or a
          // provider/network failure). That is an infra problem, not a market
          // verdict — a non-owner whose AI provider isn't configured must still
          // get a real backtest instead of a silent "0 trades". Degrade to the
          // deterministic ATR setup so tradeable candidates still produce trades.
          const det = resolveDeterministic(candles, cand, opts);
          if (det) llmResolved.push({ candidate: cand, resolved: det });
        }
        // else: the LLM answered and explicitly REJECTED this setup on the
        // chart → respect it (the deterministic ATR rule is the backstop for the
        // remaining candidates that go through the same path below).
      } else {
        // Deterministic fallback using calculateSLTP.
        const det = resolveDeterministic(candles, cand, opts);
        if (det) llmResolved.push({ candidate: cand, resolved: det });
      }
    }

    // 3. Simulate forward for each resolved setup, learn a signature for it.
    //    Winners and losers are bucketed so we can write ONE pending pattern
    //    per type holding the accumulated confirmed signatures.
    const winnerSignatures: Array<{ sig: SetupSignature; key: string; reason: string }> = [];
    const loserSignatures: Array<{ sig: SetupSignature; key: string; reason: string }> = [];
    let runningPeak = 0;
    let runningDrawdown = 0;
    let maxDrawdown = 0;

    for (const { candidate, resolved } of llmResolved) {
      assertNotAborted(userId);
      const sim = simulate(candles, candidate, resolved, partialTpUsed);
      const window = around(candles, candidate, 30); // pre-entry lookback (node-side)

      // Build a comparable entry signature from the pre-entry candle context.
      const signature = buildSetupSignature(window, {
        strategy: opts.strategy.title,
        pair: opts.pair,
        timeframe: opts.timeframe,
        direction: sim.direction,
        entry: sim.entryPrice,
        stopLoss: sim.stopLoss,
        takeProfit: sim.takeProfit,
        fallbackRR: opts.strategy.riskRewardRatio,
        note: `backtest ${new Date(sim.entryTime).toISOString()}`,
      });
      sim.signature = signature;
      const sigKey = signatureKey(signature);
      sim.signatureKey = sigKey;
      sim.entryReason = typeof resolved.reason === 'string' ? resolved.reason : undefined;
      sim.reason = reasonFor(sim, signature, partialTpUsed);

      // Bucket winner vs loser signatures for later memory persistence.
      const isWin = sim.outcome === 'TP' || sim.outcome === 'BE';
      const bucket = { sig: signature, key: sigKey, reason: sim.reason };
      if (isWin) winnerSignatures.push(bucket);
      else loserSignatures.push(bucket);

      // Money mode: attach dollar risk, lot size and dollar P&L per trade,
      // mirroring the live Auto-Trader (riskAmount / |entry−SL|).
      if (money.active) {
        sim.riskAmountUsd = money.riskAmount;
        const riskDistance = Math.abs(sim.entryPrice - sim.stopLoss);
        sim.positionSize = riskDistance > 0 ? round(money.riskAmount / riskDistance, 2) : 0;
        sim.pnlUsd = round(sim.rMultiple * money.riskAmount, 2);
      }

      signals.push(sim);

      // Track equity curve for drawdown (using cumulative R multiples).
      runningPeak = Math.max(runningPeak, sim.rMultiple);
      runningDrawdown = runningPeak - sim.rMultiple;
      if (runningDrawdown > maxDrawdown) maxDrawdown = runningDrawdown;
    }

    // Persist as PENDING patterns (never auto-approved). A single accumulating
    // pattern per type holds the confirmed signatures; the user approves them
    // in the Playbook page before they can gate live entry.
    try {
      await persistBacktestMemory(strapi, userId, {
        strategy: opts.strategy.title,
        pair: opts.pair,
        timeframe: opts.timeframe,
        winners: winnerSignatures,
        losers: loserSignatures,
      });
    } catch (memErr: any) {
      strapi.log.warn(`[Backtest] Backtest memory persist failed: ${memErr.message}`);
    }

    return aggregate(signals, {
      strategy: opts.strategy.title,
      pair: opts.pair,
      timeframe: opts.timeframe,
      days,
      partialTpEnabled: partialTpUsed,
      maxDrawdown,
      progress,
      money,
    });
  } finally {
    // Whatever happened (done, error, or aborted), release the gate + toggle
    // the active flag off so live trading can resume.
    setBacktestActive(false);
  }
}

// ================================================================
// CANDIDATE FILTERING (deterministic, node-level)
// ================================================================

/**
 * Determine whether a strategy relies on structural levels (zones / S/R) to
 * define its entries. This is NOT hardcoded to a single style wiring blindly —
 * it mirrors how the live Auto-Trader already treats these styles differently
 * in STYLE_SL_CAP_MULTIPLIER / STYLE_CANDLE_COUNT. "Zone-based" strategies need
 * a level touch to fire; non-zone strategies (scalping, trend pullbacks, etc.)
 * do not require one and are left unfiltered so the LLM can decide freely.
 */
function isZoneBasedStrategy(style?: string): boolean {
  const key = (style || '').trim().toLowerCase();
  return key === 's_and_r' || key === 's_and_d' || key === 'combined';
}

/**
 * Structural context for the pre-entry lookback window at a candidate.
 * Computed once for re-use by the filter and by the LLM context builder.
 */
interface StructuralSnapshot {
  support: number[];
  resistance: number[];
  supplyZones: { min: number; max: number }[];
  demandZones: { min: number; max: number }[];
  atr: number;
}

function structuralSnapshot(candles: BacktestCandle[], at: BacktestCandle, opts: BacktestOptions): StructuralSnapshot | null {
  const idx = candles.findIndex((c) => c.open_time === at.open_time);
  if (idx < 0) return null;
  const styleKey = ((opts.strategy.style || 'day_trading') || '').trim().toLowerCase();
  const lookback = STYLE_CANDLE_COUNT[styleKey] || DEFAULT_STYLE_CANDLE_COUNT;
  const start = Math.max(0, idx - lookback);
  const window = candles.slice(start, idx);
  if (window.length === 0) return null;

  const { support, resistance } = detectLevelsBacktest(window);
  const { supplyZones, demandZones } = detectSDZonesBacktest(window);
  return {
    support,
    resistance,
    supplyZones,
    demandZones,
    atr: calculateATRFromCandles(window, 14),
  };
}

/**
 * For zone-based strategies, a candidate is eligible only when the current
 * candle's price interacts with the relevant structural concept for that style:
 *   - s_and_d  → price must be INSIDE / touching a Supply/Demand zone (the LLM
 *                for S/D strategies rejects any price not in a zone).
 *   - s_and_r  → price must be at / near a Support/Resistance level.
 *   - combined → either a zone or an S/R level is acceptable.
 * This reproduces the live Auto-Trader (which waits for a zone touch before
 * calling the LLM), so the LLM is never shown an off-structure price. Levels
 * are computed from candles strictly BEFORE the candidate (no look-ahead).
 */
function isAtStructuralLevel(candles: BacktestCandle[], at: BacktestCandle, opts: BacktestOptions): boolean {
  const snap = structuralSnapshot(candles, at, opts);
  if (!snap) return false;

  const price = at.close;
  const tolerance = Math.max(price * 0.002, snap.atr * 0.5);

  const zoneHits = (zones: { min: number; max: number }[]) =>
    zones.some((z: { min: number; max: number }) => {
      const lo = Math.min(z.min, z.max);
      const hi = Math.max(z.min, z.max);
      return price >= lo - tolerance && price <= hi + tolerance;
    });

  const levelHits = (levels: number[]) =>
    levels.some((l: number) => Math.abs(price - l) <= tolerance);

  const hitsZone = zoneHits(snap.supplyZones) || zoneHits(snap.demandZones);
  const hitsLevel = levelHits(snap.support) || levelHits(snap.resistance);

  const styleKey = ((opts.strategy.style || 'day_trading') || '').trim().toLowerCase();
  if (styleKey === 's_and_d') return hitsZone;          // zones only
  if (styleKey === 's_and_r') return hitsLevel;         // S/R levels only
  return hitsZone || hitsLevel;                          // combined: either
}

function findCandidates(
  candles: BacktestCandle[],
  opts: BacktestOptions,
  max: number
): BacktestCandle[] {
  if (candles.length < 30) return [];

  const out: BacktestCandle[] = [];
  const zoneMin = opts.strategy.zoneMin;
  const zoneMax = opts.strategy.zoneMax;
  const zoneBased = isZoneBasedStrategy(opts.strategy.style);

  for (let i = 30; i < candles.length - 1; i++) {
    if (out.length >= max) break;
    const atr = calculateATRFromCandles(candles.slice(i - 14, i));
    if (atr <= 0) continue;

    const c = candles[i];

    // Phase 1: price in zone (only if strategies define explicit zones).
    if (zoneMin !== undefined && zoneMax !== undefined) {
      if (c.close < zoneMin || c.close > zoneMax) continue;
    } else {
      // No explicit zones from the strategy. Require a modest ATR-range move
      // so the LLM has "something interesting" to evaluate, and for zone-based
      // styles additionally require the candle to sit on a detected level so
      // the LLM isn't shown an off-structure price (which it rightly rejects).
      const range = c.high - c.low;
      if (range < atr * 0.8) continue;
      if (zoneBased && !isAtStructuralLevel(candles, c, opts)) continue;
    }

    out.push(c);
  }

  return out;
}

/**
 * Deterministic ATR-based setup resolution for a candidate. Used both as the
 * primary fallback (when LLM is off / over its cap) and as the recovery path
 * when the LLM call fails so a valid candidate still yields a trade instead of
 * silently dropping the whole backtest to 0.
 *
 * @returns a resolved setup object `{direction, entry, sl, tp, rr}` or null when
 *          the ATR / SL-TP math cannot produce a sane setup for this candle.
 */
function resolveDeterministic(
  candles: BacktestCandle[],
  candle: BacktestCandle,
  opts: BacktestOptions
): {
  direction: 'BUY' | 'SELL';
  entry: number;
  sl: number;
  tp: number;
  rr: number;
} | null {
  const direction = opts.strategy.direction || inferDirection(candles, candle);
  const atr = calculateATRFromCandles(around(candles, candle, 14));
  const sltp = calculateSLTP({
    direction,
    entryPrice: candle.close,
    atr,
    riskRewardRatio: opts.strategy.riskRewardRatio,
    tradingStyle: opts.strategy.style,
  });
  if (!sltp.rejected && sltp.stopLoss && sltp.takeProfit) {
    return {
      direction,
      entry: candle.close,
      sl: sltp.stopLoss,
      tp: sltp.takeProfit,
      rr: opts.strategy.riskRewardRatio || DEFAULT_RR,
    };
  }
  return null;
}

// ================================================================
// LLM SETUP DISCOVERY (optional; mirrors live for description-only strategies)
// ================================================================

async function resolveSetupLLM(
  strapi: any,
  userId: number,
  opts: BacktestOptions,
  candle: BacktestCandle,
  candles?: BacktestCandle[]
): Promise<any> {
  try {
    const { getUserAiConfig, callLLM } = await import('../api/agent/services/agent.js');
    const aiConfig = await getUserAiConfig(strapi, userId);
    if (!aiConfig?.apiKey) return { approved: false, llmError: true };

    // Build a rich pre-entry context (mirrors live auto-trader's formatMarketContext)
    // from the candles BEFORE this entry only — no look-ahead. If we lack a full
    // array we degrade to describing just the single candle.
    let marketContext: string;
    if (candles && candles.length > 0) {
      const ctx = buildLLMContext(candles, opts, candle);
      marketContext = formatBacktestContext(ctx);
    } else {
      marketContext = `[${candle.open_time}] O:${candle.open.toFixed(5)} H:${candle.high.toFixed(5)} L:${candle.low.toFixed(5)} C:${candle.close.toFixed(5)}`;
    }

    // For zone-based strategies, tell the LLM explicitly that the CURRENT PRICE
    // is interacting with a detected zone/level, so it evaluates a rejection
    // AT that level rather than rejecting "price not in zone". This mirrors the
    // live Auto-Trader, where the node has already confirmed a zone touch before
    // the LLM is consulted.
    let zonePrompt = '';
    const styleKey = ((opts.strategy.style || 'day_trading') || '').trim().toLowerCase();
    if ((styleKey === 's_and_d' || styleKey === 's_and_r' || styleKey === 'combined') && candles && candles.length > 0) {
      const snap = structuralSnapshot(candles, candle, opts);
      if (snap) {
        const price = candle.close;
        const tol = Math.max(price * 0.002, snap.atr * 0.5);
        const zoneIn = (z: { min: number; max: number }) => {
          const lo = Math.min(z.min, z.max), hi = Math.max(z.min, z.max);
          return price >= lo - tol && price <= hi + tol;
        };
        const supplyHit = snap.supplyZones.find(zoneIn);
        const demandHit = snap.demandZones.find(zoneIn);
        const useZones = styleKey === 's_and_d' || styleKey === 'combined';
        if (useZones && (supplyHit || demandHit)) {
          const kind = supplyHit ? 'SUPPLY (resistance)' : 'DEMAND (support)';
          const z = supplyHit || demandHit!;
          zonePrompt = `The CURRENT PRICE (${price.toFixed(4)}) is interacting with a DETECTED ${kind} zone spanning ${Math.min(z.min, z.max).toFixed(4)}–${Math.max(z.min, z.max).toFixed(4)}. Evaluate the setup as a rejection / break AT THIS ZONE. The entry should be at/very near the zone edge, SL beyond the zone.\n\n`;
        } else if (styleKey === 'combined' || styleKey === 's_and_r') {
          const nearLevels = [...snap.support, ...snap.resistance]
            .filter((l: number) => Math.abs(price - l) <= tol);
          if (nearLevels.length > 0) {
            zonePrompt = `The CURRENT PRICE (${price.toFixed(4)}) is at a DETECTED Support/Resistance level (${nearLevels.map((l: number) => l.toFixed(4)).join(', ')}). Evaluate the setup as a rejection at this level.\n\n`;
          }
        }
      }
    }

    const prompt = `You are a trading strategy simulator mirroring an autonomous trader. Using the pre-entry MARKET CONTEXT below, decide whether a valid setup for the user's strategy exists at the CURRENT PRICE. Use your own market knowledge to find the entry, stop loss, take profit, and whether a partial-take-profit/breakeven plan applies — exactly as you would for a live trade.

STRATEGY:
Title: ${opts.strategy.title}
Description: ${opts.strategy.description || '(none)'}
Style: ${opts.strategy.style || 'day_trading'}
Direction: ${opts.strategy.direction || '(determine from price action)'}
Target RR: ${opts.strategy.riskRewardRatio || 'auto (>= 1.5 recommended)'}
Partial TP + BE: ${opts.strategy.partialTpEnabled !== false ? 'enabled (50% @ 1R, SL->BE)' : 'disabled'}

${zonePrompt}PRE-ENTRY MARKET CONTEXT (timeframe ${opts.timeframe}, only candles that have already closed — no future data):
${marketContext}

Respond with ONLY valid JSON:
{"approved": true|false, "direction": "BUY"|"SELL", "entry": number, "sl": number, "tp": number, "rr": number, "partialTp": true|false, "reason": "1-2 sentence concrete explanation of WHY this setup is valid: the specific PA signal or structure you see (e.g. bottoming tail rejection at demand, break/retest of S/R, trend pullback to EMA with confirmation), and why the stop loss placement protects the trade. Be specific to this chart, not generic."}`;

    const raw = await callLLM(aiConfig, 'You respond only with valid JSON.', prompt);
    try {
      strapi.log.info(`[Backtest] LLM (${aiConfig.provider}) raw response for ${opts.pair} @ ${candle.open_time}: ${raw.substring(0, 600)}`);
    } catch {}
    const parsed = parseJsonLoose(raw);
    if (!parsed || parsed.approved !== true) {
      strapi.log.info(`[Backtest] LLM candidate REJECTED (no approval) — will fall back to ATR. raw head: ${String(raw).substring(0, 300)}`);
      return { approved: false };
    }
    if (parsed.entry <= 0 || parsed.sl <= 0 || parsed.tp <= 0) {
      strapi.log.info(`[Backtest] LLM candidate REJECTED (non-positive levels) entry=${parsed.entry} sl=${parsed.sl} tp=${parsed.tp}`);
      return { approved: false };
    }
    // Sanity: SL on correct side of entry.
    if (parsed.direction === 'BUY' && parsed.sl >= parsed.entry) {
      strapi.log.info(`[Backtest] LLM candidate REJECTED (BUY sl>=entry) sl=${parsed.sl} entry=${parsed.entry}`);
      return { approved: false };
    }
    if (parsed.direction === 'SELL' && parsed.sl <= parsed.entry) {
      strapi.log.info(`[Backtest] LLM candidate REJECTED (SELL sl<=entry) sl=${parsed.sl} entry=${parsed.entry}`);
      return { approved: false };
    }
    strapi.log.info(`[Backtest] LLM candidate APPROVED: ${parsed.direction} entry=${parsed.entry} sl=${parsed.sl} tp=${parsed.tp} rr=${parsed.rr}`);
    return {
      approved: true,
      direction: parsed.direction,
      entry: parsed.entry,
      sl: parsed.sl,
      tp: parsed.tp,
      rr: parsed.rr || DEFAULT_RR,
      partialTp: parsed.partialTp !== false,
      reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : undefined,
    };
  } catch (err: any) {
    // Provider failure (invalid/expired key, network, rate limit, non-JSON we
    // couldn't recover) — this is an INFRA error, not a "no setup today" verdict.
    strapi.log.warn(`[Backtest] LLM call failed inside resolveSetupLLM: ${err?.message || err}`);
    return { approved: false, llmError: true };
  }
}

// ================================================================
// SIMULATION (with partial TP + BE)
// ================================================================

function simulate(
  candles: BacktestCandle[],
  at: BacktestCandle,
  resolved: any,
  partialTpUsed: boolean
): BacktestSignal {
  const direction = resolved.direction;
  const entry = resolved.entry;
  const sl = resolved.sl;
  const tp = resolved.tp;

  const distance = Math.abs(entry - sl);
  const rr = distance > 0 ? Math.abs(tp - entry) / distance : 0;

  // Partial TP at 1R: firstTarget = entry ± distance (secure 50% there).
  const firstTarget = direction === 'BUY' ? entry + distance : entry - distance;

  let partialHit = false;
  let heldBars = 0;
  let outcome: BacktestSignal['outcome'] = 'open';
  let exitPrice = 0;

  // Track the trade's path quality so we can explain WHY it won/lost:
  //   maxFavorableR — how deep into profit it travelled (best-case R).
  //   maxAdverseR   — how far against us it went (worst-case R).
  //   touchedPartialFirst — whether the 1R partial target was reached before
  //                         the exit (critical for "was winning then reversed").
  let maxFavorableR = 0;
  let maxAdverseR = 0;
  const trackPath = (high: number, low: number) => {
    if (direction === 'BUY') {
      const fav = (high - entry) / distance;
      const adv = (low - entry) / distance;
      if (fav > maxFavorableR) maxFavorableR = fav;
      if (adv < maxAdverseR) maxAdverseR = adv;
    } else {
      const fav = (entry - low) / distance;
      const adv = (entry - high) / distance;
      if (fav > maxFavorableR) maxFavorableR = fav;
      if (adv < maxAdverseR) maxAdverseR = adv;
    }
  };

  const startIndex = candles.findIndex((c) => c.open_time === at.open_time);
  for (let i = startIndex + 1; i < candles.length; i++) {
    heldBars++;
    const c = candles[i];
    trackPath(c.high, c.low);

    if (direction === 'BUY') {
      // True stop: the LOW breaking SL takes us out (unavoidable).
      if (c.low <= sl) { outcome = 'SL'; exitPrice = sl; break; }
      // Take profit: the HIGH reaching TP takes us out (limit fill).
      if (c.high >= tp) { outcome = 'TP'; exitPrice = tp; break; }

      // Partial TP at 1R (50% exit): moving the stop to breakeven is NOT a
      // hard trigger here — we simply record the partial. A brief wick that
      // touches entry afterwards is normal noise and must not stop the runner.
      if (partialTpUsed && !partialHit && c.high >= firstTarget) {
        partialHit = true;
        continue;
      }

      // Breakeven exit only when a partial was secured AND the candle CLOSES
      // back below entry (confirmation) — not on an intra-bar wick touch.
      if (partialHit && c.close <= entry) { outcome = 'BE'; exitPrice = entry; break; }
    } else {
      // True stop: the HIGH breaking SL takes us out (unavoidable).
      if (c.high >= sl) { outcome = 'SL'; exitPrice = sl; break; }
      // Take profit: the LOW reaching TP takes us out.
      if (c.low <= tp) { outcome = 'TP'; exitPrice = tp; break; }

      // Partial TP at 1R (50% exit) for a SELL.
      if (partialTpUsed && !partialHit && c.low <= firstTarget) {
        partialHit = true;
        continue;
      }

      // Breakeven exit only when a partial was secured AND the candle CLOSES
      // back above entry (confirmation) — not on an intra-bar wick touch.
      if (partialHit && c.close >= entry) { outcome = 'BE'; exitPrice = entry; break; }
    }
  }

  let rMultiple: number;
  switch (outcome) {
    case 'TP': rMultiple = rr; break;
    case 'BE': rMultiple = 0; break;
    case 'SL': rMultiple = -1; break;
    default: rMultiple = 0; // still open at window end
  }

  return {
    entryTime: at.open_time,
    direction,
    entryPrice: entry,
    stopLoss: sl,
    takeProfit: tp,
    rMultiple,
    partialHit,
    partialTpUsed,
    heldBars,
    outcome,
    exitPrice: exitPrice || 0,
    maxFavorableR: round(Math.max(0, maxFavorableR), 2),
    maxAdverseR: round(Math.min(0, maxAdverseR), 2),
    touchedPartialFirst: partialHit,
  };
}

// ================================================================
// AGGREGATION
// ================================================================

function aggregate(
  signals: BacktestSignal[],
  meta: {
    strategy: string;
    pair: string;
    timeframe: string;
    days: number;
    partialTpEnabled: boolean;
    maxDrawdown: number;
    progress: any;
    money: { active: boolean; balance: number; riskPercent: number; riskAmount: number };
  }
): StrategyBacktestStats {
  const closed = signals.filter((s) => s.outcome !== 'open');
  const trades = closed.length;

  const wins = closed.filter((s) => s.rMultiple > 0).length;
  const winRate = trades > 0 ? wins / trades : 0;
  const avgR = trades > 0 ? closed.reduce((s, x) => s + x.rMultiple, 0) / trades : 0;
  const grossWin = closed.filter((s) => s.rMultiple > 0).reduce((s, x) => s + x.rMultiple, 0);
  const grossLoss = Math.abs(closed.filter((s) => s.rMultiple < 0).reduce((s, x) => s + x.rMultiple, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : trades > 0 ? Infinity : 0;
  const avgHoldingBars = trades > 0 ? closed.reduce((s, x) => s + x.heldBars, 0) / trades : 0;

  const stats: StrategyBacktestStats = {
    strategy: meta.strategy,
    pair: meta.pair,
    timeframe: meta.timeframe,
    days: meta.days,
    trades,
    winRate: round(winRate, 3),
    avgR: round(avgR, 2),
    expectancy: round(avgR, 2),
    profitFactor: isFinite(profitFactor) ? round(profitFactor, 2) : 0,
    maxDrawdown: round(meta.maxDrawdown, 2),
    avgHoldingBars: round(avgHoldingBars, 1),
    partialTpEnabled: meta.partialTpEnabled,
    signals,
  };

  // Money-mode aggregates: net dollar P&L + ending balance on the real account.
  if (meta.money.active) {
    const netPnlUsd = closed.reduce((s, x) => s + (x.pnlUsd || 0), 0);
    stats.accountBalance = meta.money.balance;
    stats.riskPercent = meta.money.riskPercent;
    stats.netPnlUsd = round(netPnlUsd, 2);
    stats.endingBalance = round(meta.money.balance + netPnlUsd, 2);
  }

  return stats;
}

// ================================================================
// HELPERS
// ================================================================

/**
 * Build a rich per-trade explanation of why the setup won / lost / broke even.
 * Combines:
 *   • the LLM's entry reasoning (why this was considered a valid setup), when available,
 *   • the deterministic setup signature (PA pattern, trend, volume, ATR, RR),
 *   • the ACTUAL simulated price path: how deep it ran in profit (maxFavorableR),
 *     how far against us it went (maxAdverseR), whether it won then reversed, and
 *     how many bars it took to resolve.
 */
function reasonFor(sim: BacktestSignal, sig: SetupSignature, partialTpUsed: boolean): string {
  const pa = sig.paPattern;
  const vol = sig.volumeRatio >= 1.2 ? 'high volume' : sig.volumeRatio <= 0.8 ? 'low volume' : 'normal volume';
  const trend = sig.trend;
  const rr = sim.rMultiple >= 0 ? `+${sim.rMultiple.toFixed(2)}R` : `${sim.rMultiple.toFixed(2)}R`;
  const fav = sim.maxFavorableR !== undefined ? sim.maxFavorableR : 0;
  const adv = sim.maxAdverseR !== undefined ? sim.maxAdverseR : 0;

  // Base "entered because" text (LLM's own words when available, else the signature).
  const entered = sim.entryReason
    ? `Entry: ${sim.entryReason}`
    : `Entry: ${sig.direction} on ${pa} (${trend} trend, ${vol}, ATR ${sig.atrPercent}%, target RR 1:${sig.riskReward}).`;
  const setupInfo = `Setup: ${sig.direction} on ${pa}, ${trend} trend, ${vol}, ATR ${sig.atrPercent}% of price, RR 1:${sig.riskReward}.`;

  switch (sim.outcome) {
    case 'TP': {
      const partialNote = partialTpUsed
        ? (sim.partialHit ? ' (partial TP secured at 1R first, then ran to full target)' : ' (partial TP not triggered before full target reached)')
        : '';
      const advNote = adv < -0.4
        ? ` Price initially moved ${formatR(adv)} against you before reversing to the target.`
        : ' Price ran in your favour from the start.';
      return `WIN (${rr}) in ${sim.heldBars} bars${partialNote}. ${entered} ${setupInfo}${advNote} Best favourable excursion ${formatR(fav)}.`;
    }
    case 'BE': {
      return `BREAKEVEN (${rr}) — earned 1R on the partial, then gave it back to breakeven. ${entered} Price hit the partial (1R) but reversed back to entry before the full target, closing near breakeven. Best favourable ${formatR(fav)}.`;
    }
    case 'SL': {
      const pathNote = sim.touchedPartialFirst
        ? ` This was a WINNER first: price reached +1R (partial) before reversing all the way to stop-loss. Best favourable ${formatR(fav)} before the reversal.`
        : (fav > 0.4
          ? ` Price got as high as ${formatR(fav)} in your favour but reversed without ever securing the partial, then hit stop-loss.`
          : ' Price barely moved in your favour and hit stop-loss quickly. ');
      return `LOSS (${rr}) in ${sim.heldBars} bars. ${entered} ${setupInfo}${pathNote} Worst adverse excursion ${formatR(adv)}.`;
    }
    default: {
      return `OPEN — still open at end of window. ${entered} Best favourable ${formatR(fav)}, worst adverse ${formatR(adv)}.`;
    }
  }
}

/** Format an R value with a sign, e.g. +1.50R / −0.80R. */
function formatR(r: number): string {
  const v = r >= 0 ? `+${r.toFixed(2)}` : `${r.toFixed(2)}`;
  return `${v}R`;
}

/**
 * Persist backtest winner/loser signatures as PENDING learned-patterns.
 *
 * One accumulating `winning_setup` and one `anti_pattern` per strategy hold the
 * confirmed entry signatures (in `meta.signatures`). They are written as
 * `status:'pending'` and `enabled:false` — the user must approve them in the
 * Playbook page before they can gate live entry. Common signature keys and
 * aggregate win/loss stats help the matcher and the UI.
 */
async function persistBacktestMemory(
  strapi: any,
  userId: number,
  input: {
    strategy: string;
    pair: string;
    timeframe: string;
    winners: Array<{ sig: SetupSignature; key: string; reason: string }>;
    losers: Array<{ sig: SetupSignature; key: string; reason: string }>;
  }
): Promise<void> {
  const svc = strapi.service('api::learned-pattern.learned-pattern');
  const src = 'backtest';

  if (input.winners.length > 0) {
    const winCount = input.winners.length;
    const winR = input.winners.reduce((s, w) => s + (w.sig.riskReward), 0) / winCount;
    await svc.upsertPattern(userId, {
      pattern_type: 'winning_setup',
      title: `Backtest winning setups: ${input.strategy}`,
      description: `${winCount} simulated winning setups for "${input.strategy}" on ${input.pair}. Pending approval.`,
      category: 'backtest',
      conditions: {
        signatureType: 'entry',
        signatures: input.winners.map((w) => w.sig),
        keys: input.winners.map((w) => w.key),
      },
      meta: {
        source: src,
        pair: input.pair,
        timeframe: input.timeframe,
        count: winCount,
        avgRR: round(winR, 2),
        patterns: input.winners.map((w) => ({ sig: w.sig, key: w.key, reason: w.reason, when: w.sig.note })),
      },
      source: src,
      severity: 'warning',
      enabled: false,
      actor: 'ai',
      status: 'pending',
    });
  }

  if (input.losers.length > 0) {
    const lossCount = input.losers.length;
    const lossR = input.losers.reduce((s, l) => s + (l.sig.riskReward), 0) / lossCount;
    await svc.upsertPattern(userId, {
      pattern_type: 'anti_pattern',
      title: `Backtest losing setups: ${input.strategy}`,
      description: `${lossCount} simulated losing setups for "${input.strategy}" on ${input.pair}. Pending approval.`,
      category: 'backtest',
      conditions: {
        signatureType: 'anti_entry',
        signatures: input.losers.map((l) => l.sig),
        keys: input.losers.map((l) => l.key),
      },
      meta: {
        source: src,
        pair: input.pair,
        timeframe: input.timeframe,
        count: lossCount,
        avgRR: round(lossR, 2),
        patterns: input.losers.map((l) => ({ sig: l.sig, key: l.key, reason: l.reason, when: l.sig.note })),
      },
      source: src,
      severity: 'block',
      enabled: false,
      actor: 'ai',
      status: 'pending',
    });
  }
}

function around(candles: BacktestCandle[], at: BacktestCandle, n: number): BacktestCandle[] {
  const idx = candles.findIndex((c) => c.open_time === at.open_time);
  if (idx < 0) return candles.slice(-n);
  const start = Math.max(0, idx - n);
  return candles.slice(start, idx);
}

// ================================================================
// LLM BACKTEST CONTEXT (mirrors live auto-trader's formatMarketContext)
// ----------------------------------------------------------------
// The live Auto-Trader feeds the LLM a rich market context (trend, EMAs,
// VWAP, RSI, S/R levels, S/D zones, and recent price action) so the model can
// find a valid structure and compute SL/TP — NOT just one candle. Backtests
// must reproduce the same decision the live trader would make, so we build an
// IDENTICAL context purely from the candles BEFORE the candidate entry (no
// look-ahead). The number of candles used is the trading-style-dependent
// STYLE_CANDLE_COUNT, exactly like the live path.
// ================================================================

type BacktestTrend = 'bullish' | 'bearish' | 'neutral';

export interface BacktestLLMContext {
  pair: string;
  timeframe: string;
  style: string;
  currentPrice: number;
  trend: BacktestTrend;
  ema20?: number;
  ema50?: number;
  vwap?: number;
  rsi14?: number;
  atr: number;
  supportLevels: number[];
  resistanceLevels: number[];
  supplyZones: { min: number; max: number; strength: 'strong' | 'moderate' }[];
  demandZones: { min: number; max: number; strength: 'strong' | 'moderate' }[];
  candles: BacktestCandle[]; // the pre-entry lookback window that was analyzed
}

function calcEMABacktest(closes: number[], period: number): number | undefined {
  if (closes.length < period) return undefined;
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return ema;
}

function calcVWAPBacktest(candles: BacktestCandle[]): number | undefined {
  if (candles.length < 1) return undefined;
  const recent = candles.slice(-20);
  let sumPV = 0;
  let sumV = 0;
  for (const c of recent) {
    if (!c.volume) continue;
    const typical = (c.high + c.low + c.close) / 3;
    sumPV += typical * c.volume;
    sumV += c.volume;
  }
  return sumV > 0 ? sumPV / sumV : undefined;
}

function calcRSIBacktest(closes: number[], period = 14): number | undefined {
  if (closes.length < period + 1) return undefined;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

function detectTrendBacktest(closes: number[], ema20?: number, ema50?: number): BacktestTrend {
  if (closes.length < 2) return 'neutral';
  const cur = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  let bull = 0;
  let bear = 0;
  if (ema20 !== undefined) (cur > ema20 ? bull++ : bear++);
  if (ema20 !== undefined && ema50 !== undefined) (ema20 > ema50 ? bull++ : bear++);
  (cur > prev ? bull++ : bear++);
  const short = closes.slice(-5);
  if (short.length >= 2) {
    const mom = short[short.length - 1] - short[0];
    if (mom > 0) bull++;
    else if (mom < 0) bear++;
  }
  if (bull > bear) return 'bullish';
  if (bear > bull) return 'bearish';
  return 'neutral';
}

function detectLevelsBacktest(candles: BacktestCandle[]): { support: number[]; resistance: number[] } {
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  if (closes.length < 20) return { support: [], resistance: [] };
  const lookback = Math.min(50, closes.length);
  const recentCloses = closes.slice(-lookback);
  const recentHighs = highs.slice(-lookback);
  const recentLows = lows.slice(-lookback);
  const avg = recentCloses.reduce((a, b) => a + b, 0) / recentCloses.length;
  const stdDev = Math.sqrt(recentCloses.reduce((sq, n) => sq + Math.pow(n - avg, 2), 0) / recentCloses.length);
  const cur = recentCloses[recentCloses.length - 1];
  const support: number[] = [];
  const resistance: number[] = [];
  for (let i = 2; i < recentCloses.length - 2; i++) {
    if (recentLows[i] < recentLows[i - 1] && recentLows[i] < recentLows[i + 1] &&
        recentLows[i] < recentLows[i - 2] && recentLows[i] < recentLows[i + 2] && recentLows[i] < cur) {
      support.push(recentLows[i]);
    }
    if (recentHighs[i] > recentHighs[i - 1] && recentHighs[i] > recentHighs[i + 1] &&
        recentHighs[i] > recentHighs[i - 2] && recentHighs[i] > recentHighs[i + 2] && recentHighs[i] > cur) {
      resistance.push(recentHighs[i]);
    }
  }
  const unique = (arr: number[], tol = stdDev * 0.5): number[] => {
    if (arr.length === 0) return [];
    const s = arr.sort((a, b) => a - b);
    const res: number[] = [s[0]];
    for (let i = 1; i < s.length; i++) {
      if (Math.abs(s[i] - res[res.length - 1]) > tol) res.push(s[i]);
    }
    return res;
  };
  return { support: unique(support).slice(0, 3), resistance: unique(resistance).slice(0, 3) };
}

function detectSDZonesBacktest(
  candles: BacktestCandle[]
): { supplyZones: { min: number; max: number; strength: 'strong' | 'moderate' }[]; demandZones: { min: number; max: number; strength: 'strong' | 'moderate' }[] } {
  const supply: { min: number; max: number; strength: 'strong' | 'moderate' }[] = [];
  const demand: { min: number; max: number; strength: 'strong' | 'moderate' }[] = [];
  if (candles.length < 10) return { supplyZones: supply, demandZones: demand };
  const volumes = candles.map((c) => c.volume).filter((v) => v > 0);
  if (volumes.length < 5) return { supplyZones: supply, demandZones: demand };
  const sorted = [...volumes].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianV = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const threshold = medianV * 2;
  const big = candles.filter((c) => c.volume >= threshold && c.volume > 0);
  for (const c of big) {
    const isBear = c.close < c.open;
    const bodyRange = Math.abs(c.close - c.open);
    const strength: 'strong' | 'moderate' = c.volume / medianV >= 3 ? 'strong' : 'moderate';
    if (isBear) {
      supply.push({ min: Math.min(c.open, c.high), max: Math.max(c.open, c.high), strength });
    } else {
      demand.push({ min: Math.min(c.low, c.close), max: Math.max(c.low, c.close), strength });
    }
    void bodyRange;
  }
  const avgPrice = candles.reduce((s, c) => s + c.close, 0) / candles.length;
  const isLow = avgPrice < 100;
  const maxZoneWidth = isLow ? avgPrice * 0.003 : avgPrice * 0.0015;
  const tolerance = maxZoneWidth;
  const cluster = (zones: { min: number; max: number; strength: 'strong' | 'moderate' }[]): { min: number; max: number; strength: 'strong' | 'moderate' }[] => {
    if (zones.length === 0) return [];
    const sortedZ = zones.sort((a, b) => a.min - b.min);
    const out: typeof zones = [];
    let cur = { ...sortedZ[0] };
    let hasStrong = cur.strength === 'strong';
    const finish = () => {
      const width = cur.max - cur.min;
      if (width > maxZoneWidth) {
        const mid2 = (cur.min + cur.max) / 2;
        cur.min = mid2 - maxZoneWidth / 2;
        cur.max = mid2 + maxZoneWidth / 2;
      }
      out.push({ min: cur.min, max: cur.max, strength: hasStrong ? 'strong' : 'moderate' });
    };
    for (let i = 1; i < sortedZ.length; i++) {
      if (sortedZ[i].min <= cur.max + tolerance) {
        if (sortedZ[i].strength === 'strong') hasStrong = true;
        cur.max = Math.max(cur.max, sortedZ[i].max);
        cur.min = Math.min(cur.min, sortedZ[i].min);
      } else {
        finish();
        cur = { ...sortedZ[i] };
        hasStrong = cur.strength === 'strong';
      }
    }
    finish();
    return out.slice(0, 5);
  };
  return { supplyZones: cluster(supply), demandZones: cluster(demand) };
}

/**
 * Build a rich market context for the LLM from the candles available BEFORE a
 * candidate entry — reproducing the live auto-trader's context (trend, EMAs,
 * VWAP, RSI, S/R, S/D zones, recent price action) without look-ahead.
 */
function buildLLMContext(
  candles: BacktestCandle[],
  opts: BacktestOptions,
  at: BacktestCandle
): BacktestLLMContext {
  const styleKey = ((opts.strategy.style || 'day_trading') || '').trim().toLowerCase();
  const lookback = STYLE_CANDLE_COUNT[styleKey] || DEFAULT_STYLE_CANDLE_COUNT;
  // Only candles strictly BEFORE the candidate entry — no look-ahead.
  const window = around(candles, at, lookback);
  const closes = window.map((c) => c.close);
  const ema20 = calcEMABacktest(closes, 20);
  const ema50 = calcEMABacktest(closes, 50);
  const trend = detectTrendBacktest(closes, ema20, ema50);
  const { support, resistance } = detectLevelsBacktest(window);
  const { supplyZones, demandZones } = detectSDZonesBacktest(window);
  const atr = calculateATRFromCandles(window, 14);

  return {
    pair: opts.pair,
    timeframe: opts.timeframe,
    style: styleKey,
    currentPrice: at.close,
    trend,
    ema20,
    ema50,
    vwap: calcVWAPBacktest(window),
    rsi14: calcRSIBacktest(closes, 14),
    atr,
    supportLevels: support,
    resistanceLevels: resistance,
    supplyZones,
    demandZones,
    candles: window,
  };
}

/**
 * Format the backtest LLM context into the same shape the live auto-trader
 * sends (mirrors formatMarketContext), so the model makes an equivalent call.
 */
function formatBacktestContext(ctx: BacktestLLMContext): string {
  const fmt = (n?: number): string => (n === undefined || !isFinite(n) ? 'N/A' : n.toFixed(4));
  let out = `Instrument: ${ctx.pair}\n`;
  out += `Current Price: ${fmt(ctx.currentPrice)}\n`;
  out += `Trend: ${ctx.trend}\n`;
  out += `ATR: ${fmt(ctx.atr)}\n\n`;
  out += `--- Technical Indicators ---\n`;
  out += `EMA(20): ${fmt(ctx.ema20)}\n`;
  out += `EMA(50): ${fmt(ctx.ema50)}\n`;
  out += `VWAP: ${fmt(ctx.vwap)}\n`;
  out += `RSI(14): ${ctx.rsi14 === undefined ? 'N/A' : ctx.rsi14.toFixed(1)}\n\n`;
  out += `--- Support Levels ---\n`;
  out += (ctx.supportLevels.length ? ctx.supportLevels.map((l, i) => `  S${i + 1}: ${l.toFixed(4)}`).join('\n') : `  (none detected)`) + '\n';
  out += `\n--- Resistance Levels ---\n`;
  out += (ctx.resistanceLevels.length ? ctx.resistanceLevels.map((l, i) => `  R${i + 1}: ${l.toFixed(4)}`).join('\n') : `  (none detected)`) + '\n';
  out += `\n--- Supply Zones ---\n`;
  out += (ctx.supplyZones.length ? ctx.supplyZones.map((z, i) => `  SUP${i + 1}: ${z.min.toFixed(4)} - ${z.max.toFixed(4)} (${z.strength})`).join('\n') : `  (none)`) + '\n';
  out += `\n--- Demand Zones ---\n`;
  out += (ctx.demandZones.length ? ctx.demandZones.map((z, i) => `  DEM${i + 1}: ${z.min.toFixed(4)} - ${z.max.toFixed(4)} (${z.strength})`).join('\n') : `  (none)`) + '\n';
  out += `\n--- Recent Price Action (last 10 candles before entry, oldest first) ---\n`;
  const recent = ctx.candles.slice(-10);
  recent.forEach((c, i) => {
    out += `  [${i + 1}] O: ${c.open.toFixed(4)} H: ${c.high.toFixed(4)} L: ${c.low.toFixed(4)} C: ${c.close.toFixed(4)} V: ${c.volume}\n`;
  });
  return out;
}

function inferDirection(candles: BacktestCandle[], at: BacktestCandle): 'BUY' | 'SELL' {
  const last = around(candles, at, 20);
  const ma5 = last.length ? last.reduce((s, c) => s + c.close, 0) / last.length : at.close;
  return at.close >= ma5 ? 'BUY' : 'SELL';
}

function round(n: number, dp: number): number {
  const m = Math.pow(10, dp);
  return Math.round(n * m) / m;
}

/** Throw if the user asked the currently-running backtest to stop. */
function assertNotAborted(userId: number): void {
  if (checkBacktestAbort(userId)) {
    throw new BacktestAbortedError(userId);
  }
}

function parseJsonLoose(raw: string): any {
  try {
    let text = raw.trim();
    if (text === '') return null;
    // 1) Try parsing the whole string first (Gemini JSON mode, plain JSON).
    try {
      return JSON.parse(text);
    } catch { /* fall through */ }

    // 2) Strip surrounding markdown fences if present.
    if (text.startsWith('```')) text = text.replace(/^```(?:json)?\s*/, '').replace(/```$/, '').trim();

    // 3) Multi-message (deepseek-reasoner style) responses may contain a
    //    reasoning block before the final JSON. Take the LAST JSON object.
    let candidate = '';
    const braces = [...text.matchAll(/\{/g)];
    // Find the last balanced { ... } region scanning from the end.
    for (let i = braces.length - 1; i >= 0; i--) {
      try {
        candidate = text.substring(braces[i].index);
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch { continue; }
    }

    // 4) Fallback: first { to last } (original behavior).
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(text.substring(start, end + 1));
    }
    return null;
  } catch {
    return null;
  }
}

// Re-export gate so callers can pause live execution during downloads.
export { checkBacktestGate };

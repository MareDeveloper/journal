/**
 * PRICE ENGINE — Event-Driven Monitoring Engine
 *
 * Ovo je SRCE celog sistema. On:
 *   1. Upravlja aktivnim zonama (iz trading plan-ova svih korisnika)
 *   2. Periodično proverava cene (polling dok ne potvrdimo WebSocket)
 *   3. Prolazi kroz 4 faze filtriranja:
 *      - Faza 1: cena u zoni? (brza provera, bez LLM-a)
 *      - Faza 2: sveća se zatvorila u zoni? (candle builder)
 *      - Faza 3: LLM potvrda price action retesta
 *      - Faza 4: backend računa SL/TP/Size i izvršava trade
 *   4. Emituje događaje frontendu preko Socket.io
 *
 * Trenutno koristi REST polling (svakih 10s) za cene dok ne potvrdimo
 * Capital.com WebSocket API. Kada WS bude potvrđen, samo zamenimo
 * polling sa WS stream-om.
 */

import 'dotenv/config';
import axios from 'axios';
import { CandleBuilderManager, CandleCloseEvent, CandleBuilder } from './candle-builder';
import {
  parseTradingPlan,
  ActiveZone,
  isPriceInZone,
  isCandleCloseInZone,
  formatZonesForLog,
} from './zone-parser';
import { getBaseUrl, getAuthenticatedClient, createClient, refreshAuth, capitalRateLimiter } from '../api/agent/services/capital-auth';
import { SpreadCircuitBreaker, initializeSpreadCircuitBreaker } from './spread-circuit-breaker';
import { calculateSLTP, calculateATRFromCandles, roundToNicePrice, calculateDynamicRR, STYLE_ZONE_LOOKBACK, DEFAULT_ZONE_LOOKBACK, STYLE_LLM_CANDLE_COUNT, DEFAULT_LLM_CANDLE_COUNT } from './sl-tp-calculator';
import { styleCooldownMs, isWithinStyleSessions, timeframeMs, getStyleProfile, normalizeStyle, describeStyleResolution } from './style-profile';
import { capSizeByNotional, MAX_POSITION_LEVERAGE } from './position-sizing';
import { assessSizeFeasibility, affordableStopDistance, scaleTakeProfitForStopChange } from './sizing-gate';
import { nodeDecisionFunnel, assessZoneStrengthFromWidth, findPreviousCandle } from './node-decision';
import { resolveSessionGateContext, getTradingSession, sessionLocalWindow, isStrategyGatedBySessions, sessionsBlockedByStyle, sessionsActiveNow } from './trading-sessions';
import { resolveUserRiskPercent, resolveUserSmallAccountSl, normalizeRiskPercent, DEFAULT_RISK_PERCENT } from './risk-settings';
import { evaluateConfidence, resolveUserMinConfidence, describeRrEconomics } from './confidence-gate';
import { resolveTradingEnvironment } from './trading-environment';
import { buildSetupSnapshot, buildEntryCandles } from './setup-snapshot';
import { recordEngineLog, recordReasoning } from './engine-log-store';

/**
 * Normalize a Capital.com epic for lookup. Zones are stored under a short/resolved
 * epic (e.g. "GOLD", "OIL_CRUDE", "EURUSD") while the WebSocket tick feed emits the
 * full epic (e.g. "CS.D.GOLD.TODAY.IP", "CS.D.OIL_CRUDE.TODAY.IP"). Stripping the
 * "CS.D." prefix and ".TODAY/.SPOT/.WEEKLY/.MONTHLY" suffix makes both sides match.
 * Without this, commodity/index zones never match incoming ticks (only FX, which has
 * no prefix, happened to work) — the root cause of "PE follows a pair I didn't set".
 */
function normalizeEpic(epic: string | undefined | null): string {
  return (epic || '')
    .toUpperCase()
    .replace(/^CS\.D\./, '')
    .replace(/\.(?:TODAY|SPOT|WEEKLY|MONTHLY)\..+$/, '');
}

// ================================================
// TIPOVI
// ================================================

export interface PriceEngineConfig {
  /** Interval provere cena (u sekundama) — default 10 */
  pollIntervalSeconds: number;
  /** Da li je engine aktivan */
  enabled: boolean;
}

export interface PriceTick {
  epic: string;
  bid: number;
  ask: number;
  mid: number;
  timestamp: number;
}

export interface TradeExecutionRequest {
  userId: number;
  zone: ActiveZone;
  direction: 'BUY' | 'SELL';
  currentBid: number;
  currentAsk: number;
  entryPrice: number;
  candleData: {
    open: number;
    high: number;
    low: number;
    close: number;
    timestamp: number;
  };
}

/**
 * Tip RR izvora — za audit i logovanje.
 */
export type RRSource = 'manual' | 'ai_llm_suggested' | 'ai_dynamic_calculated' | 'default';

/**
 * Rezultat LLM poziva (Faza 3).
 */
/**
 * Jedan korak u Chain-of-Thought razmišljanju LLM-a.
 * Prikazuje se u AI Reasoning widgetu na frontendu.
 */
export interface ThinkingStep {
  /** Identifikator koraka: 'zone_analysis' | 'price_action' | 'rule_check' | 'multi_timeframe' | 'final_decision' */
  step: string;
  /** Ljudski čitljiv naziv koraka, npr. "Analiza zone", "Price Action", "Provera pravila" */
  label: string;
  /** Detaljan tekst razmišljanja LLM-a za ovaj korak */
  content: string;
  /** Kratak zaključak koraka, npr. "Zona validna", "Potvrda odbijanja", "Pravilo 2 nije ispunjeno" */
  conclusion: string;
}

export interface LLMConfirmation {
  setupValid: boolean;
  direction: 'BUY' | 'SELL' | null;
  reasoning: string;
  confidence: number; // 0-100
  /**
   * Dijagnostika: koji je sloj poslednji odbio setup ('node' | 'llm').
   * Postavlja engine pri emitovanju loga (ne parsira se iz LLM odgovora).
   */
  rejectSource?: 'node' | 'llm';
  /** Dijagnostika: mašinski čitljiva kategorija odbijanja. */
  rejectCategory?: string;
  /**
   * Opcioni: LLM može predložiti R:R multiplikator na osnovu candle strukture.
   * Npr.: 2.5 = 1:2.5, 3.0 = 1:3
   * Ako je null ili 0 → PE će sam izračunati dinamički RR.
   */
  suggestedRR?: number;
  /**
   * Chain-of-Thought koraci razmišljanja.
   * LLM ispisuje svaki korak pre nego što donese konačnu odluku.
   */
  thinkingSteps?: ThinkingStep[];
  /**
   * Optional: SL and TP suggested by the LLM (if calculated in CoT steps).
   * If not provided, PE calculates them dynamically.
   */
  stopLoss?: number;
  takeProfit?: number;
  /**
   * ATR(14) the node computed from the live market-context candle window at
   * decision time. Carried through to executeTrade so SL/TP placement and
   * position sizing use a REAL, volatility-aware ATR (instead of a flat 0.1%
   * estimate that made the SL too tight on higher timeframes).
   */
  atr?: number;
  /**
   * The live market-context candle window (oldest → newest) the node used at
   * decision time. Carried through to executeTrade so the entry/candidate setup
   * signatures are built from REAL candles — the old readRecentCachedCandles()
   * path returns [] in live (the backtest-candle cache is no longer filled),
   * which degraded every signature to a single candle.
   */
  candles?: { open: number; high: number; low: number; close: number; volume?: number }[];
  /**
   * The live market context (candles + support/resistance + S/D zones) the node
   * used at decision time. Carried through so the execution stop-loss can be
   * placed BEYOND real structure (not just an ATR distance), matching auto-trader
   * and the node's own worst-case/RR decision.
   */
  marketCtx?: any;
}

// ================================================
// PRICE ENGINE KLASA
// ================================================

export class PriceEngine {
  private strapi: any;
  private config: PriceEngineConfig;
  private candleManager: CandleBuilderManager;

  /** Sve aktivne zone (iz trading plan-ova svih korisnika) */
  private activeZones: Map<string, ActiveZone[]> = new Map();
  /** Key: epic (npr. "EURUSD"), Value: niz zona za taj epic */

  /**
   * Cache of each user's LIVE session-gate context, with a short TTL:
   *   { timeZone, byStrategyId }  (see resolveSessionGateContext).
   *
   * Zones bake `inactiveSessions` in at parse time, so an edit made while the
   * server runs would not reach the gate until the next re-parse. We re-read the
   * value LIVE from the DB instead — but the tick loop fires many times per second
   * per epic, so a per-user TTL keeps that to at most one query every `TTL` ms.
   *
   * The gate is PER-STRATEGY: a session marked inactive on strategy A must not
   * silence strategy B (zones carry their own `strategyId`).
   */
  private sessionGateCache: Map<number, { timeZone: string | null; byStrategyId: Map<string, string[]>; at: number }> = new Map();
  private static readonly INACTIVE_SESSIONS_TTL_MS = 30_000;

  /** Throttle for the visible "paused by session gate" engine log (ms since epoch). */
  private sessionGateLogAt: Map<string, number> = new Map();
  /** Throttle za "stil nije prepoznat" upozorenja — po zoni/strategiji. */
  private styleWarnAt: Map<string, number> = new Map();

  /** Zadnje poznate cene po epic-u */
  private lastPrices: Map<string, PriceTick> = new Map();

  /**
   * Memorija za "poslednji LLM poziv" po (userId+strategyId) da izbegnemo
   * duple LLM pozive za istu zonu u roku od 15 minuta.
   * Key: `${userId}:${strategyId}`, Value: timestamp (ms)
   */
  private lastLLMCheck: Map<string, number> = new Map();
  // Cooldown više nije fiksan — izvodi se iz STYLE_PROFILES.cooldownCandles × trajanje
  // sveće (styleCooldownMs), pa 5m scalping proverava ~4 min, a 1H ~30 min.

  /**
   * Keš pending checklist broja po korisniku — izbegava DB query na svaki tick.
   * Checklista se menja samo ručnim editovanjem, pa je keš od 5 min dovoljan.
   * key: `${userId}`, value: { pendingCount: number, timestamp: number }
   */
  private checklistCache: Map<string, { pendingCount: number; checklistStr: string; timestamp: number }> = new Map();
  private readonly CHECKLIST_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minuta

  /** Spread Circuit Breaker — štiti od news event i abnormalnog spread-a */
  public circuitBreaker: SpreadCircuitBreaker | null = null;

  /** Throttle za "spread widening" engine-log poruke (po epic-u) */
  private spreadWarnLoggedAt: Map<string, number> = new Map();
  /** Throttle za "tick dropped by breaker" debug log (po epic-u) */
  private spreadDropLoggedAt: Map<string, number> = new Map();
  /** Ratio iznad kog logujemo "spread widening" (ispod triggerRatio=3.0) */
  private readonly SPREAD_WATCH_RATIO = 2.0;

  /** Da li je poll ciklus trenutno u toku — sprečava preklapanje */
  private isPollingInProgress: boolean = false;

  /** Timer ID za polling */
  private pollTimer: NodeJS.Timeout | null = null;

  /** Timer ID za periodičnu Phase 0 zone validaciju (auto-update zona) */
  private zoneValidationTimer: NodeJS.Timeout | null = null;
  /** Brza (DB-only) re-sinhronizacija zona sa planom — vidi startZoneReconcileTimer(). */
  private zoneReconcileTimer: NodeJS.Timeout | null = null;
  private readonly ZONE_RECONCILE_INTERVAL_MS = 60 * 1000;
  /** Interval za periodičnu zone validaciju — 1 sat (60 * 60 * 1000 ms) */
  private readonly ZONE_VALIDATION_INTERVAL_MS = 60 * 60 * 1000;

  /** Keširan owner user (da izbegnemo SQLite "Unable to acquire a connection") */
  private ownerUserCache: any = null;
  private ownerUserLoaded: boolean = false;

  /** Keširan AI config za svakog user-a (da izbegnemo SQLite na LLM pozivima) */
  private aiConfigCache: Map<number, { provider: string; apiKey: string }> = new Map();
  private aiConfigLoaded: boolean = false;

  /** Da li je engine pokrenut */
  public isActive: boolean = false;

  /** Referenca na WebSocket stream (ako je aktivan) — da izbegnemo duple processTick pozive */
  private wsStream: any = null;

  /** Svi WebSocket stream-ovi (po jedan za demo i real env). */
  private wsStreams: any[] = [];

  /**
   * Detect-only feed watchdog.
   *
   * INCIDENT: switching demo ⇄ real silently stopped BOTH engines — no ticks, no
   * price checks, no heartbeat, no logs — and nothing anywhere said so. The user had
   * to guess (they "fixed" it by changing an unrelated setting, which happened to
   * trigger a refresh). Auto-Trader already had a watchdog; Price Engine had none.
   *
   * This watchdog DETECTS and REPORTS only — it deliberately does NOT restart the
   * feed. Two independent recovery loops (Auto-Trader's watchdog + this one) would
   * fight each other, each rebuilding the stream the other just fixed. Recovery stays
   * in exactly one place: the Auto-Trader watchdog (`subscribeToStreams()`), which
   * re-attaches listeners and re-subscribes EPICs.
   */
  private healthTimer: NodeJS.Timeout | null = null;
  /** Last time ANY price arrived (tick or REST poll) — 0 until the first one. */
  private lastPriceAt: number = 0;
  private readonly HEALTH_INTERVAL_MS = 60 * 1000;
  /** Same threshold the Auto-Trader watchdog uses to call the feed dead. */
  private readonly FEED_STALE_MS = 3 * 60 * 1000;
  /** Only report a given stale episode once (avoid spamming every minute). */
  private feedStaleReportedAt: number = 0;

  /** Statistika */
  private stats = {
    totalTicks: 0,
    phase1Passed: 0,  // Cena u zoni
    phase2Passed: 0,  // Sveća zatvorena u zoni
    phase3Passed: 0,  // LLM potvrdio
    phase4Executed: 0, // Trade izvršen
    llmCalls: 0,
    llmErrors: 0,
  };

  constructor(strapi: any, config?: Partial<PriceEngineConfig>) {
    this.strapi = strapi;
    this.config = {
      pollIntervalSeconds: 10,
      enabled: true,
      ...config,
    };
    this.candleManager = new CandleBuilderManager();
  }

  // ================================================
  // INIT & START
  // ================================================

  /**
   * Inicijalizuj engine: učitaj zone svih korisnika i startuj polling.
   */
  async initialize(): Promise<void> {
    this.strapi.log.info('[PriceEngine] 🚀 Initializing Price Engine...');

    try {
      await this.loadAllUserZones();

      // Preload-uj AI config keš za sve usere sa aktivnim zonama
      // Ovo sprečava "Unable to acquire a connection" greške tokom LLM poziva
      // jer se svi DB query-ji za AI config obave odmah na startupu, a ne u toku poll ciklusa
      await this.preloadAiConfigCache();

      // ============================================
      // INICIJALIZUJ SPREAD CIRCUIT BREAKER
      // ============================================
      // Ovo je prva linija odbrane protiv news eventa (NFP, CPI).
      // Breaker detektuje abnormalni spread (3x+ od normalnog) i tiho ispušta
      // sve tick-ove dok se spread ne normalizuje.
      //
      // Konfiguracija:
      //   - triggerRatio: 3.0  (aktivira se na 3x normal spread)
      //   - recoveryRatio: 1.5 (resetuje se tek kada spread padne ispod 1.5x)
      //   - autoResetMs: 10min (maksimalno trajanje blokade)
      const circuitBreaker = initializeSpreadCircuitBreaker({
        triggerRatio: 3.0,
        recoveryRatio: 1.5,
        autoResetMs: 10 * 60 * 1000,
        minTicksForBaseline: 20,
        stableTicksRequired: 10,
      });
      circuitBreaker.setLogger((level, msg) => {
        switch (level) {
          case 'error': this.strapi.log.error(msg); break;
          case 'warn':  this.strapi.log.warn(msg); break;
          case 'info':  this.strapi.log.info(msg); break;
          case 'debug': this.strapi.log.debug(msg); break;
        }
      });
      circuitBreaker.setOnBreakerChange((epic, status) => {
        this.emitSocketEvent('price-engine:log', {
          userId: 0,
          phase: 'circuit_breaker',
          status: status.isBroken ? 'activated' : 'reset',
          pair: epic,
          message: status.isBroken
            ? `🔒 Circuit Breaker ACTIVE for ${epic}: spread ${status.ratio.toFixed(1)}x normal. Trading frozen.`
            : `🔓 Circuit Breaker RESET for ${epic}: spread returned to normal.`,
          timestamp: Date.now(),
        });
      });
      this.circuitBreaker = circuitBreaker;

      // Initialize the CapitalStream WebSocket for real-time price feeds.
      // Capital.com allows only ONE session per API key, so there is a SINGLE stream
      // pinned to the active trading environment (`ai_trader_environment`). Switching
      // that setting re-points the feed via `reconfigureCapitalStream()`.
      try {
        const { initializeCapitalStream, getCapitalStreams } = require('./capital-stream');
        await initializeCapitalStream(this.strapi, async (tick: PriceTick) => {
          // WebSocket tick → PriceEngine processing
          this.lastPrices.set(tick.epic, tick);
          await this.processTick(tick);
        });

        const streams: any[] = getCapitalStreams();
        if (streams.length > 0) {
          this.wsStreams = streams;
          this.wsStream = streams[0]; // legacy single ref (backward compat)

          for (const s of streams) {
            try { s.setCircuitBreaker(circuitBreaker); } catch { /* best-effort */ }
          }

          this.strapi.log.info(
            `[PriceEngine] ✅ WebSocket connection established for: ${streams.map(s => s.getEnvironment()).join(', ')}`
          );

          // Subscribe each tracked EPIC on the stream of ITS environment (so demo and
          // real instruments each get realtime ticks). Every EPIC holds exactly ONE PE
          // reference. NOTE: addZone() ran before the streams existed, so it did not
          // subscribe — this is what opens the feed for the startup zones.
          const epics = Array.from(this.activeZones.keys());
          for (const epic of epics) {
            this.subscribeEpicOnStream(epic);
          }
          if (epics.length > 0) {
            this.strapi.log.info(`[PriceEngine] 🔔 Subscribed to ${epics.length} EPICs across WS stream(s)`);
          }
        } else {
          this.strapi.log.warn('[PriceEngine] ⚠️ WebSocket not available — falling back to REST polling');
          this.startPolling();
        }
      } catch (err: any) {
        this.strapi.log.warn(`[PriceEngine] ⚠️ WebSocket init failed (${err.message}) — falling back to REST polling`);
        this.startPolling();
      }

      // Detect-only feed watchdog — reports a silent feed stall in the live engine log
      // (no ticks AND no REST polls for 3 min). It never restarts the feed itself.
      this.startHealthTimer();

      // ============================================
      // PERIODIČNA FAZA 0 VALIDACIJA ZONA (auto-update)
      // ============================================
      // Pokreće se svakih 1h da proveri da li zone treba ažurirati
      // na osnovu trenutnih tržišnih nivoa.
      // Ovo je ključno za autoUpdateZones funkcionalnost — bez ovoga,
      // zone se validiraju samo na startup-u ili kada korisnik ručno klikne
      // "AI Validate Zones" na Discipline stranici.
      this.startPeriodicZoneValidation();
      // Plan se menja i van save-a (drugi uređaj, restart) — re-sinhronizuj redovno.
      this.startZoneReconcileTimer();

      this.isActive = true;

      this.strapi.log.info(`[PriceEngine] ✅ Initialized: ${this.countTotalZones()} active zones for ${this.countUsers()} users`);
      this.strapi.log.info(`[PriceEngine] 📊 Tracked EPICs: ${Array.from(this.activeZones.keys()).join(', ')}`);
    } catch (err: any) {
      this.strapi.log.error(`[PriceEngine] ❌ Initialization failed: ${err.message}`);
      throw err;
    }
  }

  /**
   * Pokreni periodičnu Phase 0 zone validaciju.
   * Poziva se na startup-u i ponavlja svakih ZONE_VALIDATION_INTERVAL_MS (1h).
   * Ovo omogućava autoUpdateZones: LLM redovno proverava da li zone treba
   * ažurirati na osnovu trenutnih tržišnih nivoa.
   */
  /**
   * Periodična re-sinhronizacija zona sa planom (bez LLM-a, samo DB).
   *
   * Zašto: zone se inače menjaju samo na save (refreshUserZones) ili na startu. Ako
   * save propadne (mreža, restart, izmena sa drugog uređaja), engine bi mogao da
   * nastavi da trguje po starom planu. Ovaj timer svakih 60s proveri da li je neka
   * zona u memoriji još uvek dopuštena — i onemogući one koje nisu.
   */
  private startZoneReconcileTimer(): void {
    if (this.zoneReconcileTimer) clearInterval(this.zoneReconcileTimer);
    this.zoneReconcileTimer = setInterval(() => {
      this.reconcileZonesWithPlan().catch((err: any) => {
        this.strapi.log.warn(`[PriceEngine] Zone reconcile failed: ${err.message}`);
      });
    }, this.ZONE_RECONCILE_INTERVAL_MS);
    // Ne drži proces budnim samo zbog ovog tajmera.
    if (typeof (this.zoneReconcileTimer as any).unref === 'function') {
      (this.zoneReconcileTimer as any).unref();
    }
  }

  /**
   * Re-sync every in-memory zone against the stored plan.
   *
   * Public on purpose: the trading-plan save calls it so a strategy that was just
   * switched OFF stops trading IMMEDIATELY instead of waiting for the next reconcile
   * tick. Returns the totals so the caller can log what actually changed — a silent
   * "0 disabled" is exactly the signal that the plan did not reach this engine.
   */
  async reconcileZonesWithPlan(): Promise<{ users: number; disabled: number; added: number }> {
    const userIds = new Set<number>();
    for (const zones of this.activeZones.values()) {
      for (const z of zones) if ((z as any).active !== false) userIds.add(z.userId);
    }

    let disabled = 0;
    let added = 0;
    for (const userId of userIds) {
      try {
        const res = await this.refreshUserZones(this.strapi, userId);
        if (res) {
          disabled += res.disabled ?? 0;
          added += res.added ?? 0;
        }
      } catch (err: any) {
        this.strapi.log.warn(`[PriceEngine] Reconcile skipped for user ${userId}: ${err.message}`);
      }
    }
    return { users: userIds.size, disabled, added };
  }

  private startPeriodicZoneValidation(): void {
    if (this.zoneValidationTimer) {
      clearInterval(this.zoneValidationTimer);
    }

    this.strapi.log.info(
      `[PriceEngine] 🕐 Periodic zone validation scheduled every ${this.ZONE_VALIDATION_INTERVAL_MS / 60000}min`
    );

    // Prvo pokretanje nakon 5 min (da se engine stabilizuje)
    setTimeout(() => {
      this.runPeriodicZoneValidation().catch((err: any) => {
        this.strapi.log.warn(`[PriceEngine] Initial periodic zone validation failed: ${err.message}`);
      });
    }, 5 * 60 * 1000);

    // Periodično ponavljanje
    this.zoneValidationTimer = setInterval(() => {
      this.runPeriodicZoneValidation().catch((err: any) => {
        this.strapi.log.warn(`[PriceEngine] Periodic zone validation failed: ${err.message}`);
      });
    }, this.ZONE_VALIDATION_INTERVAL_MS);
  }

  /**
   * Periodična validacija zona za sve korisnike.
   * Za svakog korisnika sa aktivnim zonama pokreće runZoneValidation,
   * koji će za strategije sa autoUpdateZones=true automatski ažurirati zone
   * ako LLM pronađe bolje nivoe.
   */
  private async runPeriodicZoneValidation(): Promise<void> {
    this.strapi.log.info('[PriceEngine] 🔄 Starting periodic zone validation (Phase 0)...');

    try {
      // Dohvati sve korisnike koji imaju aktivne zone u memoriji
      const userIds = new Set<number>();
      for (const [, zones] of this.activeZones) {
        for (const zone of zones) {
          userIds.add(zone.userId);
        }
      }

      if (userIds.size === 0) {
        this.strapi.log.info('[PriceEngine] No users with active zones — skipping periodic validation');
        return;
      }

      this.strapi.log.info(`[PriceEngine] Running zone validation for ${userIds.size} user(s)...`);

      for (const userId of userIds) {
        try {
          const user = await this.strapi.db.query('plugin::users-permissions.user').findOne({
            where: { id: userId },
          });

          if (!user || !user.ai_monitor_enabled || !user.trading_plan?.strategies) {
            continue;
          }

          const accountType = resolveTradingEnvironment(user);
          const { parseTradingPlan } = await import('./zone-parser.js');
          const parsed = parseTradingPlan(
            user,
            user.trading_plan,
            accountType as 'demo' | 'real'
          );

          if (parsed.zones.length === 0) {
            continue;
          }

          // manualTrigger = false → koristi 6h cache (automatska validacija)
          await this.runZoneValidation(
            this.strapi,
            userId,
            user,
            parsed.zones,
            user.trading_plan.strategies,
            false // manualTrigger — auto validacija sa 6h kešom
          );
        } catch (userErr: any) {
          this.strapi.log.warn(
            `[PriceEngine] Periodic validation failed for user ${userId}: ${userErr.message}`
          );
        }
      }

      this.strapi.log.info('[PriceEngine] ✅ Periodic zone validation complete');
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Periodic zone validation error: ${err.message}`);
    }
  }

  /**
   * Start the DETECT-ONLY feed watchdog (see the `healthTimer` note above).
   * Reported in the live engine log so the user can SEE a stalled feed instead of
   * guessing why nothing happens.
   */
  private startHealthTimer(): void {
    this.lastPriceAt = Date.now();
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => {
      try {
        const age = Date.now() - this.lastPriceAt;
        if (age <= this.FEED_STALE_MS) {
          // Feed is fine — clear the "already reported" latch for the next episode.
          this.feedStaleReportedAt = 0;
          return;
        }

        // Report at most once per stale episode.
        if (this.feedStaleReportedAt) return;
        this.feedStaleReportedAt = Date.now();

        let listenerCount = 0;
        try {
          const { getPersistentTickListenerCount } = require('./capital-stream');
          listenerCount = getPersistentTickListenerCount();
        } catch { /* stream module not loaded */ }

        const seconds = Math.round(age / 1000);
        const detail =
          `no price for ${seconds}s — websocket streams: ${this.wsStreams.length}, ` +
          `persistent tick listeners: ${listenerCount}`;

        this.strapi.log.warn(
          `[PriceEngine] ⚠️ FEED STALE: ${detail}. Recovery is handled by the ` +
          `Auto-Trader watchdog (up to ~3 min); if this persists, check the Capital.com ` +
          `session (one session per API key).`
        );

        this.emitSocketEvent('price-engine:log', {
          userId: 0, // global — every engine viewer should see this
          phase: 'health',
          status: 'feed_stale',
          message:
            `⚠️ Engine feed stalled: ${detail}. Trades and logs will stay silent until ` +
            `ticks resume — recovery should follow within ~3 min.`,
          timestamp: Date.now(),
        });
      } catch {
        // never let a watchdog throw
      }
    }, this.HEALTH_INTERVAL_MS);
    if (this.healthTimer) this.healthTimer.unref();
  }

  /** Stop the DETECT-ONLY feed watchdog. */
  private stopHealthTimer(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  /**
   * Zaustavi engine.
   */
  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.zoneValidationTimer) {
      clearInterval(this.zoneValidationTimer);
      this.zoneValidationTimer = null;
    }
    this.stopHealthTimer();
    this.isActive = false;
    this.strapi.log.info('[PriceEngine] 🛑 Stopped');
  }

  // ================================================
  // ZONE MANAGEMENT
  // ================================================

  /**
   * Učitaj zone svih korisnika koji imaju ai_monitor_enabled == true.
   */
  async loadAllUserZones(): Promise<void> {
    this.activeZones.clear();

    const users = await this.strapi.db.query('plugin::users-permissions.user').findMany({
      where: {
        ai_monitor_enabled: true,
      },
    });

    this.strapi.log.info(`[PriceEngine] Loading zones for ${users.length} users...`);

    for (const user of users) {
      try {
        // Skip users who haven't selected any pairs in Trading Settings
        const hasPairs = Array.isArray((user as any).ai_monitor_pairs) && (user as any).ai_monitor_pairs.length > 0;
        if (!hasPairs) {
          this.strapi.log.debug(`[PriceEngine] 👤 User ${(user as any).id}: skipped (no pairs selected in Trading Settings)`);
          continue;
        }

        const accountType = resolveTradingEnvironment(user);
        const result = parseTradingPlan(
          user,  // Prosleđujemo ceo user objekat da bi se povukla globalna podešavanja
          (user as any).trading_plan,
          accountType as 'demo' | 'real'
        );

        for (const zone of result.zones) {
          this.addZone(zone);
        }

        if (result.errors.length > 0) {
          this.strapi.log.warn(`[PriceEngine] User ${(user as any).id} zone errors: ${result.errors.join('; ')}`);
        }
        if (result.warnings.length > 0) {
          for (const warning of result.warnings) {
            this.strapi.log.warn(`[PriceEngine] 🟡 ${warning}`);
          }
        }
      } catch (err: any) {
        this.strapi.log.warn(`[PriceEngine] Failed to load zones for user ${(user as any).id}: ${err.message}`);
      }
    }

    this.strapi.log.info(`[PriceEngine] Loaded ${this.countTotalZones()} zones from ${users.length} users`);
  }

  /**
   * Osveži zone za jednog korisnika (poziva se nakon save trading plan-a).
   */
  async refreshUserZones(
    strapi: any,
    userId: number,
  ): Promise<{ active: number; added: number; disabled: number }> {
    // Učitaj korisnika PRE brisanja starih zona: ako je korisnik nestao ili je plan
    // prazan, ne smemo da ostavimo engine bez ijedne zone (ili, gore, sa pola plana).
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    const planStrategies: any[] = Array.isArray(user?.trading_plan?.strategies)
      ? user.trading_plan.strategies
      : [];
    const isMonitorEnabled = !!user?.ai_monitor_enabled;

    const reasonNoUser = !user ? 'user not found' : '';
    const reasonNoMonitor = user && !isMonitorEnabled ? 'monitoring disabled' : '';
    const activeIds = new Set(
      planStrategies
        .filter((s: any) => s && s.active !== false && (s.title || s.description))
        .map((s: any) => String(s.id || ''))
    );

    // Svaka zona u memoriji mora da ima: korisnika, monitoring i AKTIVNU strategiju.
    const shouldDisable = (zone: ActiveZone): string => {
      if (reasonNoUser) return reasonNoUser;
      if (reasonNoMonitor) return reasonNoMonitor;
      if (!zone.strategyId) return 'strategy id missing';
      if (!activeIds.has(String(zone.strategyId))) return 'strategy is OFF';
      return '';
    };

    if (reasonNoUser || reasonNoMonitor) {
      // Ništa ne sme da trguje — označi SVE zone ovog korisnika neaktivnim.
      for (const zones of this.activeZones.values()) {
        for (const z of zones) {
          if (z.userId !== userId) continue;
          this.disableZone(z, shouldDisable(z));
        }
      }
      this.strapi.log.info(
        `[PriceEngine] User ${userId}: ${reasonNoUser || reasonNoMonitor} — ${this.countUserZones(userId)} zone(s) disabled`
      );
      return { active: 0, added: 0, disabled: this.countUserZones(userId) };
    }

    const accountType = resolveTradingEnvironment(user);
    const result = parseTradingPlan(user, user.trading_plan, accountType as 'demo' | 'real');

    // 1) PRVO onemogući sve što više nije aktivno (strategija OFF, obrisana, promenjen TF…)
    //    i ukloni ono što je uklonjeno iz plana.
    let disabled = 0;
    for (const [epicRaw, zones] of Array.from(this.activeZones.entries())) {
      const epic = normalizeEpic(epicRaw);
      const keep: ActiveZone[] = [];
      for (const z of zones) {
        if (z.userId !== userId) {
          keep.push(z);
          continue;
        }
        const reason = shouldDisable(z);
        if (reason) {
          this.disableZone(z, reason);
          disabled++;
          continue;
        }
        keep.push(z);
      }
      if (keep.length === zones.length) continue;
      if (keep.length === 0) {
        const env = this.resolveEpicEnvironment(epic, zones);
        this.activeZones.delete(epic);
        try {
          const { getCapitalStreamForEnvironment } = require('./capital-stream');
          const stream = getCapitalStreamForEnvironment(env);
          if (stream) stream.unsubscribe(epic);
        } catch {
          /* WebSocket not available */
        }
      } else {
        this.activeZones.set(epic, keep);
      }
    }

    // 2) Zatim dodaj NOVE zone (idempotentno: ista zona se ne duplira).
    let added = 0;
    for (const zone of result.zones) {
      if (!this.hasZoneForUser(zone)) {
        this.addZone(zone);
        added++;
      }
    }

    this.strapi.log.info(
      `[PriceEngine] Refreshed zones for user ${userId}: ${result.zones.length} active in plan, ` +
      `${added} added, ${disabled} disabled`
    );
    if (result.warnings.length > 0) {
      for (const warning of result.warnings) {
        this.strapi.log.warn(`[PriceEngine] 🟡 ${warning}`);
      }
    }

    return { active: result.zones.length, added, disabled };

    // ============================================
    // FAZA 0: AI validacija zona (fire-and-forget)
    // ============================================
    // Pokrećemo LLM analizu za svaku strategiju koja ima zone,
    // da proverimo da li su zone usklađene sa stvarnim tržišnim nivoima.
    // Ovo se izvršava asinhrono — ne blokira normalan rad Price Engine-a.
    if (result.zones.length > 0 && user.trading_plan?.strategies) {
      this.runZoneValidation(strapi, userId, user, result.zones, user.trading_plan.strategies)
        .catch((err: any) => {
          this.strapi.log.warn(`[PriceEngine] Phase 0 zone validation failed for user ${userId}: ${err.message}`);
        });
    }
  }

  /**
   * Preload-uj AI config keš za sve usere koji imaju aktivne zone.
   * Ovo se poziva na startup-u da se izbegnu DB query-ji tokom LLM poziva.
   * Pošto koristimo PostgreSQL, "Unable to acquire a connection" se dešava kada
   * Strapi-jev connection pool nema slobodnih konekcija. Preload-ovanjem keša
   * na startup-u, LLM pozivi kasnije ne moraju da diraju bazu.
   */
  private async preloadAiConfigCache(): Promise<void> {
    const { getUserAiConfig } = await import('../api/agent/services/agent.js');

    // Skupi sve unique user ID-ove iz aktivnih zona
    const userIds = new Set<number>();
    for (const zones of this.activeZones.values()) {
      for (const zone of zones) {
        userIds.add(zone.userId);
      }
    }

    if (userIds.size === 0) {
      this.strapi.log.info('[PriceEngine] No users with active zones, skipping AI config preload');
      return;
    }

    this.strapi.log.info(`[PriceEngine] Preloading AI config for ${userIds.size} users...`);

    let loaded = 0;
    let failed = 0;
    for (const userId of userIds) {
      try {
        const config = await getUserAiConfig(this.strapi, userId);
        this.aiConfigCache.set(userId, config);
        loaded++;
      } catch (err: any) {
        failed++;
        this.strapi.log.warn(`[PriceEngine] Could not preload AI config for user ${userId}: ${err.message}`);
      }
    }

    this.aiConfigLoaded = true;
    this.strapi.log.info(`[PriceEngine] AI config preloaded: ${loaded} loaded, ${failed} failed`);
  }

  /**
   * Dodaj jednu zonu u mapu.
   */
  private addZone(zone: ActiveZone): void {
    // Normalizuj epic pri čuvanju — tako da i short "GOLD" i full "CS.D.GOLD.TODAY.IP"
    // padnu pod isti ključ. Ovo sprečava duple/mismatchovane unose u globalnoj mapi.
    const epic = normalizeEpic(zone.epic);
    if (!this.activeZones.has(epic)) {
      this.activeZones.set(epic, []);
      // Subscribe on the stream of THIS zone's environment (demo vs real feed).
      this.subscribeEpicOnStream(epic);
    }
    this.activeZones.get(epic)!.push(zone);

    // Kreiraj CandleBuilder za ovaj epic+timeframe ako već ne postoji
    try {
      this.candleManager.getOrCreateBuilder(epic, zone.timeframe);
    } catch {
      this.strapi.log.warn(`[PriceEngine] Could not create candle builder for ${epic}@${zone.timeframe}`);
    }
  }

  /**
   * Označi zonu kao ONEMOGUĆENU bez uklanjanja iz mape.
   *
   * Zašto ne obrisati: procesiranje tick-a iterira kroz mapu zona. Ako je obrišemo
   * usred prolaza (ili ako je drugi tick već uzeo referencu), zona bi mogla da se
   * izvrši „na staro". Ovako zona ostaje ali je `active: false` i svaki prolaz je
   * preskače — vidljivo u logu, bezbedno u svakom redosledu.
   */
  private disableZone(zone: ActiveZone, reason: string): void {
    (zone as any).active = false;
    (zone as any).disabledReason = reason;
  }

  /**
   * Da li se ova zona još sme izvršiti — prema TRENUTNOM planu u bazi?
   *
   * Provera ide u bazu (nikad u keš) jer je to jedini izvor istine o tome šta je
   * korisnik uključio. Fail-CLOSED: ako se stanje ne može pročitati, ne trgujemo.
   */
  private async isZoneStillTradable(zone: ActiveZone): Promise<{ ok: boolean; reason?: string }> {
    try {
      const user = await this.strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: zone.userId },
        select: ['id', 'ai_monitor_enabled', 'trading_plan'],
      });
      if (!user) return { ok: false, reason: 'user not found' };
      if (!user.ai_monitor_enabled) return { ok: false, reason: 'monitoring disabled' };

      const strategies: any[] = Array.isArray(user.trading_plan?.strategies)
        ? user.trading_plan.strategies
        : [];
      const strategy = zone.strategyId
        ? strategies.find((s: any) => String(s?.id) === String(zone.strategyId))
        : null;
      if (!strategy) return { ok: false, reason: 'strategy no longer exists' };
      if (strategy.active === false) return { ok: false, reason: 'strategy is OFF' };

      // Ako je korisnik u međuvremenu ugasio zone (nema ih više u strategiji), stara
      // zona iz memorije više ne sme da trguje.
      const zones = Array.isArray(strategy.zones)
        ? strategy.zones
        : strategy.entryZoneMin != null && strategy.entryZoneMax != null
          ? [{ min: strategy.entryZoneMin, max: strategy.entryZoneMax }]
          : [];
      if (zones.length === 0) return { ok: false, reason: 'strategy has no entry zones' };

      const stillExists = zones.some((z: any) => {
        const lo = Math.min(Number(z?.min), Number(z?.max));
        const hi = Math.max(Number(z?.min), Number(z?.max));
        return (
          Math.abs(lo - zone.entryZoneMin) < 1e-9 &&
          Math.abs(hi - zone.entryZoneMax) < 1e-9
        );
      });
      if (!stillExists) return { ok: false, reason: 'zone was removed from the strategy' };

      return { ok: true };
    } catch (err: any) {
      // Fail-closed: nepoznato stanje = ne trguj.
      return { ok: false, reason: `plan check failed (${err?.message || 'unknown error'})` };
    }
  }

  /** Označi alert kao preskočen umesto izvršen (da UI ne prikaže lažni trejd). */
  private async markAlertSkipped(alertId: number, reason: string): Promise<void> {
    try {
      await this.strapi.db.query('api::ai-monitor.ai-monitor').update({
        where: { id: alertId },
        data: {
          status: 'skipped',
          is_auto_executed: false,
          reasoning: `[SKIPPED] Not executed — ${reason}.`,
        },
      });
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Could not mark alert #${alertId} as skipped: ${err.message}`);
    }
  }

  /**
   * Postoji li već identična zona za korisnika? (epic + timeframe + opseg + smer + strategija)
   * Sprečava dupliranje pri višestrukom refresh-u.
   */
  private hasZoneForUser(zone: ActiveZone): boolean {
    const epic = normalizeEpic(zone.epic);
    const list = this.activeZones.get(epic) || [];
    return list.some(
      (z: any) =>
        z.userId === zone.userId &&
        z.strategyId === zone.strategyId &&
        z.timeframe === zone.timeframe &&
        z.zoneDirection === zone.zoneDirection &&
        Math.abs(z.entryZoneMin - zone.entryZoneMin) < 1e-9 &&
        Math.abs(z.entryZoneMax - zone.entryZoneMax) < 1e-9
    );
  }

  /** Koliko zona jedan korisnik ima u memoriji (za log/dijagnostiku). */
  private countUserZones(userId: number): number {
    let n = 0;
    for (const zones of this.activeZones.values()) {
      n += zones.filter((z) => z.userId === userId).length;
    }
    return n;
  }

  /**
   * Ukloni sve zone jednog korisnika.
   */
  private   removeUserZones(userId: number): void {
    Array.from(this.activeZones.entries()).forEach(([epicRaw, zones]) => {
      const epic = normalizeEpic(epicRaw);
      const filtered = zones.filter(z => z.userId !== userId);
      if (filtered.length === 0) {
        // Remember the environment BEFORE deleting, to release the right stream.
        const env = this.resolveEpicEnvironment(epic, zones);
        this.activeZones.delete(epic);

        // Unsubscribe from this EPIC's environment stream — no more zones for it.
        try {
          const { getCapitalStreamForEnvironment } = require('./capital-stream');
          const stream = getCapitalStreamForEnvironment(env);
          if (stream) {
            stream.unsubscribe(epic);
          }
        } catch {
          // WebSocket not available
        }
      } else {
        this.activeZones.set(epic, filtered);
    }
    });
  }

  /**
   * Dobavi zone za dati epic.
   */
  getZonesForEpic(epic: string): ActiveZone[] {
    return this.activeZones.get(normalizeEpic(epic)) || [];
  }

  /**
   * The environment an EPIC belongs to, taken from its zones (default 'demo').
   * Used to route subscribe/unsubscribe to the correct per-environment stream.
   */
  private resolveEpicEnvironment(epic: string, zones?: ActiveZone[]): 'demo' | 'real' {
    const list = zones && zones.length > 0 ? zones : this.activeZones.get(epic) || [];
    return list.some(z => z.environment === 'real') ? 'real' : 'demo';
  }

  /**
   * Subscribe an EPIC on the stream that carries ITS environment. If that stream is
   * missing, nothing happens (the REST poll will cover it).
   */
  private subscribeEpicOnStream(epic: string): void {
    try {
      const env = this.resolveEpicEnvironment(epic);
      const { getCapitalStreamForEnvironment } = require('./capital-stream');
      const stream = getCapitalStreamForEnvironment(env);
      if (stream) stream.subscribe(epic);
    } catch {
      // WebSocket not available
    }
  }

  /**
   * Ukupan broj aktivnih zona.
   */
  countTotalZones(): number {
    let count = 0;
    Array.from(this.activeZones.values()).forEach(zones => {
      count += zones.length;
    });
    return count;
  }

  /**
   * Broj jedinstvenih korisnika sa zonama.
   */
  countUsers(): number {
    const userIds = new Set<number>();
    Array.from(this.activeZones.values()).forEach(zones => {
      zones.forEach(z => {
        userIds.add(z.userId);
      });
    });
    return userIds.size;
  }

  // ================================================
  // POLLING LOGIKA (dok ne potvrdimo WS)
  // ================================================

  /**
   * Startuj interval polling za cene.
   */
  private startPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }

    this.strapi.log.info(`[PriceEngine] Starting price polling every ${this.config.pollIntervalSeconds}s`);

    this.pollTimer = setInterval(async () => {
      try {
        await this.pollAllPrices();
      } catch (err: any) {
        this.strapi.log.warn(`[PriceEngine] Poll cycle error: ${err.message}`);
      }
    }, this.config.pollIntervalSeconds * 1000);

    // Prvi poll odmah
    setTimeout(() => {
      this.pollAllPrices().catch((err: any) => {
        this.strapi.log.warn(`[PriceEngine] First poll error: ${err.message}`);
      });
    }, 1000);
  }

  /**
   * Proveri cene za sve EPIC-ove koji imaju aktivne zone.
   * Koristi jednu autentikaciju po ciklusu, sa refresh-om na 401.
   */
  private async pollAllPrices(): Promise<void> {
    if (this.isPollingInProgress) {
      this.strapi.log.warn('[PriceEngine] ⚠️ Previous poll cycle still in progress, skipping...');
      return;
    }

    this.isPollingInProgress = true;

    const epics = Array.from(this.activeZones.keys());
    if (epics.length === 0) return;

    try {
      const ownerUser = await this.getOwnerUser();
      if (!ownerUser) {
        this.strapi.log.warn('[PriceEngine] Owner user not found, skipping poll');
        return;
      }

      const ownerId = (ownerUser as any).id;
      this.strapi.log.info(`[PriceEngine] 🔄 Poll cycle starting for ${epics.length} EPICs...`);

      // Which environments are covered by a live websocket? Instruments whose zones
      // belong to a DIFFERENT environment get NO realtime ticks, so the poll MUST
      // process them (the old code skipped processing whenever ANY WS existed, which
      // left the non-WS environment completely dark).
      const wsEnvs = new Set<string>((this.wsStreams || []).map((s: any) => s.getEnvironment?.()).filter(Boolean));
      if (wsEnvs.size === 0 && this.wsStream?.getEnvironment) wsEnvs.add(this.wsStream.getEnvironment());

      // Group the EPICs by the ENVIRONMENT their zones belong to. The REST fallback
      // used to hardcode 'demo', so on a REAL account it read DEMO prices (stale /
      // wrong) — the poll must authenticate against the environment the zones trade.
      const envByEpic = new Map<string, 'demo' | 'real'>();
      for (const [epic, zones] of this.activeZones.entries()) {
        const env = (zones.find(z => z.environment === 'real') ? 'real' : 'demo') as 'demo' | 'real';
        envByEpic.set(epic, env);
      }
      const envs = new Set(envByEpic.values());

      // One client per environment per cycle — one DB auth hit per env.
      const clients = new Map<'demo' | 'real', any>();
      for (const env of envs) {
        try {
          clients.set(env, await getAuthenticatedClient(this.strapi, ownerId, env));
        } catch (authErr: any) {
          this.strapi.log.warn(`[PriceEngine] Poll auth failed for ${env}: ${authErr.message}`);
        }
      }

      const retriedEnv = new Set<'demo' | 'real'>();

      for (const epic of epics) {
        const env = envByEpic.get(epic) || 'demo';
        let client = clients.get(env);
        if (!client) {
          // Auth for this env failed earlier in the cycle — skip its EPICs this round.
          continue;
        }
        try {
          // ⚠️ Rate-limited API call to prevent flooding Capital.com
          await capitalRateLimiter.acquire(10000);
          const response = await client.get(`/markets/${epic}`);
          const snapshot = response.data.snapshot;

          if (!snapshot) continue;

          const tick: PriceTick = {
            epic,
            bid: snapshot.bid || 0,
            ask: snapshot.offer || 0,
            mid: ((snapshot.bid || 0) + (snapshot.offer || 0)) / 2,
            timestamp: Date.now(),
          };

          this.lastPrices.set(epic, tick);

          // Process from REST only when the websocket is NOT feeding THIS environment.
          // When the WS covers it, WS already calls processTick — processing here too
          // would double-log.
          if (!wsEnvs.has(env)) {
            await this.processTick(tick);
            // The Auto-Trader consumes the SAME websocket tick feed (its own listener).
            // When the WS does not cover this environment, feed it the REST tick too so
            // it keeps evaluating setups on the non-WS account instead of going dark.
            await this.feedAutoTraderTick(tick);
          }
        } catch (err: any) {
          if (err.response?.status === 401 && !retriedEnv.has(env)) {
            // Sesija istekla — refresuj token za TAJ env i ponovi trenutni epic
            retriedEnv.add(env);
            this.strapi.log.warn(`[PriceEngine] 401 detected (${env}) — refreshing Capital.com session...`);
            const auth = await refreshAuth(this.strapi, ownerId, env);
            client = createClient(auth, env);
            clients.set(env, client);
            try {
              // ⚠️ Rate-limited retry
              await capitalRateLimiter.acquire(10000);
              const response = await client.get(`/markets/${epic}`);
              const snapshot = response.data.snapshot;
              if (snapshot) {
                const tick: PriceTick = {
                  epic,
                  bid: snapshot.bid || 0,
                  ask: snapshot.offer || 0,
                  mid: ((snapshot.bid || 0) + (snapshot.offer || 0)) / 2,
                  timestamp: Date.now(),
                };
                this.lastPrices.set(epic, tick);
                if (!wsEnvs.has(env)) {
                  await this.processTick(tick);
                  await this.feedAutoTraderTick(tick);
                }
              }
            } catch (retryErr: any) {
              if (retryErr.response?.status !== 404) {
                this.strapi.log.warn(`[PriceEngine] Failed to fetch price for ${epic} after refresh: ${retryErr.message}`);
              }
            }
          } else if (err.response?.status !== 404) {
            this.strapi.log.warn(`[PriceEngine] Failed to fetch price for ${epic}: ${err.message}`);
          }
        }
      }
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Auth failed during poll: ${err.message}`);
    } finally {
      this.isPollingInProgress = false;
    }
  }

  /**
   * Obradi novi tick kroz sve 4 faze.
   *
   * FAZA 1: Cena u zoni? — brza provera, BEZ LLM-a.
   * FAZA 2: Sveća zatvorena u zoni? — CandleBuilder detekcija.
   * FAZA 3: LLM potvrda price action retesta.
   * FAZA 4: Backend računa SL/TP/Size i izvršava trade.
   */
  private async processTick(tick: PriceTick): Promise<void> {
    this.stats.totalTicks++;
    // Feed health: ANY tick (websocket or REST poll fallback) proves the feed is alive.
    // The detect-only watchdog compares against this to report a silent stall.
    this.lastPriceAt = Date.now();

    // ============================================
    // SPREAD CIRCUIT BREAKER — druga linija odbrane
    // ============================================
    // Ovo je redundantna zaštita za slučajeve gde tick stigne u PriceEngine
    // mimo CapitalStream filtera (npr. REST polling).
    //
    // Ako je breaker aktivan za ovaj epic, tick se tiho ispušta.
    // Breaker ažuriramo sa svakim tick-om da baseline ne bi stagnirao.
    if (this.circuitBreaker) {
      const spreadStatus = this.circuitBreaker.update(tick.epic, tick.bid, tick.ask);

      if (spreadStatus.isBroken) {
        // Previously SILENT — make the dropped-tick visible (throttled) so it's
        // obvious the guard is working rather than a mystery.
        const lastDrop = this.spreadDropLoggedAt.get(tick.epic) || 0;
        if (Date.now() - lastDrop > 5000) {
          this.spreadDropLoggedAt.set(tick.epic, Date.now());
          this.strapi.log.debug(
            `[PriceEngine] 🔒 SpreadBreaker ACTIVE for ${tick.epic}: ` +
            `spread=${spreadStatus.currentSpread.toFixed(5)} baseline=${spreadStatus.baselineSpread.toFixed(5)} ` +
            `(${spreadStatus.ratio.toFixed(1)}×) — tick dropped`
          );
        }
        return; // Tick se tiho ispušta
      }

      // Surface "spread widening" NEAR-MISSES on the engine log so the guard's
      // activity is visible even before it trips (throttled to once / 60s per epic).
      if (spreadStatus.ratio >= this.SPREAD_WATCH_RATIO) {
        const lastWarn = this.spreadWarnLoggedAt.get(tick.epic) || 0;
        if (Date.now() - lastWarn > 60_000) {
          this.spreadWarnLoggedAt.set(tick.epic, Date.now());
          this.strapi.log.info(
            `[PriceEngine] ⚠️ Spread widening for ${tick.epic}: ${spreadStatus.ratio.toFixed(1)}× baseline ` +
            `(watch≥${this.SPREAD_WATCH_RATIO}×, trip≥3.0×)`
          );
          this.emitSocketEvent('price-engine:log', {
            userId: 0,
            phase: 'circuit_breaker',
            status: 'spread_warning',
            pair: tick.epic,
            message: `⚠️ Spread widening for ${tick.epic}: ${spreadStatus.ratio.toFixed(1)}× baseline`,
            timestamp: Date.now(),
          });
        }
      }
    }
    // ================================================
    // KRAJ CIRCUIT BREAKER
    // ================================================

    // Pronađi zone koje odgovaraju ovom epic-u. Normalizuj oba epica — zone se čuvaju
    // pod short epic-om (npr. "GOLD"), a tick dolazi sa full epic-om
    // (npr. "CS.D.GOLD.TODAY.IP"). Bez normalizacije commodity/index zone ne bi nikad
    // matchovale (samo FX radi), što je uzrokovalo pogrešan pair u Engine Status.
    const allZones = this.activeZones.get(normalizeEpic(tick.epic));
    if (!allZones || allZones.length === 0) return;

    // Soft gate: preskoči zone čija je strategija trenutno u neaktivnoj trading
    // sesiji (korisnik je označio session kada strategija ne radi). Ovo je runtime
    // provera — čim sesija prođe, zona ponovo postaje aktivna bez re-parse.
    //
    // Zones cache `inactiveSessions` from parse time, so a strategy edited while the
    // server is up would keep its OLD list until a re-parse. Resolve the CURRENT state
    // per user (cached for a short TTL — a tick loop runs many times per second and a
    // DB hit per tick per zone would be wasteful).
    //
    // PER-STRATEGY: the gate is keyed on the ZONE's own strategy (not the user), so a
    // session marked inactive on strategy A no longer silences strategy B. The
    // evaluation is done in the USER's local timezone when one is on record.
    const gateByUser = new Map<number, { timeZone: string | null; byStrategyId: Map<string, string[]> }>();
    for (const zoneUserId of new Set(allZones.map(z => z.userId))) {
      gateByUser.set(zoneUserId, await this.getSessionGateContext(zoneUserId));
    }
    const isZoneGated = (z: any): boolean => {
      const gate = gateByUser.get(z.userId);
      // STYLE RESOLUTION — ako zona nosi neprepoznat stil, engine tiho koristi
      // `day_trading` pravila. Zona se normalizuje pri kreiranju (zone-parser), ali
      // stare zone u memoriji mogu nositi stari string — prijavi da bude vidljivo.
      const styleIssue = describeStyleResolution(z.style, `Zone ${z.pair} (${z.strategyName || 'strategy'})`);
      if (styleIssue) this.warnStyleFallback(z, styleIssue);
      // Style-level session window (STYLE_PROFILES.sessions): scalping RECOMMENDS liquid
      // hours. Advisory styles yield to the user's own list — we pass the live
      // per-strategy list (falling back to the zone's parsed copy) so an explicit user
      // choice overrides the style default instead of being silently ignored.
      const styleUserList = gate?.byStrategyId.get(z.strategyId)
        ?? (Array.isArray(z.inactiveSessions) ? z.inactiveSessions : []);
      if (!isWithinStyleSessions(z.style, styleUserList)) return true;
      if (!gate) return false;
      // Prefer the LIVE per-strategy list; fall back to the zone's parsed copy when
      // the strategy id is unknown (legacy zone) so we never fail-open unexpectedly.
      return isStrategyGatedBySessions(gate.byStrategyId, z.strategyId, z.inactiveSessions, gate.timeZone);
    };

    // Emit a visible "paused" log for zones hidden by the session gate (throttled per
    // strategy), so the UI can explain why nothing is happening instead of going dark.
    const hiddenBySession: any[] = [];
    const zones = allZones.filter(z => {
      // Zona koju je refresh označio neaktivnom (strategija OFF / obrisana) ne sme
      // uopšte da uđe u obradu — ovo je prva, najjeftinija linija odbrane.
      if ((z as any).active === false) return false;
      if (isZoneGated(z)) {
        hiddenBySession.push(z);
        return false;
      }
      return true;
    });
    if (hiddenBySession.length > 0) this.emitSessionGateLogs(hiddenBySession, gateByUser);
    if (zones.length === 0) return;

    // ============================================
    // DAILY TRADE LIMIT CHECK — pre svih faza
    // ============================================
    // Za svaku zonu proveri da li je korisnik već iskoristio dnevni limit
    // auto-executed trade-ova. Ako jeste, preskačemo sve faze za tog korisnika.
    // Limit je podešen u Trading Settings (ai_trader_max_daily_trades).
    // U obzir se uzimaju samo trade-ovi koje je PE auto-executirao danas.
    const usersToSkip = new Set<number>();
    for (const zone of zones) {
      if (usersToSkip.has(zone.userId)) continue;
      if (zone.autoExecute) {
        const hasReachedLimit = await this.hasReachedDailyTradeLimit(zone.userId);
        if (hasReachedLimit) {
          usersToSkip.add(zone.userId);
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'daily_limit',
            status: 'reached',
            pair: zone.pair,
            timeframe: zone.timeframe,
            message: `⏸️ Daily trade limit reached — monitoring paused for today`,
            timestamp: Date.now(),
          });
          this.strapi.log.debug(
            `[PriceEngine] ⏸️ User ${zone.userId} reached daily trade limit — skipping all zones`
          );
        }
      }
    }
    // ================================================
    // KRAJ DAILY TRADE LIMIT CHECK
    // ================================================

    // ============================================
    // FAZA 1: Da li je cena u aktivnoj zoni?
    // ============================================
    for (const zone of zones) {
      // Skip if user reached daily limit
      if (usersToSkip.has(zone.userId)) continue;


      const { inZone, midPrice } = isPriceInZone(tick.bid, tick.ask, zone);

      if (!inZone) {
        continue; // Cena van zone — preskoči (BEZ LLM-a)
      }

      this.stats.phase1Passed++;

      // Emituj Phase 1 događaj frontendu
      if (zone.userId) {
        this.emitSocketEvent('price-engine:log', {
          userId: zone.userId,
          phase: 'phase1',
          status: 'price_in_zone',
          pair: zone.pair,
          timeframe: zone.timeframe,
          price: midPrice,
          zoneMin: zone.entryZoneMin,
          zoneMax: zone.entryZoneMax,
          message: `📍 Phase 1: ${zone.pair} price ${midPrice.toFixed(5)} INSIDE zone [${zone.entryZoneMin}-${zone.entryZoneMax}]`,
          timestamp: Date.now(),
        });
      }

      // ============================================
      // FAZA 2: Da li se sveća zatvorila u zoni?
      // ============================================
      let candleEvent = this.candleManager.processTick(
        tick.epic, tick.bid, tick.ask, tick.timestamp,
        zone.timeframe, zone.entryZoneMin, zone.entryZoneMax
      );

      if (candleEvent) {
        this.strapi.log.info(`[PriceEngine] 🔥 CANDLE CLOSED for ${zone.pair} @${zone.timeframe}: O=${candleEvent.candle.open} H=${candleEvent.candle.high} L=${candleEvent.candle.low} C=${candleEvent.candle.close} vol=${candleEvent.candle.volume} isInZone=${candleEvent.isInZone}`);

        // Emituj Candle Closed događaj frontendu
        if (zone.userId) {
          const zoneLabel = candleEvent.isInZone ? 'INSIDE zone' : 'OUTSIDE zone';
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase2',
            status: candleEvent.isInZone ? 'candle_in_zone' : 'candle_outside_zone',
            pair: zone.pair,
            timeframe: zone.timeframe,
            candle: {
              open: candleEvent.candle.open,
              high: candleEvent.candle.high,
              low: candleEvent.candle.low,
              close: candleEvent.candle.close,
              volume: candleEvent.candle.volume,
            },
            isInZone: candleEvent.isInZone,
            zoneMin: zone.entryZoneMin,
            zoneMax: zone.entryZoneMax,
            message: `🕯️ Candle closed for ${zone.pair} @${zone.timeframe}: O=${candleEvent.candle.open} H=${candleEvent.candle.high} L=${candleEvent.candle.low} C=${candleEvent.candle.close} — ${zoneLabel}`,
            timestamp: Date.now(),
          });
        }
      } else {
        // ⚡ FAZA 2b — Intra-candle zone touch (ne čekamo zatvaranje sveće)
        // Ako se sveća nije zatvorila, ali je cena u zoni, ipak idemo dalje
        // ka Fazi 3 (LLM) umesto da čekamo zatvaranje sveće.
        // Ovo detektuje proboje zone unutar sveće i omogućava brži entry.
        //
        // Ne emitujemo poseban log frontendu — samo interni log.
        this.strapi.log.debug(
          `[PriceEngine] ⚡ Intra-candle: ${zone.pair} price=${(tick.bid + tick.ask) / 2} in zone [${zone.entryZoneMin}-${zone.entryZoneMax}], continuing to Phase 3`
        );

        // Napravi virtuelni candleEvent sa trenutnim podacima za LLM
        // da ne bismo menjadi ostatak Faze 3/4 koji očekuje candleEvent
        const midPrice = (tick.bid + tick.ask) / 2;
        candleEvent = {
          epic: tick.epic,
          resolutionMinutes: CandleBuilder.parseTimeframe(zone.timeframe),
          candle: {
            open: midPrice,
            high: midPrice,
            low: midPrice,
            close: midPrice,
            volume: 1,
            openTime: tick.timestamp,
            closeTime: tick.timestamp,
            isComplete: false,
          },
          closeMid: midPrice,
          isInZone: true,
          zoneMin: zone.entryZoneMin,
          zoneMax: zone.entryZoneMax,
        };
      }

      // Proveri da li je close cena u zoni (sa tolerancijom)
      const closeInZone = isCandleCloseInZone(
        candleEvent.candle.close, zone
      );

      if (!closeInZone) {
        this.strapi.log.info(
          `[PriceEngine] ⏭️ Phase 2 FAILED: close=${candleEvent.candle.close} OUTSIDE zone [${zone.entryZoneMin}-${zone.entryZoneMax}] for ${zone.pair}`
        );
        // Emituj Phase 2 FAILED događaj frontendu
        if (zone.userId) {
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase2',
            status: 'failed',
            pair: zone.pair,
            timeframe: zone.timeframe,
            close: candleEvent.candle.close,
            zoneMin: zone.entryZoneMin,
            zoneMax: zone.entryZoneMax,
            message: `⏭️ Phase 2 FAILED: ${zone.pair} close ${candleEvent.candle.close.toFixed(5)} OUTSIDE zone [${zone.entryZoneMin}-${zone.entryZoneMax}]`,
            timestamp: Date.now(),
          });
        }
        continue;
      }

      this.stats.phase2Passed++;
      this.strapi.log.info(
        `[PriceEngine] ✅ Phase 2 PASSED: close=${candleEvent.candle.close} INSIDE zone [${zone.entryZoneMin}-${zone.entryZoneMax}] for ${zone.pair}`
      );

      // Emituj Phase 2 PASSED događaj frontendu
      if (zone.userId) {
        this.emitSocketEvent('price-engine:log', {
          userId: zone.userId,
          phase: 'phase2',
          status: 'passed',
          pair: zone.pair,
          timeframe: zone.timeframe,
          close: candleEvent.candle.close,
          zoneMin: zone.entryZoneMin,
          zoneMax: zone.entryZoneMax,
          message: `✅ Phase 2 PASSED: ${zone.pair} close ${candleEvent.candle.close.toFixed(5)} INSIDE zone [${zone.entryZoneMin}-${zone.entryZoneMax}]`,
          timestamp: Date.now(),
        });
      }

      // ============================================
      // FAZA 3: LLM potvrda price action retesta
      // ============================================
      // Proveri cooldown — ne pozivaj LLM za istu zonu češće od 15 min
      const cooldownKey = `${zone.userId}:${zone.strategyId}`;
      const lastCheck = this.lastLLMCheck.get(cooldownKey) || 0;
      // Cooldown skalira sa svećom i stilom (STYLE_PROFILES.cooldownCandles) — na 5m
      // skalpu fiksnih 60s je preskakalo sveću, na 1H je zvalo LLM prečesto.
      const llmCooldownMs = styleCooldownMs(zone.style, zone.timeframe);
      if (Date.now() - lastCheck < llmCooldownMs) {
        const remainingSec = Math.round((llmCooldownMs - (Date.now() - lastCheck)) / 1000);
        this.strapi.log.info(
          `[PriceEngine] ⏳ Cooldown active for zone ${zone.strategyId} user ${zone.userId} — ${Math.round(remainingSec / 60)}min ${remainingSec % 60}s remaining`
        );
        // Emituj Cooldown događaj frontendu
        if (zone.userId) {
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'cooldown',
            status: 'active',
            pair: zone.pair,
            timeframe: zone.timeframe,
            remainingSec,
            message: `⏳ Cooldown active for ${zone.pair} — ${Math.round(remainingSec / 60)}min ${remainingSec % 60}s remaining`,
            timestamp: Date.now(),
          });
        }
        continue;
      }
      this.lastLLMCheck.set(cooldownKey, Date.now());

      this.strapi.log.info(
        `[PriceEngine] 🤖 Calling LLM for ${zone.pair} ${zone.zoneDirection} | Zone: ${zone.entryZoneMin}-${zone.entryZoneMax} | Candle: O=${candleEvent.candle.open} H=${candleEvent.candle.high} L=${candleEvent.candle.low} C=${candleEvent.candle.close}`
      );

      // Emituj LLM Calling događaj frontendu
      if (zone.userId) {
        this.emitSocketEvent('price-engine:log', {
          userId: zone.userId,
          phase: 'phase3',
          status: 'llm_calling',
          pair: zone.pair,
          timeframe: zone.timeframe,
          zoneMin: zone.entryZoneMin,
          zoneMax: zone.entryZoneMax,
          candle: {
            open: candleEvent.candle.open,
            high: candleEvent.candle.high,
            low: candleEvent.candle.low,
            close: candleEvent.candle.close,
          },
          message: `🤖 Calling LLM for ${zone.pair} ${zone.zoneDirection}`,
          timestamp: Date.now(),
        });
      }

      // ============================================
      // HARD LIMIT: Proveri otvorene pozicije pre LLM poziva
      // ============================================
      try {
        const { getOpenPositions } = await import('../api/ai-trader/services/ai-trader.js');
        const openPositions = await getOpenPositions(this.strapi, zone.userId, zone.environment);

        if (openPositions.length > 0) {
          // Poredimo po EPIC-u (Capital-ov interni kod) jer je to jedinstven
          // i isti je u zone.epic i position.epic.
          // getOpenPositions sada vraća `epic` (instrument epic) i `pair`
          // (market.instrumentName) i `positionId` (dealId — samo kao fallback).
          const epicLower = zone.epic?.toLowerCase();
          const pairNormalized = zone.pair?.toLowerCase().replace('/', '');

          // Normalizuj epic za uporedjivanje (ukloni CS.D. prefiks, .TODAY/.SPOT sufiks)
          const normalizeEpic = (epic: string): string =>
            epic.toUpperCase().replace(/^CS\.D\./, '').replace(/\.(?:TODAY|SPOT|WEEKLY|MONTHLY)\..+$/, '');

          const positionOnThisPair = openPositions.find(
            (pos: any) => {
              const posEpic = normalizeEpic(pos.epic || '');
              const posPair = (pos.pair || '').toLowerCase().replace(/\s/g, '');
              const posPairNormalized = posPair.replace('/', '');
              const posDealId = (pos.positionId || '').toLowerCase();

              // 1. PRVI POKUŠAJ: match epic (najpouzdanije)
              if (epicLower && posEpic) {
                const zoneEpicNorm = normalizeEpic(zone.epic || '');
                if (zoneEpicNorm === posEpic) return true;
                if (zoneEpicNorm.includes(posEpic) || posEpic.includes(zoneEpicNorm)) return true;
              }

              // 2. Match normalized pair name (bez "/")
              if (pairNormalized && posPairNormalized.includes(pairNormalized)) return true;

              // 3. Fallback: match original posPair i dealId
              if (pairNormalized && (posPair.includes(pairNormalized) || posPairNormalized.includes(pairNormalized))) return true;
              if (epicLower && (posDealId.includes(epicLower) || epicLower.includes(posDealId))) return true;

              return false;
            }
          );

          if (positionOnThisPair) {
            this.strapi.log.info(`[PriceEngine] ⏸️ ${zone.pair}: Open position detected (${positionOnThisPair.direction} ${positionOnThisPair.size}) - skipping LLM`);

            if (zone.userId) {
              this.emitSocketEvent('price-engine:log', {
                userId: zone.userId,
                phase: 'phase3',
                status: 'skipped_position_open',
                pair: zone.pair,
                timeframe: zone.timeframe,
                message: `⏸️ ${zone.pair}: Open position detected - waiting for close`,
                timestamp: Date.now(),
              });
            }
            continue;
          }
        }
      } catch (err: any) {
        // FAIL-CLOSED — same rule as the Auto-Trader: when the open-position state
        // cannot be read we do not know if a position is live on this pair. Skipping the
        // zone is the only safe choice; sending the order could open a SECOND position on
        // the same instrument. The next candle/tick retries the lookup.
        this.strapi.log.warn(
          `[PriceEngine] ⛔ Could not read open positions for ${zone.pair} (${err.message}) — ` +
          `skipping this zone instead of risking a duplicate entry.`
        );
        if (zone.userId) {
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase3',
            status: 'skipped_position_unknown',
            pair: zone.pair,
            timeframe: zone.timeframe,
            message: `⛔ ${zone.pair}: could not verify open positions — skipping (no duplicate-entry risk taken).`,
            timestamp: Date.now(),
          });
        }
        continue;
      }
      // ============================================
      // KRAJ HARD LIMIT
      // ============================================

      // Live spread (ask - bid) iz TICK-a: node ga koristi kao donji prag za SL
      // (min × spread) i za costR filter. Bez toga scalping ne zna koliko ulaz košta.
      const liveSpread = Math.abs(Number(tick?.ask) - Number(tick?.bid));

      const llmResult = await this.callLLMForConfirmation(
        zone, candleEvent, Number.isFinite(liveSpread) && liveSpread > 0 ? liveSpread : undefined
      );

      // Note: `this.stats.llmCalls` se nowa inkrementira u callLLMForConfirmation
      // (na mestu stvarnog callLLM poziva), tako da node-accept/node-reject
      // odluke BEZ LLM poziva ne povećavaju broj LLM poziva.

      if (!llmResult.setupValid) {
        this.strapi.log.info(
          `[PriceEngine] ❌ LLM rejected setup for ${zone.pair}: ${llmResult.reasoning?.substring(0, 100)}`
        );
        // Emituj LLM Rejected događaj frontendu
        if (zone.userId) {
          const fullReasoning = llmResult.reasoning || '';
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase3',
            status: 'llm_rejected',
            pair: zone.pair,
            timeframe: zone.timeframe,
            direction: null,
            confidence: 0,
            reasoning: fullReasoning.substring(0, 200),
            message: `❌ LLM rejected setup for ${zone.pair}: ${fullReasoning.substring(0, 100)}`,
            timestamp: Date.now(),
          });
          // Emituj poseban ai-reasoning event za Phase 3 (kompletan LLM reasoning)
          this.emitSocketEvent('price-engine:ai-reasoning', {
            userId: zone.userId,
            phase: 'phase3',
            type: 'llm_rejected',
            pair: zone.pair,
            timeframe: zone.timeframe,
            direction: null,
            confidence: 0,
            reasoning: fullReasoning,
            summary: `❌ LLM rejected ${zone.pair}: ${fullReasoning.substring(0, 100)}`,
            thinkingSteps: llmResult.thinkingSteps,
            timestamp: Date.now(),
          });
        }
        continue; // LLM nije potvrdio — preskoči
      }

      this.stats.phase3Passed++;

      // ============================================
      // CONFIDENCE GATE — nijedan trejd ispod korisnikovog praga
      // ============================================
      // Parity sa auto-trader.ts. Do sada `confidence` u PE-u nije blokirao
      // ulaz (koristio se samo za izbor RR-a pri `>= 60`), pa je setup sa
      // `setupValid: true` i confidence 20 išao na broker. Prag je per-user
      // (`ai_trader_min_confidence`, default 75) i čita se LIVE.
      // Prag je pročitan u funnel-u (`callLLMForConfirmation`), ali to je drugi
      // scope — gate ga mora pročitati sam. Jedan PK lookup po trejdu je jeftin,
      // a pogrešan redosled (gate pre funnel-a) bi ga učinio mrtvim kodom.
      const peMinConfidence = await resolveUserMinConfidence(this.strapi, zone.userId);
      const peConfidenceVerdict = evaluateConfidence({
        confidence: llmResult.confidence,
        minConfidence: peMinConfidence,
        source: 'llm',
      });
      if (!peConfidenceVerdict.pass) {
        this.strapi.log.info(
          `[PriceEngine] 🔒 Confidence gate SKIP ${zone.pair} ${zone.zoneDirection}: ${peConfidenceVerdict.reason}`
        );
        if (zone.userId) {
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase3',
            status: 'confidence_below_min',
            pair: zone.pair,
            timeframe: zone.timeframe,
            direction: zone.zoneDirection,
            confidence: peConfidenceVerdict.confidence ?? undefined,
            strategyName: zone.strategyName,
            message: `🔒 Skipped ${zone.pair}: ${peConfidenceVerdict.reason}`,
            timestamp: Date.now(),
          });
          this.emitSocketEvent('price-engine:ai-reasoning', {
            userId: zone.userId,
            phase: 'phase3',
            type: 'llm_rejected',
            pair: zone.pair,
            timeframe: zone.timeframe,
            strategyName: zone.strategyName,
            direction: zone.zoneDirection,
            confidence: peConfidenceVerdict.confidence ?? undefined,
            reasoning: peConfidenceVerdict.reason,
            rejectSource: 'confidence',
            rejectCategory: 'confidence_below_min',
            timestamp: Date.now(),
          });
        }
        continue;
      }

      // ============================================
      // NEWS GUARD — pre izvršenja trejda
      // ============================================
      // Node + LLM su prihvatili setup. Ako je visoko-imaktan ekonomski događaj
      // blizu ulaza, ne ulazimo u trejd.
      let newsBlocked = false;
      let newsReason = '';
      try {
        // News Guard — proveri high-impact news oko entry-a. Automatski preskače
        // kada korisnik nije uključio News Guard ili nema Finnhub ključ.
        const { getNewsGuardVerdict } = await import('./news-filter.js');
        const verdict = await getNewsGuardVerdict(this.strapi, zone.userId, zone.pair);
        if (verdict.hasHighImpact) {
          const events = verdict.blockingEvents.map((e: any) => `${e.country} ${e.event}`).join(', ');
          newsBlocked = true;
          newsReason = `High-impact news near entry: ${events}`;
          this.strapi.log.warn(`[PriceEngine] 🗞️ News Guard: ${newsReason}`);
        }
      } catch {
        // news-filter nije dostupan — nastavi bez news-guard-a (soft-degrade).
      }

      // High-impact news near entry → do not enter (News Guard).
      if (newsBlocked) {
        this.strapi.log.warn(`[PriceEngine] 🗞️ News Guard block ${zone.pair}: ${newsReason}`);
        if (zone.userId) {
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase3',
            status: 'news_blocked',
            pair: zone.pair,
            timeframe: zone.timeframe,
            message: `🗞️ Blocked: ${newsReason}`,
            timestamp: Date.now(),
          });
        }
        continue;
      }

      // ============================================
      // LOST-SETUP MEMORY — avoid repeating a losing setup
      // --------------------------------------------
      // Silent, losses-only learning. If this EXACT setup (same signature key)
      // was already closed at a loss, skip the entry to prevent a repeat loss.
      // A merely SIMILAR setup is NOT skipped — it only trims confidence. This
      // never hard-blocks the system; it just avoids repeating a known mistake.
      // ============================================
      let lostBlocked = false;
      // Kept outside the try so the user-rules check below can reuse the same
      // signature instead of rebuilding it.
      let liveSigForRules: any = null;
      try {
        const { checkLostTradeMemory } = await import('./learning-engine.js');
        const { buildSetupSignature, signatureKey } = await import('./setup-signature.js');
        // Build the candidate signature from the SAME real candle window the node
        // used at decision time (carried on llmResult.candles). The old
        // readRecentCachedCandles() returned [] in live (the backtest-candle cache
        // is no longer filled), degrading every signature to a single candle.
        const currentCandle = {
          open: candleEvent.candle.open,
          high: candleEvent.candle.high,
          low: candleEvent.candle.low,
          close: candleEvent.candle.close,
          volume: candleEvent.candle.volume,
        };
        const recent = (llmResult.candles && llmResult.candles.length > 0)
          ? llmResult.candles
          : [];
        const window = recent.length > 0
          ? [...recent, currentCandle].slice(-30)
          : [currentCandle];
        const liveSig = buildSetupSignature(window, {
          strategy: zone.strategyName,
          pair: zone.pair,
          timeframe: zone.timeframe,
          direction: (llmResult.direction as 'BUY' | 'SELL') || 'BUY',
          entry: 0,
          stopLoss: 0,
          fallbackRR: 0,
        });
        // Reused by the user-rules check below.
        liveSigForRules = liveSig;

        const lost = await checkLostTradeMemory(this.strapi, zone.userId, liveSig);

        if (lost.matched && lost.exact) {
          // Identical setup already lost before → skip this entry.
          lostBlocked = true;
          const reason = `Trade rejected: an identical setup was lost before — avoiding a repeat loss.`;
          this.strapi.log.warn(`[PriceEngine] 🛑 ${zone.pair}: ${reason} (matched "${lost.title}")`);
          if (zone.userId) {
            this.emitSocketEvent('price-engine:log', {
              userId: zone.userId,
              phase: 'phase3',
              status: 'loss_history_blocked',
              pair: zone.pair,
              timeframe: zone.timeframe,
              message: `🛑 ${reason}`,
              signatureKey: signatureKey(liveSig),
              timestamp: Date.now(),
            });
            // AI REASONING polje mora prikazati ODBIJANJE, a ne "approved" — jer je
            // Node tiho odbio trejd zbog istorije gubitka.
            this.emitSocketEvent('price-engine:ai-reasoning', {
              userId: zone.userId,
              phase: 'phase3',
              type: 'llm_rejected',
              pair: zone.pair,
              timeframe: zone.timeframe,
              strategyName: zone.strategyName,
              direction: llmResult.direction,
              confidence: 0,
              reasoning: reason,
              timestamp: Date.now(),
            });
          }
        } else if (lost.matched) {
          // Similar (not identical) past loss → keep the trade but size conservatively.
          const original = llmResult.confidence || 0;
          llmResult.confidence = Math.max(0, original - 10);
          this.strapi.log.warn(
            `[PriceEngine] ⚠️ Similar to a past loss "${lost.title}": confidence ${original}% -> ${llmResult.confidence}%. Not blocking — sizing conservatively.`
          );
          if (zone.userId) {
            this.emitSocketEvent('price-engine:log', {
              userId: zone.userId,
              phase: 'phase3',
              status: 'loss_history_similar',
              pair: zone.pair,
              timeframe: zone.timeframe,
              message: `⚠️ Similar to a past losing setup — confidence reduced. Not blocking.`,
              timestamp: Date.now(),
            });
          }
        }
        if (lostBlocked) continue;
      } catch (sigErr: any) {
        // Loss-history check must never break normal operation — soft-degrade.
        this.strapi.log.warn(`[PriceEngine] ⚠️ Loss-history check skipped: ${sigErr.message}`);
      }
      // ============================================

      // ============================================
      // USER TRADE RULES — authoritative, user-authored
      // --------------------------------------------
      // The user's own rules (Discipline page) outrank the AI-derived loss memory.
      // A 'block' rule stops the entry outright; a 'warning' just annotates it.
      // Runs AFTER the loss gate so a user rule is what the user sees as the reason.
      // ============================================
      try {
        const { checkTradeRules, recordRuleTrigger } = await import('./rules-engine.js');

        const ruleHit = await checkTradeRules(this.strapi, zone.userId, {
          pair: zone.pair,
          direction: (llmResult.direction as 'BUY' | 'SELL') || 'BUY',
          strategy: zone.strategyName,
          signature: liveSigForRules,
        });

        if (ruleHit.matched) {
          if (ruleHit.severity === 'block') {
            const reason = `Trade blocked by your rule: ${ruleHit.reason}.`;
            this.strapi.log.warn(
              `[PriceEngine] 🚫 ${zone.pair}: ${reason} (rule "${ruleHit.title}")`
            );
            if (zone.userId) {
              this.emitSocketEvent('price-engine:log', {
                userId: zone.userId,
                phase: 'phase3',
                status: 'user_rule_blocked',
                pair: zone.pair,
                timeframe: zone.timeframe,
                message: `🚫 ${reason}`,
                ruleTitle: ruleHit.title,
                timestamp: Date.now(),
              });
              // The AI reasoning panel must show the REJECTION, not "approved".
              this.emitSocketEvent('price-engine:ai-reasoning', {
                userId: zone.userId,
                phase: 'phase3',
                type: 'llm_rejected',
                pair: zone.pair,
                timeframe: zone.timeframe,
                strategyName: zone.strategyName,
                direction: llmResult.direction,
                confidence: 0,
                reasoning: reason,
                timestamp: Date.now(),
              });
            }
            if (ruleHit.ruleId !== undefined) recordRuleTrigger(this.strapi, ruleHit.ruleId);
            continue;
          }

          // Warning rule: keep the trade, annotate it.
          this.strapi.log.info(
            `[PriceEngine] ⚠️ Rule warning for ${zone.pair}: ${ruleHit.reason} (rule "${ruleHit.title}")`
          );
          if (zone.userId) {
            this.emitSocketEvent('price-engine:log', {
              userId: zone.userId,
              phase: 'phase3',
              status: 'user_rule_warning',
              pair: zone.pair,
              timeframe: zone.timeframe,
              message: `⚠️ Your rule applies: ${ruleHit.reason}. Proceeding.`,
              ruleTitle: ruleHit.title,
              timestamp: Date.now(),
            });
          }
          if (ruleHit.ruleId !== undefined) recordRuleTrigger(this.strapi, ruleHit.ruleId);
        }
      } catch (ruleErr: any) {
        // Rules must never break trading — soft-degrade.
        this.strapi.log.warn(`[PriceEngine] ⚠️ Trade-rules check skipped: ${ruleErr.message}`);
      }
      // ============================================

      // ============================================
      // FAZA 4: Backend računa SL/TP/Size i izvršava trade
      // ============================================
      this.strapi.log.info(
        `[PriceEngine] ✅ LLM CONFIRMED setup for ${zone.pair} ${llmResult.direction} | ` +
        `Confidence: ${llmResult.confidence}% | Reasoning: ${llmResult.reasoning?.substring(0, 200)}`
      );

      // Emituj LLM Confirmed događaj frontendu
      if (zone.userId) {
        const fullReasoning = llmResult.reasoning || '';
        this.emitSocketEvent('price-engine:log', {
          userId: zone.userId,
          phase: 'phase3',
          status: 'llm_confirmed',
          pair: zone.pair,
          timeframe: zone.timeframe,
          direction: llmResult.direction,
          confidence: llmResult.confidence,
          reasoning: fullReasoning.substring(0, 200),
          message: `✅ LLM CONFIRMED ${zone.pair} ${llmResult.direction} (${llmResult.confidence}% confidence)`,
          timestamp: Date.now(),
        });
        // Emituj poseban ai-reasoning event za Phase 3 (kompletan LLM reasoning)
        this.emitSocketEvent('price-engine:ai-reasoning', {
          userId: zone.userId,
          phase: 'phase3',
          type: 'llm_confirmed',
          pair: zone.pair,
          timeframe: zone.timeframe,
          direction: llmResult.direction,
          confidence: llmResult.confidence,
          reasoning: fullReasoning,
          summary: `✅ LLM CONFIRMED ${zone.pair} ${llmResult.direction} (${llmResult.confidence}% confidence)`,
          thinkingSteps: llmResult.thinkingSteps,
          // Trade data for Suggested Trade card
          entryZoneMin: zone.entryZoneMin,
          entryZoneMax: zone.entryZoneMax,
          stopLoss: llmResult.stopLoss,
          takeProfit: llmResult.takeProfit,
          strategyName: zone.strategyName,
          // Planned R:R — manual (from the strategy) if set, otherwise the dynamic
          // target the engine will aim for. Shown in the AI reasoning panel.
          riskReward: zone.riskRewardRatio ?? null,
          timestamp: Date.now(),
        });
      }

      try {
        // ============================================
        // DAILY TRADE LIMIT CHECK — pre izvršenja trejda
        // ============================================
        // Ponovo proveri limit pre nego što se trejd izvrši, jer je moguće
        // da je druga zona za istog korisnika već izvršila trejd u ovom tick ciklusu.
        if (zone.autoExecute) {
          const hasReachedLimit = await this.hasReachedDailyTradeLimit(zone.userId);
          if (hasReachedLimit) {
            usersToSkip.add(zone.userId);
            this.strapi.log.warn(
              `[PriceEngine] ⏸️ User ${zone.userId}: daily trade limit reached (re-checked before executeTrade). Trade skipped.`
            );
            this.emitSocketEvent('price-engine:log', {
              userId: zone.userId,
              phase: 'daily_limit',
              status: 'reached',
              pair: zone.pair,
              timeframe: zone.timeframe,
              message: `⏸️ Daily trade limit reached — trade skipped (pre-execution check)`,
              timestamp: Date.now(),
            });
            continue; // Preskoči ovu zonu, idi na sledeću
          }
        }
        // ============================================
        // KRAJ DAILY TRADE LIMIT CHECK
        // ============================================

        // ============================================
        // HARD LIMIT: Ponovo proveri otvorene pozicije pre egzekucije
        // ============================================
        // Iako smo već proverili pre LLM poziva, pozicija se mogla
        // otvoriti u međuvremenu (dok je LLM analizirao).
        try {
          const { getOpenPositions } = await import('../api/ai-trader/services/ai-trader.js');
          const openPositionsCheck = await getOpenPositions(this.strapi, zone.userId, zone.environment);

          if (openPositionsCheck.length > 0) {
            const epicLower = zone.epic?.toLowerCase();
            const pairNormalized = zone.pair?.toLowerCase().replace('/', '');

            // Normalizuj epic za uporedjivanje (ukloni CS.D. prefiks, .TODAY/.SPOT sufiks)
            const normalizeEpic = (epic: string): string =>
              epic.toUpperCase().replace(/^CS\.D\./, '').replace(/\.(?:TODAY|SPOT|WEEKLY|MONTHLY)\..+$/, '');

            const positionOnThisPair = openPositionsCheck.find(
              (pos: any) => {
                const posEpic = normalizeEpic(pos.epic || '');
                const posPair = (pos.pair || '').toLowerCase().replace(/\s/g, '');
                const posPairNormalized = posPair.replace('/', '');
                const posDealId = (pos.positionId || '').toLowerCase();

                // 1. PRVI POKUŠAJ: match epic (najpouzdanije)
                if (epicLower && posEpic) {
                  const zoneEpicNorm = normalizeEpic(zone.epic || '');
                  if (zoneEpicNorm === posEpic) return true;
                  if (zoneEpicNorm.includes(posEpic) || posEpic.includes(zoneEpicNorm)) return true;
                }

                // 2. Match normalized pair name (bez "/")
                if (pairNormalized && posPairNormalized.includes(pairNormalized)) return true;

                // 3. Fallback: match original posPair i dealId
                if (pairNormalized && (posPair.includes(pairNormalized) || posPairNormalized.includes(pairNormalized))) return true;
                if (epicLower && (posDealId.includes(epicLower) || epicLower.includes(posDealId))) return true;

                return false;
              }
            );
            if (positionOnThisPair) {
              this.strapi.log.warn(`[PriceEngine] ⏭️ ABORTING trade for ${zone.pair}: position opened during LLM analysis`);
              if (zone.userId) {
                this.emitSocketEvent('price-engine:log', {
                  userId: zone.userId,
                  phase: 'phase4',
                  status: 'aborted_position_open',
                  pair: zone.pair,
                  timeframe: zone.timeframe,
                  message: `⏭️ Aborted ${zone.pair}: position opened during analysis`,
                  timestamp: Date.now(),
                });
              }
              continue;
            }
          }
        } catch {
          // Ignoruj - nastavi sa egzekucijom
        }
        // ============================================
        // KRAJ HARD LIMIT
        // ============================================

        await this.executeTrade(
          zone,
          llmResult.direction || 'BUY',
          tick,
          candleEvent,
          llmResult
        );
        this.stats.phase4Executed++;
        // Emituj Phase 4 success događaj frontendu
        if (zone.userId) {
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase4',
            status: 'trade_executed',
            pair: zone.pair,
            timeframe: zone.timeframe,
            direction: llmResult.direction,
            message: `🚀 Phase 4: Trade EXECUTED for ${zone.pair} ${llmResult.direction} | Strategy: ${zone.strategyName || 'n/a'}`,
            strategyName: zone.strategyName,
            timestamp: Date.now(),
          });
        }
      } catch (err: any) {
        this.strapi.log.error(
          `[PriceEngine] ❌ Trade execution failed for ${zone.pair}: ${err.message}`
        );
        // Emituj Phase 4 failure događaj frontendu
        if (zone.userId) {
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase4',
            status: 'execution_failed',
            pair: zone.pair,
            timeframe: zone.timeframe,
            direction: llmResult.direction,
            error: err.message,
            message: `❌ Phase 4: Trade execution FAILED for ${zone.pair}: ${err.message}`,
            timestamp: Date.now(),
          });
        }
      }
    }
  }

  /**
   * FAZA 0: AI validacija zona — pokreće se nakon učitavanja strategija.
   *
   * Za svaku strategiju sa zonama, poziva LLM da:
   * 1. Detektuje stil trgovanja iz opisa (swing, day, S&D, S&R, combined)
   * 2. Validira zone protiv realnih tržišnih nivoa (S&D, S/R, EMA)
   * 3. Oceni zone (A/B/C)
   * 4. Sačuva analizu u bazi
   *
   * Ovo je fire-and-forget — ne blokira normalan rad Price Engine-a.
   */
  public async runZoneValidation(
    strapi: any,
    userId: number,
    user: any,
    zones: ActiveZone[],
    strategies: any[],
    manualTrigger: boolean = false
  ): Promise<{ analyzed: number; skipped: number }> {
    let analyzedCount = 0;
    let skippedCount = 0;

    // Grupiši zone po strategiji
    const zonesByStrategy = new Map<string, { strategy: any; zones: ActiveZone[] }>();
    for (const zone of zones) {
      if (!zonesByStrategy.has(zone.strategyId)) {
        const strategy = strategies.find((s: any) => s.id === zone.strategyId || s.id === zone.strategyId);
        if (!strategy) continue;
        zonesByStrategy.set(zone.strategyId, { strategy, zones: [] });
      }
      zonesByStrategy.get(zone.strategyId)!.zones.push(zone);
    }

    for (const [sid, { strategy, zones: zonesForStrategy }] of zonesByStrategy) {
      // Proveri da li je već analizirano (keš)
      const existingAnalysis = strategy.aiZoneAnalysis;
      if (existingAnalysis) {
        if (manualTrigger) {
          // Ručna validacija — keš 1h umesto 6h
          const oneHour = 60 * 60 * 1000;
          const diff = Date.now() - existingAnalysis.lastAnalyzed;
          if (diff < oneHour) {
            const remainingMin = Math.ceil((oneHour - diff) / 60000);
            this.strapi.log.info(`[PriceEngine] ⏭️ Phase 0 manual validation too soon for strategy "${strategy.title}": wait ${remainingMin}min`);
            // Ne bacamo Error — samo preskačemo ovu strategiju i nastavljamo sa ostalima
            skippedCount++;
            continue;
          }
        } else {
          // Automatska validacija — keš 6h
          if ((Date.now() - existingAnalysis.lastAnalyzed) < 6 * 60 * 60 * 1000) {
            this.strapi.log.info(`[PriceEngine] ⏭️ Phase 0 skipped for strategy "${strategy.title}": already analyzed ${Math.round((Date.now() - existingAnalysis.lastAnalyzed) / 60000)}min ago`);
            skippedCount++;
            continue;
          }
        }
      }

      this.strapi.log.info(`[PriceEngine] 🔍 Phase 0: Analyzing zones for strategy "${strategy.title}"`);

      try {
        const result = await this.callLLMForZoneAnalysis(strapi, userId, strategy, zonesForStrategy);

        if (result) {
          analyzedCount++;
          // Sačuvaj analizu u bazi
          await this.saveZoneAnalysis(strapi, userId, sid, result);

          // Ažuriraj ActiveZone-ove sa ocenama
          for (const zone of zonesForStrategy) {
            const zoneAnalysis = result.zones.find(
              (z: any) => Math.abs(z.min - zone.entryZoneMin) < 0.01 && Math.abs(z.max - zone.entryZoneMax) < 0.01
            );
            if (zoneAnalysis) {
              zone.aiRating = zoneAnalysis.rating;
              zone.aiLastAnalyzed = result.lastAnalyzed;
              zone.confidenceScore = result.overallScore;
            }
          }

          // Ako je autoUpdateZones uključen i ima boljih zona — ažuriraj
          if (strategy.autoUpdateZones && result.zones.some((z: any) => z.suggestedMin !== undefined)) {
            await this.applySuggestedZoneUpdates(strapi, userId, strategy, result);
          }

          // Emituj ai-reasoning event za Phase 0 (zone validation)
          const firstZone = zonesForStrategy[0];
          const zoneDetails = result.zones.map((z: any) =>
            `${firstZone.pair} ${z.rating} zone ${z.min}-${z.max}: ${z.reasoning?.substring(0, 100)}`
          ).join('\n');
          this.emitSocketEvent('price-engine:ai-reasoning', {
            userId,
            phase: 'phase0',
            type: 'zone_validation',
            pair: firstZone.pair,
            timeframe: firstZone.timeframe,
            strategyName: strategy.title,
            overallScore: result.overallScore,
            styleDetected: result.styleDetected,
            summary: result.summary,
            zones: result.zones.map((z: any) => ({
              min: z.min,
              max: z.max,
              rating: z.rating,
              aligned: z.aligned,
              reasoning: z.reasoning,
              suggestedMin: z.suggestedMin,
              suggestedMax: z.suggestedMax,
            })),
            reasoning: `📊 Phase 0 - Zone Validation for "${strategy.title}"\n\nOverall Score: ${result.overallScore}/100\nStyle Detected: ${result.styleDetected}\n\nZone Ratings:\n${zoneDetails}\n\nSummary: ${result.summary}`,
            timestamp: Date.now(),
          });
        }
      } catch (err: any) {
        this.strapi.log.warn(`[PriceEngine] Phase 0 failed for strategy "${strategy.title}": ${err.message}`);
      }
    }

    this.strapi.log.info(`[PriceEngine] Phase 0 complete for user ${userId}: ${analyzedCount} analyzed, ${skippedCount} skipped`);
    return { analyzed: analyzedCount, skipped: skippedCount };
  }

  /**
   * FAZA 0 — Pozovi LLM da validira zone.
   */
  private async callLLMForZoneAnalysis(
    strapi: any,
    userId: number,
    strategy: any,
    strategyZones: ActiveZone[]
  ): Promise<{
    lastAnalyzed: number;
    overallScore: number;
    zones: { min: number; max: number; rating: 'A' | 'B' | 'C'; aligned: boolean; suggestedMin?: number; suggestedMax?: number; reasoning: string }[];
    styleDetected: string;
    summary: string;
  } | null> {
    try {
      const { getUserAiConfig, callLLM } = await import('../api/agent/services/agent.js');
      const { getMarketContext } = await import('../api/agent/services/market-data.js');

      // Dohvati AI config
      let aiConfig = this.aiConfigCache.get(userId);
      if (!aiConfig) {
        try {
          aiConfig = await getUserAiConfig(strapi, userId);
          this.aiConfigCache.set(userId, aiConfig);
        } catch (dbErr: any) {
          strapi.log.warn(`[PriceEngine] Phase 0: DB error fetching AI config for user ${userId}: ${dbErr.message}`);
          return null;
        }
      }

      if (!aiConfig.apiKey) {
        strapi.log.warn(`[PriceEngine] Phase 0: No AI API key for user ${userId}`);
        return null;
      }

      // Dohvati market kontekst za prvi par (sve zone su za isti par)
      const firstZone = strategyZones[0];
      const pair = firstZone.pair;
      const timeframe = firstZone.timeframe;

      // Odredi viši timeframe za multi-timeframe trend analizu
      // 5m → 15m, 15m → 1H, 1H → 4H, 4H → 1D, 1D → nema višeg
      const higherTimeframeMap: Record<string, '15m' | '1H' | '4H' | '1D' | null> = {
        '5m': '15m',
        '15m': '1H',
        '1H': '4H',
        '4H': '1D',
        '1D': null,
      };
      const higherTf = higherTimeframeMap[timeframe] || undefined;

      let marketCtx: any = null;
      try {
        marketCtx = await getMarketContext(
          strapi,
          userId,
          pair,
          (timeframe as '5m' | '15m' | '1H' | '4H' | '1D') || '15m',
          firstZone.environment,
          higherTf || undefined,
          STYLE_ZONE_LOOKBACK[(firstZone.style || '').toLowerCase()] || DEFAULT_ZONE_LOOKBACK
        );
      } catch (err: any) {
        strapi.log.warn(`[PriceEngine] Phase 0: Could not fetch market context: ${err.message}`);
        // Nastavi i bez market context-a — LLM će raditi samo sa opisom
      }

      // Formatiraj zone za prompt
      const zonesStr = strategyZones.map((z, i) => {
        return `Zone ${i + 1}: ${z.entryZoneMin} - ${z.entryZoneMax} (${z.zoneDirection})`;
      }).join('\n');

      // Formatiraj market data
      let marketDataStr = '(Market data unavailable)';
      if (marketCtx) {
        const ema20 = marketCtx.ema20 ? marketCtx.ema20.toFixed(4) : 'N/A';
        const ema50 = marketCtx.ema50 ? marketCtx.ema50.toFixed(4) : 'N/A';
        const vwap = marketCtx.vwap ? marketCtx.vwap.toFixed(4) : 'N/A';
        const rsi = marketCtx.rsi14 ? marketCtx.rsi14.toFixed(1) : 'N/A';

        const supplyStr = marketCtx.supplyZones.length > 0
          ? marketCtx.supplyZones.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join('\n    ')
          : 'None detected';

        const demandStr = marketCtx.demandZones.length > 0
          ? marketCtx.demandZones.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join('\n    ')
          : 'None detected';

        const supportStr = marketCtx.supportLevels.length > 0
          ? marketCtx.supportLevels.map((s: number) => s.toFixed(4)).join(', ')
          : 'None detected';

        const resistanceStr = marketCtx.resistanceLevels.length > 0
          ? marketCtx.resistanceLevels.map((r: number) => r.toFixed(4)).join(', ')
          : 'None detected';

        const highVolumeStr = marketCtx.highVolumeCandles.length > 0
          ? marketCtx.highVolumeCandles.map((c: any) => `${c.direction} @ ${c.price.toFixed(4)} (vol: ${c.volume})`).join('\n    ')
          : 'None detected';

        // Eksplicitni trend opis: gde je cena u odnosu na EMA20 i EMA50
        const priceVsEma20 = typeof marketCtx.ema20 === 'number' && marketCtx.price?.mid
          ? (marketCtx.price.mid > marketCtx.ema20 ? 'ABOVE' : 'BELOW')
          : 'N/A';
        const ema20VsEma50 = typeof marketCtx.ema20 === 'number' && typeof marketCtx.ema50 === 'number'
          ? (marketCtx.ema20 > marketCtx.ema50 ? 'ABOVE' : 'BELOW')
          : 'N/A';

        // Viši timeframe trend
        let higherTfStr = '';
        if (marketCtx.higherTimeframeTrend) {
          const ht = marketCtx.higherTimeframeTrend;
          const htPriceVsEma20 = typeof ht.ema20 === 'number' && typeof ht.currentPrice === 'number'
            ? (ht.currentPrice > ht.ema20 ? 'ABOVE' : 'BELOW')
            : 'N/A';
          const htEma20VsEma50 = typeof ht.ema20 === 'number' && typeof ht.ema50 === 'number'
            ? (ht.ema20 > ht.ema50 ? 'ABOVE' : 'BELOW')
            : 'N/A';
          const htSupply2 = ht.supplyZones?.length
            ? ht.supplyZones.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join(', ')
            : 'N/A';
          const htDemand2 = ht.demandZones?.length
            ? ht.demandZones.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join(', ')
            : 'N/A';
          higherTfStr = `
Higher Timeframe (${ht.timeframe}) Trend: ${ht.trend.toUpperCase()}
  Price is ${htPriceVsEma20} EMA20 | EMA20 is ${htEma20VsEma50} EMA50
  ${ht.timeframe} EMA20: ${typeof ht.ema20 === 'number' ? ht.ema20.toFixed(4) : 'N/A'} | EMA50: ${typeof ht.ema50 === 'number' ? ht.ema50.toFixed(4) : 'N/A'}
  ${ht.timeframe} Supply Zones: ${htSupply2}
  ${ht.timeframe} Demand Zones: ${htDemand2}`;
        }

        marketDataStr = `Trading Pair: ${pair}
Timeframe: ${timeframe}
Current Price: ~${marketCtx.price?.mid?.toFixed(4) || 'N/A'}

--- TREND ANALYSIS ---
Primary (${timeframe}) Trend: ${marketCtx.trend.toUpperCase()}
  Price is ${priceVsEma20} EMA20 (short-term trend)
  EMA20 is ${ema20VsEma50} EMA50 (medium-term trend)
  EMA20: ${ema20} | EMA50: ${ema50} | VWAP: ${vwap} | RSI(14): ${rsi}${higherTfStr}

--- KEY LEVELS ---
Support Levels (price was rejected here multiple times): ${supportStr}
Resistance Levels (price was rejected here multiple times): ${resistanceStr}

Supply Zones (high-volume bearish candles = resistance clusters):
    ${supplyStr}
Demand Zones (high-volume bullish candles = support clusters):
    ${demandStr}

High-Volume Candles (individual institutional candles):
    ${highVolumeStr}

--- RECENT PRICE ACTION ---
Previous Candles (last 5, most recent first):
    ${(marketCtx.candles || []).slice(-6, -1).reverse().map((c: any, i: number) => {
      const dir = c.close > c.open ? 'BULLISH' : 'BEARISH';
      return `[Candle -${i + 1}] O=${c.open.toFixed(4)} H=${c.high.toFixed(4)} L=${c.low.toFixed(4)} C=${c.close.toFixed(4)} ${dir}`;
    }).join('\n    ')}`;
      }

      const systemPrompt = `You are a precise trading zone validation AI. Your ONLY job is to compare user-defined entry zones against REAL market data provided to you, and rate how well they align.

## CRITICAL RULES
1. You NEVER invent or guess market levels. Only use levels EXPLICITLY listed in the MARKET DATA section.
2. You NEVER suggest a zone outside the range of visible data from the MARKET DATA section.
3. If no market level matches a user's zone, you give rating C (Misaligned) — do NOT force a match.
4. You respond ONLY with valid JSON. No markdown, no explanations outside JSON.

## TREND ALIGNMENT (PRIMARY — check this FIRST for every zone)
Before checking any levels, determine if the zone trades WITH or AGAINST the trend.

### How to determine trend direction:
1. **Primary timeframe trend** (the "${timeframe}" chart): Look at the "Primary (${timeframe}) Trend" field. BUY zones should align with BULLISH trend, SELL zones with BEARISH trend.
2. **EMA position**: "Price is ABOVE EMA20" = short-term bullish. "Price is BELOW EMA20" = short-term bearish.
3. **EMA crossover**: "EMA20 is ABOVE EMA50" = medium-term bullish. "EMA20 is BELOW EMA50" = medium-term bearish.
4. **Higher timeframe alignment** (if available): Check if the higher timeframe trend CONFIRMS or CONTRADICTS the primary trend.
   - If BOTH timeframes agree (e.g., both BULLISH) → strong trend alignment
   - If they CONTRADICT (e.g., 15m BULLISH but 1H BEARISH) → primary trend is a pullback/correction against larger trend → be cautious

### Rating rules for trend alignment:

**TREND-ALIGNED zones (e.g., BUY zone in BULLISH trend, SELL zone in BEARISH trend):**
- Can achieve A or B rating depending on level alignment (see LEVEL HIERARCHY below)
- A BUY zone in BULLISH trend at a Demand zone = BEST possible setup → A
- A SELL zone in BEARISH trend at a Supply zone = BEST possible setup → A
- Trend-aligned at a Support (for BUY) or Resistance (for SELL) level → A or B

**COUNTER-TREND zones (e.g., BUY zone in BEARISH trend, SELL zone in BULLISH trend):**
- ⚠️ These zones are AGAINST the prevailing trend — they are NOT automatically C.
- **If the zone is placed at a STRONG Supply/Demand zone, Support/Resistance, or EMA level:**
  - Rate it **B (Pending Reversal)** — the zone is well-placed for a potential bounce/reversal
  - Reasoning must include: "Counter-trend but at strong [SUPPLY/DEMAND/SUPPORT/RESISTANCE] level — potential bounce zone. Requires entry confirmation per trader's strategy (check the strategy description for confirmation criteria)."
- **If the zone is NOT at any significant level (random price):**
  - Rate it **C (Misaligned)** — no institutional interest at this level
- **Key insight:** A counter-trend zone at a key S/D level is a VALID bounce setup. The trader is not trying to trade against the trend — they are positioning for a reaction at a known level. This is MEAN REVERSION / BOUNCE TRADING.
- For **Pending Reversal B-rated zones**, DO suggest improvements but keep the zone at the same S/D level if it's well-placed.

**Examples:**
- BEARISH trend, SELL zone at Supply 4010-4020: TREND-ALIGNED → A or B depending on exact level match.
- BULLISH trend, SELL zone at Supply 4050-4060: COUNTER-TREND but at STRONG Supply → B (Pending Reversal - bounce setup).
- BULLISH trend, SELL zone at random 4080-4090 (no level): COUNTER-TREND + no level → C (Misaligned).
- BEARISH trend, BUY zone at Demand 3980-3990: COUNTER-TREND but at STRONG Demand → B (Pending Reversal - bounce setup).

## LEVEL HIERARCHY (check AFTER trend alignment)
Once you've determined trend alignment, check which market levels the zone aligns with:

1. **Supply/Demand Zones** (volume clusters) — MOST IMPORTANT
   - Supply = area where big bearish volume occurred (sellers stepped in) = future resistance
   - Demand = area where big bullish volume occurred (buyers stepped in) = future support
   - These are RANGES (min-max), not single prices

2. **Support/Resistance Levels** (price rejection points)
   - Support = price was rejected upwards multiple times at this level
   - Resistance = price was rejected downwards multiple times at this level
   - These are SINGLE PRICES

3. **EMAs (20, 50)** (dynamic trend levels)
   - EMA20 = short-term trend
   - EMA50 = medium-term trend
   - Price often reacts at these levels

4. **VWAP** (fair value for the day/session)

## TRADING STYLE FOCUS
The trader has defined their style as "${(strategy as any).style || firstZone.style || 'combined'}". Focus on:

- "swing" → EMA20 > EMA50 cross, trend direction, VWAP position relative to price, HIGHER TIMEFRAME trend alignment is critical
- "day_trading" → Supply/Demand zones nearest to current price, VWAP as magnet, RSI extremes
- "s_and_r" → Support and Resistance levels (STRUCTURAL), not EMAs. Market structure breaks.
- "s_and_d" → ONLY Supply/Demand zones from high volume. Ignore S/R and EMAs unless very close.
- "combined" → ALL levels equally important. Cross-reference multiple confirmations.

## RATING CRITERIA (strict — apply AFTER trend check)

### Trend-aligned zones:
- **A (Perfect)** — Zone overlaps (min to max) with a Supply/Demand zone, OR is within 0.1% of a Support/Resistance level or EMA20/50. AND trades WITH the trend.
- **B (Close)** — Zone is within 0.1%-0.3% of a real market level (S/D, S/R, EMA, or VWAP). Trades WITH the trend or neutral.
- **C (Misaligned)** — Zone does NOT align with any level from the market data.

### Counter-trend zones:
- **B (Pending Reversal)** — Zone is counter-trend BUT placed at a STRONG Supply/Demand zone, Support/Resistance level, or EMA. This is a valid bounce/reversal setup. The trader is positioning for a reaction at a known level, not trading blindly against the trend.
- **C (Misaligned)** — Zone is counter-trend AND NOT at any significant market level (random price with no institutional interest). Also applies if zone is in the wrong direction (e.g. BUY zone placed at resistance without any S/D zone).

## SUGGESTING IMPROVEMENTS
- Only suggest if rating is B or C AND there is a clear nearby level from the market data
- Suggested zone boundaries MUST exactly match or be very near (within 0.1%) an existing S/D zone range, S/R level, or EMA
- NEVER suggest a zone that is not supported by the provided market data
- If no good alternative exists, set suggestedMin and suggestedMax to null
- suggestedMin and suggestedMax MUST be different values — a zone must have a range (min < max), never a single price level
- If the only nearby level is a single price (Support/Resistance line, EMA value, VWAP), use it as the CENTER of the zone and add a ±0.1% buffer around it to create a valid range. For example, if Support is at 4013.89, suggest 4012.87 — 4014.91 (4013.89 ± 0.1%).
- For counter-trend C-rated zones (no level match), always suggest moving to the OPPOSITE direction on the trend-aligned side if a strong level exists
- For counter-trend B-rated zones (Pending Reversal), keep the zone at the same S/D level but may suggest tightening the range around the strongest part of the zone`;

      const userPrompt = `## TRADER'S STRATEGY
Title: ${strategy.title || 'Untitled'}
Trading Style: ${(strategy as any).style || firstZone.style || 'Not specified'}
Description:
${strategy.description || 'No description provided'}

## TRADER'S ZONES
${zonesStr}

## MARKET DATA (${pair})
${marketDataStr}

## TASK
Validate EACH of the trader's zones against the MARKET DATA provided above. Follow this order strictly:

### STEP 1 — TREND CHECK (do this FIRST for every zone)
1. What is the primary (${timeframe}) trend? BULLISH, BEARISH, or NEUTRAL?
2. What is the higher timeframe trend (if available)? Does it CONFIRM or CONTRADICT?
3. Does the zone trade WITH the trend or AGAINST it?
   - BUY zone + BULLISH trend = WITH trend ✓
   - SELL zone + BEARISH trend = WITH trend ✓
   - BUY zone + BEARISH trend = AGAINST trend ✗
   - SELL zone + BULLISH trend = AGAINST trend ✗
4. RULE for TREND-ALIGNED zones (WITH trend): These can achieve A or B depending on level alignment.
5. RULE for COUNTER-TREND zones (AGAINST trend):
   - If the zone is at a STRONG Supply/Demand zone, Support/Resistance, or EMA level → **B (Pending Reversal)** — valid bounce setup, requires confirmation
   - If the zone is NOT at any significant level → **C (Misaligned)** — no institutional interest, avoid
6. IMPORTANT: A counter-trend zone at a key level is a VALID bounce setup. The trader places these zones knowing price may react at that level. This is MEAN REVERSION / BOUNCE TRADING — not blindly trading against the trend.

### STEP 2 — LEVEL ALIGNMENT
After determining trend alignment, check:
1. Does it align with a Supply/Demand zone range? (BEST — volume-confirmed)
2. Does it align with a Support or Resistance level? (GOOD — price-rejected)
3. Does it align with EMA20 or EMA50? (OK — dynamic level)
4. Does it align with VWAP? (WEAK — only if nothing else matches)

Respond with this EXACT JSON structure. No other text:
{
  "styleDetected": "${(strategy as any).style || firstZone.style || 'unknown'}",
  "overallScore": <0-100>,
  "summary": "<1-2 sentence summary>",
  "zones": [
    {
      "min": <user's zone min>,
      "max": <user's zone max>,
      "rating": "A" | "B" | "C",
      "aligned": true/false,
      "reasoning": "<explanation referencing SPECIFIC levels from market data, e.g. 'Zone overlaps with Demand zone 1.1040-1.1060 (strong)'>",
      "suggestedMin": <number or null>,
      "suggestedMax": <number or null>
    }
  ]
}`;

      const rawResponse = await callLLM(aiConfig, systemPrompt, userPrompt);
      return this.parseZoneAnalysisResponse(rawResponse);

    } catch (err: any) {
      strapi.log.error(`[PriceEngine] Phase 0 LLM call failed: ${err.message}`);
      return null;
    }
  }

  /**
   * Parsiraj LLM odgovor za zone analizu.
   */
  private parseZoneAnalysisResponse(rawText: string): {
    lastAnalyzed: number;
    overallScore: number;
    zones: { min: number; max: number; rating: 'A' | 'B' | 'C'; aligned: boolean; suggestedMin?: number; suggestedMax?: number; reasoning: string }[];
    styleDetected: string;
    summary: string;
  } | null {
    try {
      let jsonStr = rawText.trim();

      // Ukloni markdown code block
      const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (jsonMatch) jsonStr = jsonMatch[1].trim();

      const firstBrace = jsonStr.indexOf('{');
      const lastBrace = jsonStr.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1) {
        jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
      }

      const parsed = JSON.parse(jsonStr);

      return {
        lastAnalyzed: Date.now(),
        overallScore: typeof parsed.overallScore === 'number' ? Math.min(100, Math.max(0, parsed.overallScore)) : 50,
        zones: Array.isArray(parsed.zones) ? parsed.zones.map((z: any) => ({
          min: typeof z.min === 'number' ? z.min : 0,
          max: typeof z.max === 'number' ? z.max : 0,
          rating: ['A', 'B', 'C'].includes(z.rating) ? z.rating : 'C',
          aligned: z.aligned === true,
          reasoning: z.reasoning || 'No reasoning provided',
          // Validacija: zona mora imati opseg (min !== max), inače ignoriši predlog
          ...(z.suggestedMin !== null && z.suggestedMin !== undefined && z.suggestedMax !== null && z.suggestedMax !== undefined && z.suggestedMin !== z.suggestedMax
            ? { suggestedMin: z.suggestedMin, suggestedMax: z.suggestedMax }
            : {}),
        })) : [],
        // `scalping` MORA biti u listi: bez njega je AI analiza zona vraćala 'unknown'
        // za skalperske strategije i stil se razilazio između validacije i runtime-a.
        styleDetected: (['swing', 'day_trading', 'scalping', 's_and_r', 's_and_d', 'combined'] as string[]).includes(parsed.styleDetected)
          ? parsed.styleDetected : 'unknown',
        summary: parsed.summary || 'No summary provided',
      };
    } catch (err: any) {
      this.strapi.log.error(`[PriceEngine] Failed to parse zone analysis response: ${err.message}`);
      return null;
    }
  }

  /**
   * Sačuvaj AI analizu zona u bazi.
   */
  private async saveZoneAnalysis(
    strapi: any,
    userId: number,
    strategyId: string,
    analysis: any
  ): Promise<void> {
    try {
      const user = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });

      if (!user?.trading_plan?.strategies) return;

      const strategies = [...user.trading_plan.strategies];
      const strategyIndex = strategies.findIndex(
        (s: any) => s.id === strategyId
      );

      if (strategyIndex === -1) return;

      // Dodaj analizu u strategiju (ne prepisuj zone, samo analizu)
      strategies[strategyIndex] = {
        ...strategies[strategyIndex],
        aiZoneAnalysis: {
          lastAnalyzed: analysis.lastAnalyzed,
          overallScore: analysis.overallScore,
          zones: analysis.zones,
          styleDetected: analysis.styleDetected,
          summary: analysis.summary,
        },
      };

      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: userId },
        data: {
          trading_plan: {
            ...user.trading_plan,
            strategies,
          },
        },
      });

      this.strapi.log.info(`[PriceEngine] ✅ Phase 0 analysis saved for strategy "${strategies[strategyIndex].title}"`);
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Failed to save zone analysis: ${err.message}`);
    }
  }

  /**
   * Primeni predložene izmene zona ako je autoUpdateZones uključen.
   */
  private async applySuggestedZoneUpdates(
    strapi: any,
    userId: number,
    strategy: any,
    analysis: any
  ): Promise<void> {
    try {
      const user = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });

      if (!user?.trading_plan?.strategies) return;

      let strategies = [...user.trading_plan.strategies];
      const strategyIndex = strategies.findIndex(
        (s: any) => s.id === strategy.id
      );

      if (strategyIndex === -1) return;

      const currentStrategy = strategies[strategyIndex];
      const currentZones = currentStrategy.zones || [];

      // Proveri koje zone su predložene za ažuriranje
      let updated = false;
      for (const zoneAnalysis of analysis.zones) {
        if (zoneAnalysis.suggestedMin !== undefined && zoneAnalysis.suggestedMax !== undefined && zoneAnalysis.suggestedMin !== zoneAnalysis.suggestedMax) {
          // Pronađi odgovarajuću zonu u strategiji
          const zoneIndex = currentZones.findIndex(
            (z: any) => Math.abs(z.min - zoneAnalysis.min) < 0.01 && Math.abs(z.max - zoneAnalysis.max) < 0.01
          );
          if (zoneIndex !== -1) {
            // Samo ako je predlog značajno drugačiji (>0.1%)
            const minDiff = Math.abs(currentZones[zoneIndex].min - zoneAnalysis.suggestedMin) / currentZones[zoneIndex].min;
            const maxDiff = Math.abs(currentZones[zoneIndex].max - zoneAnalysis.suggestedMax) / currentZones[zoneIndex].max;
            if (minDiff > 0.001 || maxDiff > 0.001) {
              this.strapi.log.info(
                `[PriceEngine] 🔄 Auto-updating zone ${zoneIndex + 1} for strategy "${strategy.title}": ` +
                `${currentZones[zoneIndex].min}-${currentZones[zoneIndex].max} → ` +
                `${zoneAnalysis.suggestedMin}-${zoneAnalysis.suggestedMax}`
              );
              currentZones[zoneIndex] = {
                min: zoneAnalysis.suggestedMin,
                max: zoneAnalysis.suggestedMax,
              };
              updated = true;
            }
          }
        }
      }

      if (updated) {
        strategies[strategyIndex] = {
          ...currentStrategy,
          zones: currentZones,
          aiZoneAnalysis: {
            lastAnalyzed: analysis.lastAnalyzed,
            overallScore: analysis.overallScore,
            zones: analysis.zones,
            styleDetected: analysis.styleDetected,
            summary: analysis.summary,
          },
        };

        await strapi.db.query('plugin::users-permissions.user').update({
          where: { id: userId },
          data: {
            trading_plan: {
              ...user.trading_plan,
              strategies,
            },
          },
        });

        this.strapi.log.info(`[PriceEngine] ✅ Zones auto-updated for strategy "${strategy.title}"`);

        // Osveži zone u memoriji
        const { parseTradingPlan } = await import('./zone-parser.js');
        const freshUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: userId },
        });
        if (freshUser) {
          const accountType = resolveTradingEnvironment(freshUser);
          const freshResult = parseTradingPlan(freshUser, freshUser.trading_plan, accountType as 'demo' | 'real');
          this.removeUserZones(userId);
          for (const zone of freshResult.zones) {
            this.addZone(zone);
          }
          this.strapi.log.info(`[PriceEngine] Zones reloaded for user ${userId} after auto-update`);
        }
      }
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Failed to apply zone updates: ${err.message}`);
    }
  }

  /**
   * Checklist podaci za korisnika (uz Cache, 5 min): broj pending stavki + tekst
   * (pending + već potvrđene) spreman za LLM prompt.
   *
   * Pending stavke prisiljavaju GRAY ZONE (node ih ne ume deterministički
   * proveriti), a njihov TEKST se sada šalje LLM-u kao HARD rejection filter.
   * Ranije se slao SAMO broj, pa LLM nije znao KOJE stavke treba da proveri.
   */
  private async getChecklistData(
    userId: number
  ): Promise<{ pendingCount: number; checklistStr: string }> {
    const cacheKey = `${userId}`;
    const cached = this.checklistCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.CHECKLIST_CACHE_TTL_MS) {
      return { pendingCount: cached.pendingCount || 0, checklistStr: cached.checklistStr || '' };
    }
    try {
      const user = await this.strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });
      const items = (user?.trading_plan?.checklistItems || []) as any[];
      const pendingItems = items
        .filter((item: any) => !item.checked)
        .map((item: any) => String(item.text || '').trim())
        .filter(Boolean);
      const checkedItems = items
        .filter((item: any) => item.checked)
        .map((item: any) => String(item.text || '').trim())
        .filter(Boolean);

      let checklistStr = '';
      if (pendingItems.length > 0) {
        checklistStr =
          "## TRADER'S PRE-TRADE CHECKLIST — HARD REJECTION FILTER\n" +
          'The setup MUST satisfy EVERY item below. If ANY item is NOT satisfied, set setupValid=false.\n' +
          pendingItems.map((t: string) => `- [ ] ${t}`).join('\n');
      }
      if (checkedItems.length > 0) {
        checklistStr +=
          (checklistStr ? '\n\n' : '') +
          '## PRE-TRADE CHECKLIST (already confirmed by the trader)\n' +
          checkedItems.map((t: string) => `- [x] ${t}`).join('\n');
      }

      this.checklistCache.set(cacheKey, {
        pendingCount: pendingItems.length,
        checklistStr,
        timestamp: Date.now(),
      });
      return { pendingCount: pendingItems.length, checklistStr };
    } catch {
      // non-critical — nastavi bez checkliste
      return { pendingCount: 0, checklistStr: '' };
    }
  }

  /**
   * FAZA 3: Pozovi LLM da potvrdi price action retest.
   *
   * Šaljemo LLM-u:
   *   - Informacije o zoni (cenovni opseg, par, timeframe)
   *   - Podatke o zatvorenoj sveći (open, high, low, close)
   */
  private async callLLMForConfirmation(
    zone: ActiveZone,
    candleEvent: CandleCloseEvent,
    /** Live spread (ask - bid) u ceni; prosleđuje se node funnel-u (SL floor + costR). */
    spread?: number
  ): Promise<LLMConfirmation> {
    try {
      const { getUserAiConfig, callLLM } = await import('../api/agent/services/agent.js');

      // Keširan AI config — dohvati iz baze samo jednom po user-u
      let aiConfig = this.aiConfigCache.get(zone.userId);
      if (!aiConfig) {
        try {
          aiConfig = await getUserAiConfig(this.strapi, zone.userId);
          this.aiConfigCache.set(zone.userId, aiConfig);
        } catch (dbErr: any) {
          this.strapi.log.warn(`[PriceEngine] DB error fetching AI config for user ${zone.userId}: ${dbErr.message}`);
          return {
            setupValid: false,
            direction: null,
            reasoning: `AI config temporarily unavailable: ${dbErr.message}`,
            confidence: 0,
          };
        }
      }

      if (!aiConfig.apiKey) {
        this.strapi.log.warn(`[PriceEngine] No AI API key for user ${zone.userId}`);
        return { setupValid: false, direction: null, reasoning: 'No AI API key configured', confidence: 0 };
      }

      const candle = candleEvent.candle;
      const pair = zone.pair;

      // Odredi smer signala na osnovu price action-a
      const isBullishCandle = candle.close > candle.open;
      const candleBody = Math.abs(candle.close - candle.open);
      const candleWick = candle.high - Math.max(candle.open, candle.close);
      const candleTail = Math.min(candle.open, candle.close) - candle.low;
      const candleRange = candle.high - candle.low;

      // Proveri da li je korisnik već postavio manualni RR u strategiji
      // Ako jeste — ne pitamo LLM za suggestedRR (ušteda tokena)
      const hasManualRR = !!zone.riskRewardRatio && zone.riskRewardRatio > 0;

      // Uzmi opis strategije (candle patterns, entry rules) i prosledi ga LLM-u
      // Ako korisnik nema opis, koristi se samo generička analiza
      const strategyDesc = zone.strategyDescription || '';
      const hasStrategyDesc = strategyDesc.length > 0;

      // Trading style određuje količinu konteksta i instrukcije za LLM
      // Trading style određuje količinu konteksta i instrukcije za LLM
      const style = zone.style || 'day_trading';
      // Broj sveća koje šaljemo LLM-u zavisi od stila (STYLE_LLM_CANDLE_COUNT).
      // NAPOMENA: S/D zone koriste kraći, odvojen prozor (STYLE_ZONE_LOOKBACK) —
      // zone su sveže, a LLM dobija duži kontekst.
      const styleKey = (style || '').toLowerCase();
      const styleCandleCount = STYLE_LLM_CANDLE_COUNT[styleKey] || DEFAULT_LLM_CANDLE_COUNT;

      // Zone boundary touch detection
      const touchedUpperBoundary = candle.high >= zone.entryZoneMax;
      const touchedLowerBoundary = candle.low <= zone.entryZoneMin;
      const closeToUpper = candle.high >= zone.entryZoneMax * 0.999;
      const closeToLower = candle.low <= zone.entryZoneMin * 1.001;

      // Dobavi trend kontekst (EMA, RSI, S/R nivoi, poslednjih 20 sveća) iz Capital.com API-ja
      // Tako LLM može da proceni da li je retest u smeru trenda
      let marketContextStr = '';
      let previousCandlesStr = '';
      let trendInfo = '';
      // Za Node funnel (Opcija B): hvata marketCtx iz scope-a try bloka da bi ga
      // node koristio BEZ LLM-a za hard filtere i klasifikaciju.
      let nodeCtx: {
        candles?: any[];
        trend?: string;
        higherTimeframeTrend?: { trend?: string; timeframe?: string };
        marketCtxAny?: any;
      } | null = null;
      try {
        const { getMarketContext } = await import('../api/agent/services/market-data.js');
        // Odredi viši timeframe za multi-timeframe trend analizu
        // Ako je zone timeframe 5m → viši je 15m, ako je 15m → 1H, itd.
        const higherTimeframeMap: Record<string, '15m' | '1H' | '4H' | '1D'> = {
          '5m': '15m',
          '15m': '1H',
          '1H': '4H',
          '4H': '1D',
        };
        const higherTf = higherTimeframeMap[zone.timeframe] || undefined;

        const marketCtx = await getMarketContext(
          this.strapi,
          zone.userId,
          zone.pair,
          (zone.timeframe as '5m' | '15m' | '1H' | '4H' | '1D') || '15m',
          zone.environment,
          higherTf,  // ← Viši timeframe za multi-timeframe trend analizu
          STYLE_ZONE_LOOKBACK[styleKey] || DEFAULT_ZONE_LOOKBACK,          // ← S/D zone (kratak, svež prozor)
          STYLE_LLM_CANDLE_COUNT[styleKey] || DEFAULT_LLM_CANDLE_COUNT     // ← LLM kontekst (duži prozor)
        );

        if (marketCtx) {
          // Hvataj marketCtx za Node funnel (Opcija B) — node koristi isti
          // kontekst za hard filtere BEZ LLM-a.
          nodeCtx = {
            candles: marketCtx.candles || [],
            trend: marketCtx.trend,
            higherTimeframeTrend: marketCtx.higherTimeframeTrend,
            marketCtxAny: marketCtx,
          };
          // Trend i indikatori
          const ema20 = marketCtx.ema20 ? marketCtx.ema20.toFixed(4) : 'N/A';
          const ema50 = marketCtx.ema50 ? marketCtx.ema50.toFixed(4) : 'N/A';
          const vwap = marketCtx.vwap ? marketCtx.vwap.toFixed(4) : 'N/A';
          const rsi = marketCtx.rsi14 ? marketCtx.rsi14.toFixed(1) : 'N/A';

          // Viši timeframe trend (multi-timeframe analiza)
          let higherTfStr = '';
          if (marketCtx.higherTimeframeTrend) {
            const ht = marketCtx.higherTimeframeTrend;
            const htPriceVsEma20 = typeof ht.ema20 === 'number' && typeof ht.currentPrice === 'number'
              ? (ht.currentPrice > ht.ema20 ? 'ABOVE' : 'BELOW')
              : 'N/A';
            const htEma20VsEma50 = typeof ht.ema20 === 'number' && typeof ht.ema50 === 'number'
              ? (ht.ema20 > ht.ema50 ? 'ABOVE' : 'BELOW')
              : 'N/A';
            const htSupply = ht.supplyZones?.length
              ? ht.supplyZones.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join(', ')
              : 'N/A';
            const htDemand = ht.demandZones?.length
              ? ht.demandZones.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join(', ')
              : 'N/A';
            const htSupport = ht.supportLevels?.length
              ? ht.supportLevels.map((s: number) => s.toFixed(4)).join(', ')
              : 'N/A';
            const htResistance = ht.resistanceLevels?.length
              ? ht.resistanceLevels.map((r: number) => r.toFixed(4)).join(', ')
              : 'N/A';
            higherTfStr = `
Higher Timeframe (${ht.timeframe}) Trend: ${ht.trend.toUpperCase()}
  Price is ${htPriceVsEma20} HT-EMA20 | HT-EMA20 is ${htEma20VsEma50} HT-EMA50
  HT-EMA20: ${typeof ht.ema20 === 'number' ? ht.ema20.toFixed(4) : 'N/A'} | HT-EMA50: ${typeof ht.ema50 === 'number' ? ht.ema50.toFixed(4) : 'N/A'}
  HT Support: ${htSupport} | HT Resistance: ${htResistance}
  HT Supply Zones: ${htSupply}
  HT Demand Zones: ${htDemand}`;
          }

          trendInfo = `--- PRIMARY TIMEFRAME (${zone.timeframe}) ---
Trend: ${marketCtx.trend.toUpperCase()}
EMA20: ${ema20} | EMA50: ${ema50} | VWAP: ${vwap} | RSI(14): ${rsi}
Support Levels: ${marketCtx.supportLevels.length > 0 ? marketCtx.supportLevels.map(s => s.toFixed(4)).join(', ') : 'N/A'}
Resistance Levels: ${marketCtx.resistanceLevels.length > 0 ? marketCtx.resistanceLevels.map(r => r.toFixed(4)).join(', ') : 'N/A'}
Supply Zones (high-volume bearish candles = resistance): ${marketCtx.supplyZones.length > 0 ? marketCtx.supplyZones.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join(', ') : 'N/A'}
Demand Zones (high-volume bullish candles = support): ${marketCtx.demandZones.length > 0 ? marketCtx.demandZones.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join(', ') : 'N/A'}
High-Volume Candles (institutional candles): ${marketCtx.highVolumeCandles.length > 0 ? marketCtx.highVolumeCandles.map((c: any) => `${c.direction} @ ${c.price.toFixed(4)} (vol: ${c.volume})`).join(', ') : 'N/A'}${higherTfStr}`;

          //           Poslednjih N sveća (pre zatvorene) za trend kontekst
          //           Broj = STYLE_CANDLE_COUNT po stilu (scalping=20, day_trading=50, swing=100...)
          //           Isti broj koristi i node za S/D zone — LLM vidi isti kontekst.
          const recentCandles = marketCtx.candles || [];
          if (recentCandles.length > 1) {
            // Uzmi poslednjih styleCandleCount, ali isključi trenutnu (close) candle
            const prevCandles = recentCandles.slice(-(styleCandleCount + 1), -1).reverse();
            previousCandlesStr = prevCandles.map((c: any, i: number) => {
              const dir = c.close > c.open ? 'BULLISH' : 'BEARISH';
              return `    [Candle -${i + 1}] O=${c.open.toFixed(4)} H=${c.high.toFixed(4)} L=${c.low.toFixed(4)} C=${c.close.toFixed(4)} ${dir}`;
            }).join('\n');
          }
        }
      } catch (err: any) {
        this.strapi.log.warn(`[PriceEngine] Could not fetch market context for ${zone.pair}: ${err.message}`);
        // Non-critical — LLM can still evaluate without trend data
      }

      // ================================================
      // NODE FUNNEL (Opcija B) — node prvo obrađuje hard filtere i bira smer.
      // LLM se poziva SAMO u sivoj zoni (kao filter, NIKADA kao donosilac odluke).
      // ================================================
      const nodeEntryPrice = (zone.entryZoneMin + zone.entryZoneMax) / 2;
      const nodeAtr = nodeCtx?.candles && nodeCtx.candles.length > 1
        ? calculateATRFromCandles(nodeCtx.candles, 14)
        : (zone.entryZoneMin + zone.entryZoneMax) / 2 * 0.001;

      // Previous CLOSED candle for the confirmation-candle gate.
      //
      // RANIJE: `prevCandle` se birao po ceni (`lastCtx.close === candleEvent.candle.close`).
      // To je pucalo u DVA smera:
      //   · u pola slučajeva cene se poklope pa `prev` bude ISTA sveća kao `lastCandle`
      //     → `close > prev.close` je nemoguće → gate odbija bez razloga;
      //   · u drugom slučaju `prev` bude pogrešna sveća (jedna preskočena).
      // Sada: nalazimo POZICIJU `lastCandle`-a u kontekstu i uzimamo sveću PRE nje.
      // Ako se ta sveća ne nađe (candleEvent nije iz feed-a), koristimo drugu od kraja.
      const nodeCtxCandles = nodeCtx?.candles || [];
      const prevCandleForGate = findPreviousCandle(nodeCtxCandles, candleEvent?.candle);

      // Pending checklist stavke prisiljavaju GRAY ZONE da ih LLM proveri —
      // node ih ne ume deterministički oproveriti (semantičke su). Ovde uzimamo
      // i TEKST stavki (checklistStr) da ga prosledimo LLM-u u promptu.
      const { pendingCount: pendingChecklist, checklistStr } = await this.getChecklistData(zone.userId);

      // Korisnikov prag pouzdanosti — prosleđuje se funnel-u (ACCEPT ga mora
      // poštovati) i koristi se u confidence gate-u ispod.
      const peMinConfidence = await resolveUserMinConfidence(this.strapi, zone.userId);

      const nodeFunnel = nodeDecisionFunnel({
        direction: zone.zoneDirection,
        entryPrice: nodeEntryPrice,
        atr: nodeAtr,
        // Jačina zone — procenjujemo iz STVARNE širine zone u ATR-u, ne hardkodujemo.
        //
        // Ranije je ovde stajalo `'moderate'`, pa PE nikad nije dobijao +20 za jaku
        // zonu i node confidence je praktično bio zakucan ispod praga 75. `ActiveZone`
        // je korisnički definisan POJAS cena (nema svojstvo `strength`), pa je jedina
        // deterministička mera jačine — koliko je taj pojas uzak u odnosu na ATR:
        // uska zona = precizan nivo = jaka; široka = mutan nivo = slaba.
        zoneStrength: this.assessZoneStrength(zone, nodeAtr),
        primaryTrend: nodeCtx?.trend,
        higherTrend: nodeCtx?.higherTimeframeTrend?.trend,
        targetRR: zone.riskRewardRatio || 2.0,
        lastCandle: candleEvent.candle,
        tradingStyle: zone.style,
        marketCtx: nodeCtx?.marketCtxAny,
        pendingChecklistCount: pendingChecklist,
        // Per-strategy trade-quality gates (opt-in)
        enforceTargetRR: zone.enforceTargetRR === true,
        trendMode: zone.trendMode,
        trendFollowingOnly: zone.trendFollowingOnly === true,
        requireConfirmationCandle: zone.requireConfirmationCandle === true,
        avoidRangingMarket: zone.avoidRangingMarket === true,
        minConfidence: peMinConfidence,
        prevCandle: prevCandleForGate,
        // Scalping filteri: stop mora biti bar min×spread, a trosak (spread/R) ispod maxCostR.
        spread,
      });

      this.strapi.log.info(
        `[PriceEngine] 🧭 Node funnel for ${zone.pair} ${zone.zoneDirection}: ` +
        `classification=${nodeFunnel.classification} | RR 1:${nodeFunnel.actualRR.toFixed(2)} | ${nodeFunnel.reason}`
      );

      // Emituj node decision događaj frontendu — trejder vidi kako node klasifikuje setup
      // (reject / gray_zone / accept) pre nego što se bilo šta dalje desi.
      this.emitSocketEvent('price-engine:log', {
        userId: zone.userId,
        phase: 'phase3',
        status:
          nodeFunnel.classification === 'reject' ? 'node_rejected' :
          nodeFunnel.classification === 'accept' ? 'node_accepted' : 'node_gray_zone',
        // Dijagnostika: mašinski čitljiva kategorija (dnevni rezime u UI)
        rejectCategory: nodeFunnel.rejectCategory,
        rejectSource: nodeFunnel.classification === 'reject' ? 'node' : null,
        // Dijagnostika: smer zone, stil i izvor zone — da se u logu vidi
        // OD KOJE zone i KOG smera dolazi odbijanje (npr. "SELL user vs bullish").
        direction: zone.zoneDirection,
        style: zone.style,
        zoneSource: (zone as any).source || 'user',
        pair: zone.pair,
        timeframe: zone.timeframe,
        message: `Node ${nodeFunnel.classification === 'reject' ? 'rejected' : nodeFunnel.classification === 'accept' ? 'accepted' : 'gray zone'} \
${zone.pair} ${zone.zoneDirection}: ${nodeFunnel.reason} (RR 1:${nodeFunnel.actualRR.toFixed(2)})`,
        timestamp: Date.now(),
      });

      // Node HARD REJECT — ne pozivamo LLM, node odbija.
      if (nodeFunnel.classification === 'reject') {
        return {
          setupValid: false,
          direction: null,
          reasoning: `[Node decision] ${nodeFunnel.reason}`,
          rejectCategory: nodeFunnel.rejectCategory,
          rejectSource: 'node',
          confidence: 0,
        };
      }

      // Node čist ACCEPT — ne pozivamo LLM, node prihvata i bira sve (smer, cene).
      if (nodeFunnel.classification === 'accept') {
        return {
          setupValid: true,
          direction: zone.zoneDirection,
          reasoning: `[Node accept — no LLM] ${nodeFunnel.reason}`,
          confidence: nodeFunnel.confidence,
          stopLoss: nodeFunnel.sltp.stopLoss ?? undefined,
          takeProfit: nodeFunnel.sltp.takeProfit ?? undefined,
          atr: nodeAtr,
          candles: nodeCtx?.candles,
          marketCtx: nodeCtx?.marketCtxAny,
        };
      }

      // ================================================
      // GRAY ZONE — pozovi LLM kao filter. LLM nodlučuje/o cene NE vraća;
      // node PONOVO proverava hard filtere posle LLM odgovora u processTick.
      // ================================================

      // Formatiraj AI zonu validaciju (Phase 0) ako postoji
      let aiZoneContextStr = '';
      if (zone.aiRating && zone.aiLastAnalyzed) {
        const hoursSinceAnalysis = Math.round((Date.now() - zone.aiLastAnalyzed) / 3600000);
        aiZoneContextStr = `\n\n## AI ZONE VALIDATION (Phase 0)
Zone Rating: ${zone.aiRating}${zone.confidenceScore ? ` (score: ${zone.confidenceScore}/100)` : ''}
Last Analyzed: ${hoursSinceAnalysis}h ago`;
      }

      // Trading style instrukcije za LLM — kako da analizira sveće u zavisnosti od stila
      const styleInstructions = (() => {
        switch (style) {
          case 'scalping':
            return `## TRADING STYLE: SCALPING
RULES:
- Focus on IMMEDIATE rejection signals on the candle itself
- Enter on the signal candle itself; do NOT wait for confirmation candles
- Do NOT invent extra confluence: if the zone, direction and candle reaction are valid, APPROVE
- The entry zone is tight; any hesitation from price means skip
- Do NOT judge volume — volume is not available for this instrument type and is already
  accounted for by the spread/cost filter in the system
- Confidence < 60 = skip, no matter what`;
          case 'swing':
            return `## TRADING STYLE: SWING
RULES:
- You receive ${styleCandleCount} candles of context — use ALL of them to assess the full setup
- Look for the Price Action signal that the user wrote in the strategy FIRST
- Then look for CONFIRMATION — the following 1-2 candles must move in the expected direction
- Do NOT judge volume — it is not available for this instrument type and is already
  accounted for by the spread/cost filter in the system
- The entry should come AFTER the PA signal, NEVER on the signal candle itself
- Trend alignment is CRITICAL for swing: reject when the structure clearly contradicts it
- Only approve when you can clearly see: PA signal → confirmation → valid retest of zone`;
          case 's_and_r':
            return `## TRADING STYLE: SUPPORT & RESISTANCE (mean-reversion)
RULES:
- Focus on STRUCTURAL levels (Support/Resistance), NOT EMAs or VWAP
- Price must approach a key S/R level and show a clear rejection (long wick, small body)
- Trading AGAINST the short-term trend FROM a level is this style's NORMAL setup —
  do NOT reject a valid level rejection just because the trend points the other way
- Wait for the candle to close with the rejection before approving
- Higher timeframe S/R levels carry more weight than lower timeframe ones
- Reject only genuine chop: price stuck between two levels with no rejection at either`;
          case 's_and_d':
            return `## TRADING STYLE: SUPPLY & DEMAND (mean-reversion)
RULES:
- Focus ONLY on Supply/Demand zones — ignore S/R and EMAs unless very close
- Price must enter the S/D zone and show a clear rejection pattern (pinbar, engulfing)
- Trading AGAINST the short-term trend FROM a zone is NORMAL for this style —
  do NOT reject a valid zone rejection just because the trend points the other way
- Do NOT judge volume — it is not available for this instrument type; judge the zone by
  the candle reaction itself (how price left the zone)
- The candle must close inside (or just outside) the zone WITH a rejection wick`;
          case 'combined':
            return `## TRADING STYLE: COMBINED
RULES:
- ALL levels are equally important: EMAs, S/R, S/D zones, VWAP
- Cross-reference multiple confirmations before entering
- Do NOT approve if only ONE level confirms and the others clearly contradict
- Do NOT judge volume — it is not available for this instrument type
- If different level types clearly conflict → treat it as chop → DO NOT enter
- Approve when at least 2 level types align with the price action signal`;
          default: // day_trading
            return `## TRADING STYLE: DAY TRADING
RULES:
- You receive ${styleCandleCount} candles of context — analyze the sequence carefully
- Identify the Price Action signal candle (pinbar, engulfing, hammer) within the zone
- Check the FOLLOWING candle(s) for confirmation: did price continue in the expected direction?
- Volume is your PRIMARY filter: low volume = ranging = DO NOT enter under any circumstances
- Moderate volume = cautious entry only if PA signal is clear and trend aligns
- High volume + clear PA signal + confirmation = strong entry
- You may enter on the signal candle itself ONLY if: volume is high, trend is aligned, and the rejection wick is >50% of the candle body
- Otherwise, wait for confirmation: at least 1 candle after the PA signal showing continuation
- The trader's strategy description BELOW overrides these generic rules — follow it exactly`;
        }
      })();

      // Trend verdict koji LLM NE sme da preispituje — node ga je već rešio.
      const llmPrimaryTrend = (nodeCtx?.trend || 'unknown').toLowerCase();
      const llmHigherTrend = (nodeCtx?.higherTimeframeTrend?.trend || 'n/a').toLowerCase();
      const llmHigherTf = nodeCtx?.higherTimeframeTrend?.timeframe || 'n/a';

      const systemPrompt = `You are a professional price action analyst, acting as a TRADE FILTER ONLY.
You analyze candle close data to confirm trade setups.
You ONLY respond with JSON. No markdown, no explanation.

IMPORTANT — YOUR ROLE:
- The system (not you) has ALREADY chosen the trade DIRECTION (BUY or SELL), entry price, SL and TP.
- You do NOT set prices, you do NOT set SL/TP, and you do NOT pick direction.
- You ONLY decide: APPROVE or REJECT this setup. Your "approve" is the system's permission, never a final decision.

Your job: Given a candle that closed inside an entry zone, determine if:
1. The candle shows a valid REJECTION from the zone boundary based on the trader's strategy rules
2. Whether the pre-selected direction (shown in the entry zone) has a valid price action setup
3. The confidence level (0-100) of the setup${!hasManualRR ? `
4. Optionally suggest a Risk:Reward ratio (suggestedRR) based on the candle structure:
   - Strong rejection wick (>50% of candle) + good close → higher RR (e.g., 2.5-3.0)
   - Moderate wick + close inside zone → moderate RR (e.g., 1.5-2.0)
   - Weak close, barely inside zone → lower RR (e.g., 1.0-1.5)
   - Leave null if unsure. Values should be between 1.0 and 5.0.` : ''}

${styleInstructions}

## CRITICAL RULE
The trader has defined their OWN specific candle patterns in the strategy description below.
You MUST follow these patterns EXACTLY when evaluating the setup.
If the trader's description says "pinbar" - look for pinbar characteristics (small body, long wick).
If it says "engulfing" - look for a large body candle with the close beyond the open.
If it says "doji" - look for a very small body candle showing indecision.
Whatever patterns the trader describes, use THOSE patterns as your filter.
Do NOT invent your own patterns. The trader's description is the PRIMARY source of truth.

## HARD REJECTION FILTER — STRATEGY DESCRIPTION & CHECKLIST
The trader's strategy description AND their pre-trade checklist are HARD REJECTION CRITERIA, not suggestions.
- Go through EVERY requirement in the strategy description and EVERY checklist item.
- If the setup fails even ONE listed requirement (e.g. wrong candle pattern, missing confirmation candle, RR below the stated minimum, wrong trend context), you MUST set setupValid=false.
- Do NOT approve a setup that fails a listed rule just because the zone or trend looks good. One failed item = REJECT.
- In the "reasoning" and the "rule_check" step, explicitly name which requirements PASSED and which FAILED.
- ⚠️ USE ONLY THE ITEMS YOU WERE GIVEN. The checklist items are listed below under
  "## TRADER'S PRE-TRADE CHECKLIST". Do NOT invent, infer, paraphrase or extrapolate additional
  rules from the strategy description (for example, do NOT add a "do not trade against the trend"
  rule). If a requirement is not literally written in the strategy description or the checklist
  items below, it does not exist and must not be used to reject.
- ⚠️ TREND IS NOT YOUR DECISION. The system already resolved the trend for the trading timeframe.
  Never reject on trend — see the "TREND — DECIDED BY THE SYSTEM" section above.
${zone.avoidRangingMarket ? `
## MARKET REGIME — AVOID RANGING/CHOPPY (this strategy's rule)
This strategy is set to AVOID ranging/choppy markets. If the price action looks
ranging (flat, oscillating between levels, no directional structure) or choppy
(frequent reversals/whipsaws, no follow-through), you MUST set setupValid=false
regardless of how good the zone looks.` : ''}

## TREND — DECIDED BY THE SYSTEM (DO NOT RE-EVALUATE, DO NOT REJECT ON TREND)
The system has ALREADY resolved the trend. You must NOT recompute it, must NOT reinterpret it
from the EMA numbers, and must NOT reject a setup because of trend direction.

- Trading timeframe trend (${zone.timeframe}): ${llmPrimaryTrend.toUpperCase()}   ← the ONLY trend that matters
- Higher timeframe trend (${llmHigherTf}): ${llmHigherTrend.toUpperCase()}      ← zone/context information ONLY
- System verdict: TREND OK (already validated for the trading timeframe — not your decision)

RULES:
1. If the verdict says the trend is OK, trend is NOT a reason to reject. You may comment on it.
2. The higher timeframe trend must NEVER override or block the trading timeframe. It exists so you
   can judge WHERE zones live and how much room price has — nothing more.
3. Do NOT derive "do not trade against the trend" style rules of your own. A trend conflict is
   already resolved before you are called.
4. Your job on trend is limited to: NAME the trend you were given and move on to price action.

## HIGHER TIMEFRAME CONTEXT (zones & structure only — never an entry filter)
The higher-timeframe data below (zones, S/R, EMAs) is provided so you can see the broader
structure around the level. It is NOT an entry filter and must NEVER be used to reject a setup
or to negate the trading-timeframe entry zone.

### ZONE CONTEXT RULES:
- A rejection candle at a Supply zone (big sell volume) going UP is risky — sellers are there.
- A rejection candle at a Demand zone (big buy volume) going DOWN is risky — buyers are there.
- Strong zones (3x+ median volume) carry more weight than moderate ones.${hasStrategyDesc ? `

## TRADER'S STRATEGY RULES (FOLLOW THESE EXACTLY)
${strategyDesc}` : ''}

## CHAIN OF THOUGHT — STEP-BY-STEP REASONING
Before making your final decision, analyze the setup in these steps and include them in your JSON response.

### REQUIRED STEPS (analyze in this order):
1. **Zone Analysis** — Is the candle inside the entry zone? Did it touch/reject the zone boundary? Is this a valid retest?
2. **Price Action** — What is the candle structure? Does it match the trader's described pattern (pinbar, engulfing, doji, etc)?
3. **Multi-Timeframe Check** — Are primary and higher timeframe trends aligned? If not, is the rejection at a key level?
4. **Rule Check** — Go through the trader's strategy rules one by one. Which pass? Which fail?
5. **Final Decision** — Based on ALL the above, is the setup valid?

### OUTPUT INSTRUCTION
You MUST include a "thinkingSteps" array in your JSON with each step's analysis.

Respond with this EXACT JSON structure:
{
  "setupValid": true/false,
  "direction": "BUY" or "SELL" or null,
  "reasoning": "brief explanation referencing the trader's specific pattern rules",
  "confidence": 0-100${!hasManualRR ? `,
  "suggestedRR": 2.5 or null (optional, based on candle strength)` : ''},
  "thinkingSteps": [
    {
      "step": "zone_analysis",
      "label": "Analiza zone",
      "content": "Detailed analysis of zone interaction...",
      "conclusion": "Zone valid / Zone weak"
    },
    {
      "step": "price_action",
      "label": "Price Action",
      "content": "Analysis of candle structure...",
      "conclusion": "Pattern confirmed / Pattern not confirmed"
    },
    {
      "step": "multi_timeframe",
      "label": "Multi-Timeframe analiza",
      "content": "HT trend analysis and alignment check...",
      "conclusion": "Trends aligned / Trends conflicting - rejection at key level"
    },
    {
      "step": "rule_check",
      "label": "Provera pravila",
      "content": "Rule-by-rule check...",
      "conclusion": "X/Y rules passed"
    },
    {
      "step": "final_decision",
      "label": "Konačna odluka",
      "content": "Summary of all findings...",
      "conclusion": "Confirmed or Rejected based on analysis"
    }
  ]
}`;

      let userPrompt = `## ENTRY ZONE
Pair: ${pair}
Entry Zone: ${zone.entryZoneMin} - ${zone.entryZoneMax}
Timeframe: ${zone.timeframe}
Zone Direction: ${zone.zoneDirection} (expected trade direction)

## CLOSED CANDLE DATA
Open: ${candle.open}
High: ${candle.high}
Low: ${candle.low}
Close: ${candle.close}
Body: ${candleBody.toFixed(2)}
Upper Wick: ${candleWick.toFixed(2)}
Lower Tail: ${candleTail.toFixed(2)}
Range: ${candleRange.toFixed(2)}
Volume: ${candle.volume} ticks
Candle Type: ${isBullishCandle ? 'BULLISH (close > open)' : 'BEARISH (close < open)'}

## PREVIOUS CANDLES (Recent price action context)
${previousCandlesStr || '  (No previous candle data available)'}

## MARKET STRUCTURE & TREND
${trendInfo || '  (Market structure data unavailable)'}${aiZoneContextStr}

## PRICE ACTION ANALYSIS
- Close is ${candle.close >= zone.entryZoneMin && candle.close <= zone.entryZoneMax ? 'INSIDE' : 'OUTSIDE'} the entry zone
- The candle ${touchedUpperBoundary ? 'TOUCHED' : (closeToUpper ? 'came VERY CLOSE to' : 'did NOT touch')} the upper zone boundary (${zone.entryZoneMax})
- The candle ${touchedLowerBoundary ? 'TOUCHED' : (closeToLower ? 'came VERY CLOSE to' : 'did NOT touch')} the lower zone boundary (${zone.entryZoneMin})
- Wick/Body ratio: ${candleBody > 0 ? (Math.max(candleWick, candleTail) / candleBody).toFixed(1) + 'x' : 'N/A'}
- Upper wick ratio: ${candleRange > 0 ? ((candleWick / candleRange) * 100).toFixed(1) : '0'}%
- Lower tail ratio: ${candleRange > 0 ? ((candleTail / candleRange) * 100).toFixed(1) : '0'}%
- Body ratio: ${candleRange > 0 ? ((candleBody / candleRange) * 100).toFixed(1) : '0'}%
${checklistStr ? '\n' + checklistStr + '\n' : ''}
## QUESTION
Does this candle satisfy the trader's strategy rules (described above) AND every pre-trade checklist item?
Judge ONLY price action quality at the entry zone against the trader's patterns.

### CHECKLIST (answer these in your reasoning):
1. ✅ / ❌ Does the candle pattern match the trader's strategy description?
2. ✅ / ❌ Does the setup satisfy EVERY pre-trade checklist item listed above?
3. ✅ / ❌ Is the candle showing a valid rejection / reaction at the entry zone boundary?

Note: trend is NOT part of this checklist — the system already validated it for the trading
timeframe and you must not reject on it.

If ALL checks pass: confirm setupValid=true.
If ANY check fails: setupValid=false, and NAME the exact requirement(s) that failed (using only
requirements that are literally listed in the strategy description or the checklist above).`;

      // Fakticki LLM poziv (gray zone) — broji se u statistiku.
      // Pre-LLM loss-memory hint: if this setup resembles a PAST LOSS, hand the
      // recorded `mistakes` to the LLM so it can weigh avoiding the same error.
      let memoryHint = '';
      try {
        const { checkLostTradeMemory } = await import('./learning-engine.js');
        const { buildSetupSignature } = await import('./setup-signature.js');
        const liveCtx = nodeCtx?.candles?.length
          ? nodeCtx.candles
          : [{ open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: (candle as any).volume }];
        const liveSig = buildSetupSignature(liveCtx, {
          strategy: zone.strategyName,
          pair: zone.pair,
          timeframe: zone.timeframe,
          direction: (zone.zoneDirection as 'BUY' | 'SELL') || 'BUY',
          entry: 0,
          stopLoss: 0,
          fallbackRR: 0,
        });
        const lost = await checkLostTradeMemory(this.strapi, zone.userId, liveSig);
        if (lost.matched) {
          memoryHint =
            'PAST LOSS ON A VERY SIMILAR SETUP' +
            (lost.title ? ` ("${lost.title}")` : '') +
            '. You previously lost on this setup. Recorded mistakes were: ' +
            (lost.mistakes || 'not recorded') +
            '. If this setup is not clearly stronger than before, lean REJECT.';
        }
      } catch (memErr) { /* non-blocking soft-degrade */ }
      if (memoryHint) userPrompt += '\n\n## PAST LOSS MEMORY\n' + memoryHint;

      this.stats.llmCalls++;
      const rawResponse = await callLLM(aiConfig, systemPrompt, userPrompt);
      const llmParsed = this.parseLLMConfirmation(rawResponse);

      // ================================================
      // NODE PONOVO PROVERAVA (Opcija B) — posle LLM-a.
      // LLM-ov "approve" je samo dozvola, NIKADA finalna odluka.
      // Node bira smer (zone.zoneDirection) i ponovo proverava hard filtere.
      // ================================================
      // 1. Smer uvek dolazi od node-a (zone), ne od LLM-a.
      if (llmParsed.setupValid) {
        llmParsed.direction = zone.zoneDirection;
      }

      // 2. NEMA node re-check-a posle LLM-a (uklonjen namerno).
      //
      // Arhitektura je: node (hard filteri) → LLM (da/ne filter) → izvršenje.
      // Node funnel se izvršava JEDNOM, PRE LLM-a, i tada su provereni SVI hard
      // filteri (SL cap, RR, trend, confirmation candle, ranging). Posle LLM-a se
      // ulazi (`lastCandle`, `prevCandle`, `marketCtx`, `atr`) ne menjaju — LLM se
      // poziva unutar istog candle-a — pa je i deterministički re-check davao ISTI
      // rezultat, samo je pravio zabunu i ``node_override_reject`` šum.
      // SL/TP i sizing se ionako ponovo izračunavaju u executeTrade(), a pre samog
      // ordera i dalje stoje: dnevni limit, otvorena pozicija, spread breaker,
      // market hours i provera balansa.

      // Carry the node's real ATR(14) (from the live market-context window) into
      // execution so SL/TP + sizing are volatility-aware.
      if (!llmParsed.atr || llmParsed.atr <= 0) {
        llmParsed.atr = nodeAtr;
      }
      // Carry the live candle window too, so execution builds the setup signature
      // from REAL candles (not the now-unfilled backtest cache).
      if (!llmParsed.candles || llmParsed.candles.length === 0) {
        llmParsed.candles = nodeCtx?.candles || [];
      }
      if (!llmParsed.marketCtx) {
        llmParsed.marketCtx = nodeCtx?.marketCtxAny || undefined;
      }

      return llmParsed;

    } catch (err: any) {
      this.stats.llmErrors++;
      this.strapi.log.error(`[PriceEngine] LLM call failed for zone ${zone.pair}: ${err.message}`);
      return {
        setupValid: false,
        direction: null,
        reasoning: `LLM error: ${err.message}`,
        confidence: 0,
      };
    }
  }

  /**
   * Parsiraj LLM odgovor za Faziu 3.
   */
  private parseLLMConfirmation(rawText: string): LLMConfirmation {
    try {
      let jsonStr = rawText.trim();

      // Ukloni markdown code block ako postoji
      const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (jsonMatch) jsonStr = jsonMatch[1].trim();

      const firstBrace = jsonStr.indexOf('{');
      const lastBrace = jsonStr.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1) {
        jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
      }

      const parsed = JSON.parse(jsonStr);

      // Parsiraj thinkingSteps ako postoje
      let thinkingSteps: ThinkingStep[] | undefined;
      if (Array.isArray(parsed.thinkingSteps)) {
        thinkingSteps = parsed.thinkingSteps.map((step: any) => ({
          step: String(step.step || 'unknown'),
          label: String(step.label || 'Korak'),
          content: String(step.content || ''),
          conclusion: String(step.conclusion || ''),
        }));
      }

      return {
        setupValid: parsed.setupValid === true,
        direction: parsed.direction === 'BUY' ? 'BUY' : parsed.direction === 'SELL' ? 'SELL' : null,
        reasoning: parsed.reasoning || 'No reasoning provided',
        confidence: typeof parsed.confidence === 'number' ? Math.min(100, Math.max(0, parsed.confidence)) : 50,
        // Extrahuj suggestedRR ako ga je LLM vratio (opciono)
        suggestedRR: parsed.suggestedRR && typeof parsed.suggestedRR === 'number' && parsed.suggestedRR > 0
          ? Math.min(Math.max(parsed.suggestedRR, 1.0), 5.0)
          : undefined,
        // Chain of Thought koraci
        thinkingSteps,
      };
    } catch {
      return {
        setupValid: false,
        direction: null,
        reasoning: 'Failed to parse LLM response',
        confidence: 0,
      };
    }
  }

  /**
   * FAZA 4: Izvrši trade nakon LLM potvrde.
   *
   * 1. Izračunaj SL/TP/Size (back-end matematika sa dinamičkim RR)
   * 2. Kreiraj "pending review" alert (kao AI Monitor)
   * 3. Ako je autoExecute=true, odmah izvrši preko Capital.com API-ja
   *    (bez čekanja — PE sam donosi odluku, notifikacija je informativna)
   * 4. Emituj Socket.io događaj frontendu
   */
  private async executeTrade(
    zone: ActiveZone,
    direction: 'BUY' | 'SELL',
    tick: PriceTick,
    candleEvent: CandleCloseEvent,
    llmResult: LLMConfirmation
  ): Promise<void> {
    // ============================================
    // 1. Izračunaj SL/TP/Size sa dinamičkim RR
    // ============================================
    const entryPrice = direction === 'BUY' ? tick.ask : tick.bid;

    // Live spread (ask − bid) iz TICK-a — prosleđuje se SL width policy-ju kao
    // spread floor (`minSlSpreadMult × spread`). Bez toga je taj floor bio mrtav.
    const peLiveSpread = Math.abs(Number(tick?.ask) - Number(tick?.bid));

    // Real ATR(14): prefer the ATR the node computed from the live market-context
    // candle window (the SAME context the decision was based on). The old
    // calculateSimpleATR() returned a FLAT 0.1% of price regardless of
    // timeframe/volatility → the SL was far too close on higher timeframes →
    // oversized positions stopped by ordinary noise. Fall back to the simple
    // estimate ONLY when the node ATR is unavailable.
    const atr = llmResult.atr && llmResult.atr > 0
      ? llmResult.atr
      : this.calculateSimpleATR(zone.epic);
    this.strapi.log.info(
      `[PriceEngine] 📊 ATR for ${zone.pair} ${zone.timeframe}: ${atr.toFixed(5)} ` +
      `(source: ${llmResult.atr && llmResult.atr > 0 ? 'node market-context ATR(14)' : 'simple 0.1% fallback'})`
    );

    // ============================================
    // 1a. SL WIDTH POLICY — balans/rizik PRE izračuna stopa
    // ============================================
    // Why here: a small account (< $1000) needs a stop WIDER than 1.5×ATR, otherwise
    // ordinary 15m noise stops it out (incident: crude oil $50–60, entry 100.693,
    // SL 100.5 → 0.19). The floor depends on balance + risk %, so both must be known
    // BEFORE the stop is computed. This also replaces the old silent
    // `calculateSLTP → rejected → atr × 1.5` fallback, which hid the reason.
    const zoneRiskPercent = normalizeRiskPercent(zone.riskPercent) ?? DEFAULT_RISK_PERCENT;
    const riskPercent = await resolveUserRiskPercent(this.strapi, zone.userId, zoneRiskPercent);
    if (riskPercent !== zoneRiskPercent) {
      this.strapi.log.info(
        `[PriceEngine] ⚖️ Risk % refreshed from Trading Settings: using ${riskPercent}% ` +
        `instead of ${zoneRiskPercent}% cached in zone for ${zone.pair} (strategy "${zone.strategyName}")`
      );
    }

    // Dobavi stvarni account balance sa Capital.com API-ja
    let accountBalance: number;
    try {
      const { getAccountInfo } = await import('../api/ai-trader/services/ai-trader.js');
      const accountInfo = await getAccountInfo(this.strapi, zone.userId, zone.environment);
      if (accountInfo && accountInfo.balance > 0) {
        accountBalance = accountInfo.balance;
      } else if (accountInfo && accountInfo.depletedConfirmed !== true) {
        // A $0 read that could NOT be confirmed is a transient Capital.com
        // snapshot glitch, not a depleted account — skip this cycle and retry
        // rather than emitting a hard "fund the account" block.
        this.strapi.log.warn(
          `[PriceEngine] ⏳ Deferring ${zone.pair}: could not confirm a $0 balance ` +
          `(deposit ${accountInfo?.deposit ?? 0}) — treating as transient, will retry.`
        );
        this.emitSocketEvent('price-engine:log', {
          userId: zone.userId,
          phase: 'phase4',
          status: 'balance_transient',
          pair: zone.pair,
          timeframe: zone.timeframe,
          message:
            `[PE] ⏳ ${zone.pair}: balance read came back $0.00 (deposit ${accountInfo?.deposit ?? 0}) ` +
            `but could not be confirmed — deferring this cycle. No action needed.`,
          timestamp: Date.now(),
        });
        return; // Defer — do NOT hard-block the account.
      } else {
        this.strapi.log.error(`[PriceEngine] ❌ Cannot proceed: account balance is 0 or unavailable for user ${zone.userId} on ${zone.environment}`);
        // Also surface it in the UI — a silent return made it look like the trade
        // was approved and then simply never happened.
        this.emitSocketEvent('price-engine:log', {
          userId: zone.userId,
          phase: 'phase4',
          status: 'balance_blocked',
          pair: zone.pair,
          timeframe: zone.timeframe,
          message:
            `[PE] ⛔ Trade NOT placed for ${zone.pair}: account balance is $0.00 ` +
            `(deposit ${accountInfo?.deposit ?? 0}). Fund the ${zone.environment} account to resume trading.`,
          timestamp: Date.now(),
        });
        return; // Prekini izvršenje — ne trejdaj sa $0
      }
    } catch (err: any) {
      // A read FAILURE is transient — defer, never emit a hard balance-block.
      this.strapi.log.warn(`[PriceEngine] ⏳ Deferring: failed to fetch account balance for user ${zone.userId} on ${zone.environment}: ${err.message}`);
      return; // Prekini izvršenje — ne trejdaj bez balansa
    }

    // Odredi Risk:Reward ratio — dinamički, na osnovu prioriteta:
    //   1. zone.riskRewardRatio (manual, user-set)
    //   2. llmResult.suggestedRR (LLM suggested)
    //   3. calculateDynamicRR() (PE calculated from confidence + wick + ATR)
    //   4. Fallback 1:2
    const { ratio: engineRr, source: rrSource } = this.determineRiskRewardRatio(
      zone, llmResult, candleEvent, atr, entryPrice
    );
    // Per-strategy opt-in: force the EXECUTED RR to meet the strategy's minimum.
    // The node evaluates RR at `targetRR`, but the engine can pick a LOWER RR
    // (LLM/dynamic); this guarantees the executed trade respects the minimum.
    //
    // HARD FLOOR (promenjeno): bez obzira na `enforceTargetRR`, izvršeni RR nikad
    // ne sme pasti ispod strategijinog cilja. WIN-RATE MATEMATIKA: baseRR 2.0 ima
    // break-even na 33.3%, a 1:1.5 na 40%. Dopuštati dinamičkom RR-u da tiho
    // spusti cilj znači tražiti viši win rate nego što strategija predviđa —
    // tačno ono što pravi "1 od 3 pozitivnih = nula" rezultat.
    const strategyTargetRR = zone.riskRewardRatio && zone.riskRewardRatio > 0 ? zone.riskRewardRatio : 2.0;
    const rrMultiplier = Math.max(engineRr, strategyTargetRR);
    if (rrMultiplier > engineRr) {
      this.strapi.log.info(
        `[PriceEngine] 📐 RR raised to strategy target 1:${rrMultiplier.toFixed(2)} ` +
        `(engine computed 1:${engineRr.toFixed(2)}${zone.enforceTargetRR ? '; enforce-target-RR ON' : '; hard floor — never below the strategy target'}). ` +
        describeRrEconomics(rrMultiplier)
      );
    }

    // Account balance / riskAmount were resolved ABOVE (before the SL) because the
    // SL width policy needs them. No second balance read here.

    // ============================================
    // 1b. STOP LOSS — sa SL WIDTH POLICY (mali nalozi dobijaju širi stop)
    // ============================================
    const riskAmount = accountBalance * (riskPercent / 100);
    // Dealing rules (minDealSize / minStopDistance) are needed by the policy's
    // feasibility guard. Failure is non-fatal — the policy then runs without the
    // guard and `executeTrade` still validates the size against the broker.
    let peDealSize = 0;
    let peMinStop = 0;
    try {
      const { getDealingRules } = await import('../api/ai-trader/services/ai-trader.js');
      const rules = await getDealingRules(this.strapi, zone.userId, zone.environment, zone.epic);
      peDealSize = rules?.minDealSize || 0;
      peMinStop = rules?.minStopDistance || 0;
    } catch (err: any) {
      this.strapi.log.warn(
        `[PriceEngine] SL width policy: could not read dealing rules for ${zone.pair} ` +
        `(${err?.message}) — sizing will be validated by the executor instead.`
      );
    }

    // Per-user opt-out from the small-account stop widening.
    const peSmallAccountSl = await resolveUserSmallAccountSl(this.strapi, zone.userId, true);

    let stopLoss: number;
    try {
      stopLoss = this.calculateStopLoss(
        direction,
        entryPrice,
        atr,
        candleEvent,
        zone.style,
        llmResult.marketCtx,
        zone.pair,
        {
          accountBalance,
          riskAmount,
          minDealSize: peDealSize,
          minStopDistance: peMinStop,
          smallAccountSl: peSmallAccountSl,
          spread: Number.isFinite(peLiveSpread) && peLiveSpread > 0 ? peLiveSpread : undefined,
        }
      );
    } catch (slErr: any) {
      // Stop nije bilo moguće postaviti (npr. spread floor preko stil-cap-a).
      // Ranije se ovo TIHO pretvaralo u `atr × 1.5` stop — trejd je ulazio sa
      // nasumičnim stopom, a korisnik nije imao pojma zašto. Sada je to skip sa
      // eksplicitnim razlogom u logu i u UI-ju.
      this.strapi.log.warn(
        `[PriceEngine] 🔴 No valid stop for ${zone.pair} ${direction} — trade skipped: ${slErr.message}`
      );
      this.emitSocketEvent('price-engine:log', {
        userId: zone.userId,
        phase: 'phase4',
        status: 'llm_rejected',
        pair: zone.pair,
        timeframe: zone.timeframe,
        direction,
        strategyName: zone.strategyName,
        message:
          `🔴 ${zone.pair} skipped: stop could not be placed — ${slErr.message}`,
        timestamp: Date.now(),
      });
      return;
    }

    // ============================================
    // 1c. TAKE PROFIT — izveden iz (sada finalnog) stopa
    // ============================================
    // TP se računa POSLE stopa, jer SL WIDTH POLICY može proširiti SL — TP mora
    // da prati stvarnu distancu stopa da bi R:R ostao onakav kakav je planiran.
    // `let`: sizing gate (1d) može suziti stop da broker minimum stane u risk %;
    // u tom slučaju TP se skalira ISTIM R:R-om (nikad hardkodovan).
    let takeProfit = this.calculateTakeProfit(direction, entryPrice, stopLoss, rrMultiplier);
    let priceRisk = Math.abs(entryPrice - stopLoss);

    this.strapi.log.info(
      `[PriceEngine] 📐 RR decision: 1:${rrMultiplier} (source: ${rrSource}) | ` +
      `Entry: ${entryPrice} SL: ${stopLoss} TP: ${takeProfit} | Risk: ${priceRisk.toFixed(5)} pips`
    );

    // ============================================
    // 1d. SIZING GATE — isti gate kao u Auto-Traderu
    // ============================================
    // Parity sa auto-trader.ts: `size = riskAmount / priceRisk` mora ostati iznad
    // brokerovog `minDealSize`, a stop ne sme pasti ispod `minStopDistance`.
    // Kada se oba ne mogu ispuniti istovremeno, jedino rešenje je suziti stop na
    // `maxAffordableSl` — uz TP skaliran ISTIM R:R-om (`rrMultiplier` dolazi iz
    // strategije: 1:2, 1:3 ili dinamički; ništa se ne hardkoduje).
    //
    // Pre ovoga je PE samo LAKŠE prošao isti problem (sizing warning + broker
    // rejection na kraju), dok je AT tvrdo odbijao — dve različite istine za isto
    // tržište. Sada oba engine-a donose istu odluku.
    const peGateInput = {
      riskAmount,
      priceRisk,
      minDealSize: peDealSize,
      minStopDistance: peMinStop,
      accountBalance,
    };
    const peGate = assessSizeFeasibility(peGateInput);
    const peAffordableStop = peGate.feasible ? null : affordableStopDistance(peGateInput);
    let peTrimmedStop: { from: number; to: number; tpFrom: number; tpTo: number } | null = null;

    if (peAffordableStop !== null) {
      const stopAfter = direction === 'BUY' ? entryPrice - peAffordableStop : entryPrice + peAffordableStop;
      const trimmed = scaleTakeProfitForStopChange({
        direction,
        entryPrice,
        oldStopLoss: stopLoss,
        newStopLoss: stopAfter,
        oldTakeProfit: takeProfit,
        rrMultiplier,
      });
      peTrimmedStop = { from: priceRisk, to: peAffordableStop, tpFrom: takeProfit, tpTo: trimmed.takeProfit };
      stopLoss = stopAfter;
      takeProfit = trimmed.takeProfit;
      priceRisk = peAffordableStop;
      this.strapi.log.info(
        `[PriceEngine] 🛡️ Stop trimmed ${peTrimmedStop.from.toFixed(5)}→${peAffordableStop.toFixed(5)} ` +
        `so the broker minimum (${peDealSize}) fits ${riskPercent}% risk on $${accountBalance.toFixed(2)} ` +
        `— broker floor is ${peGate.minAllowedSl.toFixed(5)}, R:R 1:${rrMultiplier.toFixed(2)} kept ` +
        `(TP ${peTrimmedStop.tpFrom.toFixed(5)}→${takeProfit.toFixed(5)})`
      );
    } else if (!peGate.feasible) {
      // Nema rešenja sužavanjem: najuži brokerov-legalan stop ne staje u risk %.
      // Setap se preskače PRE kreiranja alerta — isti tekst kao u Auto-Traderu.
      const riskAtMin = peDealSize * priceRisk;
      const message =
        peGate.physicallyImpossible
          ? `🔴 ${zone.pair} skipped: on $${accountBalance.toFixed(2)} at ${riskPercent}% risk the widest ` +
            `stop you can carry is ${peGate.maxAffordableSl.toFixed(5)}, but the broker requires at least ` +
            `${peGate.minAllowedSl.toFixed(5)} (minDealSize ${peDealSize}). No legal stop fits — the smallest ` +
            `position (${peDealSize}) on that stop risks ${((riskAtMin / accountBalance) * 100).toFixed(2)}%. ` +
            `Raise the risk %, grow the balance, or trade an instrument with a smaller minimum size.`
          : `🔴 ${zone.pair} skipped: the broker minimum (${peDealSize}) at this stop would risk ` +
            `$${riskAtMin.toFixed(2)} (limit $${riskAmount.toFixed(2)} at ${riskPercent}%).`;
      this.strapi.log.warn(`[PriceEngine] ${message} ${peGate.detail}`);
      this.emitSocketEvent('price-engine:log', {
        userId: zone.userId,
        phase: 'phase4',
        status: 'llm_rejected',
        pair: zone.pair,
        timeframe: zone.timeframe,
        direction,
        confidence: llmResult.confidence,
        strategyName: zone.strategyName,
        message,
        timestamp: Date.now(),
      });
      return;
    }

    // Floor (NEVER round up) so the risk-based size can never exceed the
    // configured risk. The broker-side increment floor only reduces it further.
    // (Previously Math.round() could round UP, e.g. 0.045 → 0.05 = +11% risk.)
    const rawSize = priceRisk > 0 ? riskAmount / priceRisk : 0;
    const suggestedSize = Math.floor(rawSize * 100) / 100;
    // Sanity guard only — see position-sizing.ts. Sizing stays risk-based
    // (riskAmount / priceRisk); this merely prevents absurd sizes produced by a
    // pathologically tight SL.
    const { size: cappedSize, capped } = capSizeByNotional(suggestedSize, entryPrice, accountBalance);
    if (capped) {
      this.strapi.log.warn(
        `[PriceEngine] ⚠️ Size capped by notional ceiling (${MAX_POSITION_LEVERAGE}× balance): ` +
        `${suggestedSize} → ${cappedSize} (${zone.pair} @ ${entryPrice})`
      );
    }
    // HARD GUARANTEE: the size sent to the broker must never risk more than
    // `riskAmount`. The broker floors to the instrument increment, so any size
    // ≤ riskAmount/priceRisk is safe.
    let finalSize = cappedSize;
    if (priceRisk > 0 && finalSize * priceRisk > riskAmount + 1e-9) {
      finalSize = Math.floor((riskAmount / priceRisk) * 100) / 100;
      this.strapi.log.warn(
        `[PriceEngine] 🛡️ Size trimmed to respect the ${riskPercent}% risk cap (≤ $${riskAmount.toFixed(2)}): ${cappedSize} → ${finalSize}`
      );
    }
    const actualRiskAmount = finalSize * priceRisk;

    // ============================================
    // USER-FACING LOG: SL width / risk decision
    // ============================================
    // The user explicitly asked to see WHAT happened to the stop and WHY, so both
    // the small-account widening and the "account cannot carry a wider stop" limit
    // are surfaced in the live log (not only in the server log).
    {
      // Isti gate kao iznad — koristi se samo za tačan opis onoga što se dogodilo
      // (pre je `cappedByDealSize` imao treću, nezavisnu kopiju iste formule).
      const cappedByDealSize = !peGate.feasible;
      const parts = [
        `${zone.pair} ${direction} @ ${entryPrice}`,
        `SL ${stopLoss.toFixed(5)} (${priceRisk.toFixed(5)} from entry)`,
        `size ${finalSize}`,
        `risk $${actualRiskAmount.toFixed(2)} (${riskPercent}%)`,
      ];
      let note = '';
      if (peTrimmedStop) {
        // Stop je sužen da broker minimum stane u risk % — reci TO, a ne
        // "small account" (proširenje stopa nije bilo razlog).
        note =
          ` — stop trimmed ${peTrimmedStop.from.toFixed(5)}→${peTrimmedStop.to.toFixed(5)} so the ` +
          `broker minimum (${peDealSize}) fits ${riskPercent}% risk; R:R 1:${rrMultiplier.toFixed(2)} kept.`;
      } else if (accountBalance < 1000) {
        note =
          ` — small account $${accountBalance.toFixed(2)}: stop widened to survive ` +
          `market noise (standard stop would be ${(atr * 1.5).toFixed(5)}).`;
      }
      if (cappedByDealSize && !peTrimmedStop) {
        note +=
          ` ⚠️ A wider stop would drop size below the broker minimum ` +
          `(${peDealSize}) at ${riskPercent}% risk — this account cannot give the ` +
          `setup more room without exceeding risk.`;
      }
      this.emitSocketEvent('price-engine:log', {
        userId: zone.userId,
        phase: 'phase4',
        status: 'sl_sizing',
        pair: zone.pair,
        timeframe: zone.timeframe,
        direction,
        strategyName: zone.strategyName,
        message: `📐 ${parts.join(' | ')}${note}`,
        timestamp: Date.now(),
      });
    }

    // ---- Context captured for the post-trade AI review -------------------------
    // Price decimals for this instrument (so stored candles read cleanly).
    const zonePricePrecision = Math.abs(entryPrice) >= 100 ? 2 : 5;
    // Broker contract spec (best-effort; a failure must never block the trade).
    let contractSpecForSnapshot: Record<string, unknown> | null = null;
    try {
      const { getDealingRules } = await import('../api/ai-trader/services/ai-trader.js');
      const dr = await getDealingRules(this.strapi, zone.userId, zone.environment, zone.epic);
      contractSpecForSnapshot = {
        minDealSize: dr.minDealSize,
        increment: dr.increment,
        pip: dr.pip,
        pipValue: dr.pipValue,
      };
    } catch {
      contractSpecForSnapshot = null;
    }

    // ============================================
    // 2. Kreiraj "pending review" alert u bazi
    // ============================================
    const alertData: any = {
      user: zone.userId,
      pair: zone.pair,
      direction: direction,
      entryZone: `${(entryPrice * 0.9995).toFixed(5)} - ${(entryPrice * 1.0005).toFixed(5)}`,
      stopLoss: stopLoss.toFixed(5),
      takeProfit: takeProfit.toFixed(5),
      confidence: llmResult.confidence,
      reasoning: `${llmResult.reasoning}\n\nStrategy: ${zone.strategyName}\nCandle: O=${candleEvent.candle.open} H=${candleEvent.candle.high} L=${candleEvent.candle.low} C=${candleEvent.candle.close}`,
      type: 'price_engine',
      timeframe: zone.timeframe,
      status: 'pending_review',
      suggestedSize: finalSize,
      riskAmount: Math.round(actualRiskAmount * 100) / 100,
      accountBalance: accountBalance,
      riskPercent: riskPercent,
      // Dodaj informacije o RR-u u alert
      riskRewardRatio: rrMultiplier,
      rrSource: rrSource,
      publishedAt: new Date(),
      // Mark as auto-executed so the frontend shows it as informational (no buttons)
      isAutoExecuted: zone.autoExecute === true,
    };

    let alertId: number | null = null;
    try {
      const created = await this.strapi.db.query('api::ai-monitor.ai-monitor').create({
        data: alertData,
      });
      alertId = created.id;
      this.strapi.log.info(`[PriceEngine] ✅ Alert #${alertId} created for ${zone.pair} ${direction}`);
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Could not create alert in DB: ${err.message}`);
    }

    // Pošalji email notifikaciju svim auto-execute korisnicima
    await this.sendAutoExecuteEmailNotification({
      pair: zone.pair,
      direction: direction,
      entryZone: `${(entryPrice * 0.9995).toFixed(5)} - ${(entryPrice * 1.0005).toFixed(5)}`,
      stopLoss: stopLoss.toFixed(5),
      takeProfit: takeProfit.toFixed(5),
      confidence: llmResult.confidence,
      reasoning: `${llmResult.reasoning}\n\nStrategy: ${zone.strategyName}\nCandle: O=${candleEvent.candle.open} H=${candleEvent.candle.high} L=${candleEvent.candle.low} C=${candleEvent.candle.close}`,
      type: 'price_engine',
      timeframe: zone.timeframe,
      createdAt: new Date().toISOString(),
      suggestedSize: finalSize,
      riskAmount: Math.round(actualRiskAmount * 100) / 100,
      accountBalance: accountBalance,
      riskPercent: riskPercent,
      riskRewardRatio: rrMultiplier,
      rrSource: rrSource,
    });

    // ============================================
    // 3. Ako je autoExecute=true, odmah izvrši trade
    //    (bez čekanja — PE odmah aktivira trejd)
    //    autoExecute se kontroliše preko Trading Settings → Auto Execute Toggle
    // ============================================
    if (zone.autoExecute && alertId) {
      // ============================================
      // ZADNJA LINIJA ODBRANE: proveri plan u BAZI pre slanja naloga
      // ============================================
      // Zona u memoriji može biti zastarela (strategija ugašena u UI, monitoring
      // isključen, strategija obrisana). Bez ove provere engine je izvršavao trade
      // iako je korisnik sve isključio — jedina zaštita bila je provera PRI PARSIRANJU.
      // Ovo je namerno tik pre naloga (najmanji prozor za trku sa UI-jem).
      const planState = await this.isZoneStillTradable(zone);
      if (!planState.ok) {
        this.strapi.log.warn(
          `[PriceEngine] ⛔ SKIPPING execution for ${zone.pair} / "${zone.strategyName}": ${planState.reason}. ` +
          `(zone was loaded from an older plan — it will be disabled now)`
        );
        this.disableZone(zone, planState.reason || 'strategy inactive');
        await this.markAlertSkipped(alertId, planState.reason || 'strategy inactive');
        return;
      }

      this.strapi.log.info(
        `[PriceEngine] ⚡ Auto-executing ${direction} ${finalSize} ${zone.pair} @ ${entryPrice} (no delay)...`
      );

      try {
        // Izvrši trade preko Capital.com API-ja — koristimo korisnikove kredencijale
        const orderResult = await this.executeMarketOrder(
          zone.userId,
          zone.environment,
          zone.epic,
          direction,
          finalSize,
          stopLoss,
          takeProfit,
          zone.strategyName
        );

        // Guard: only proceed (re-anchor / track / log EXECUTED) when the broker
        // ACCEPTED the order. A REJECTED result (e.g. error.invalid.stoploss.minvalue)
        // must not be marked 'executed' or surfaced as a trade — otherwise the journal
        // shows a position that never opened.
        if (orderResult?.status !== 'ACCEPTED') {
          this.strapi.log.warn(
            `[PriceEngine] ❌ Order REJECTED for ${zone.pair}: ${(orderResult as any)?.reason || 'unknown reason'} — ` +
            `alert #${alertId} left pending.`
          );
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase4',
            status: 'execution_failed',
            pair: zone.pair,
            timeframe: zone.timeframe,
            strategyName: zone.strategyName,
            message: `❌ ${direction} ${zone.pair} rejected by broker: ${(orderResult as any)?.reason || 'unknown reason'}`,
            timestamp: Date.now(),
          });
          return;
        }

        // ============================================
        // RE-ANCHOR SL/TP TO THE ACTUAL FILL
        // ============================================
        // The SL/TP were derived from the price we saw when placing the order, but
        // the broker can fill elsewhere — which drifts (or inverts) the realized R:R.
        // Recompute from the real fill, keeping the planned risk distance so the
        // % risked stays as configured.
        let anchor: any = null;
        try {
          const { reanchorSltpToFill } = await import('../api/ai-trader/services/ai-trader.js');
          anchor = await reanchorSltpToFill(this.strapi, zone.userId, zone.environment, {
            epic: zone.epic,
            direction,
            expectedEntryPrice: entryPrice,
            stopLoss,
            takeProfit,
          });
          if (anchor?.reanchored) {
            this.strapi.log.info(
              `[PriceEngine] 🎯 Re-anchored SL/TP to fill ${anchor.fillPrice}: ` +
              `SL ${stopLoss}→${anchor.stopLoss}, TP ${takeProfit}→${anchor.takeProfit}`
            );
          }
        } catch (anchorErr: any) {
          this.strapi.log.warn(`[PriceEngine] SL/TP re-anchor skipped: ${anchorErr.message}`);
        }

        // The Trade Manager MUST track the REAL fill (and the SL/TP actually live on
        // the broker) — never the pre-fill estimate. Using the expected entry made
        // the 1R / breakeven / trailing levels derive from the wrong baseline, so a
        // "breakeven" move could land on the LOSING side of the real entry and lock
        // in a loss far larger than the planned stop.
        const trackedEntry = anchor?.fillPrice ?? entryPrice;
        const trackedSl = anchor?.stopLoss ?? stopLoss;
        const trackedTp = anchor?.takeProfit ?? takeProfit;

        // ============================================
        // TRADE MANAGER — prati poziciju za partial TP + SL→BE
        // ============================================
        if (orderResult?.positionId) {
          try {
            const { trackPosition } = await import('./trade-manager-monitor.js');
            // Capture the entry signature from the live candle window so C4 can
            // ingest a rich, comparable signature for this outcome at close.
            let entrySignature: any = null;
            try {
              const { buildSetupSignature } = await import('./setup-signature.js');
              // Use the SAME real candle window the node decided on (carried on
              // llmResult.candles) so the stored signature is rich and comparable.
              // The old readRecentCachedCandles() returned [] in live.
              const recent = (llmResult.candles && llmResult.candles.length > 0)
                ? llmResult.candles
                : [];
              const currentCandle = {
                open: candleEvent.candle.open,
                high: candleEvent.candle.high,
                low: candleEvent.candle.low,
                close: candleEvent.candle.close,
                volume: candleEvent.candle.volume,
              };
              const window = recent.length > 0
                ? [...recent, currentCandle].slice(-30)
                : [currentCandle];
              entrySignature = buildSetupSignature(window, {
                strategy: zone.strategyName,
                pair: zone.pair,
                timeframe: zone.timeframe,
                direction: (direction as 'BUY' | 'SELL') || 'BUY',
                entry: entryPrice,
                stopLoss,
                takeProfit,
                fallbackRR: rrMultiplier,
              });
            } catch {
              entrySignature = null;
            }
            trackPosition({
              userId: zone.userId,
              environment: zone.environment,
              epic: zone.epic,
              positionId: orderResult.positionId,
              // Stil + timeframe vode izlaznu politiku (scalping: 100% na 1R,
              // 0.5×ATR trail, time-stop) — vidi resolveExitPolicy.
              style: zone.style,
              timeframeMs: timeframeMs(zone.timeframe),
              direction: direction as 'BUY' | 'SELL',
              entryLevel: trackedEntry,
              stopLoss: trackedSl,
              takeProfit: trackedTp,
              // Menadžer poštuje strategiju; nedefinisano prepušta odluku profilu stila.
              partialTpEnabled: zone.partialTpEnabled,
              partialTpExplicit: zone.partialTpExplicit === true,
              size: finalSize,
              partialDone: false,
              // ATR(14) at entry — drives the volatility-aware trailing stop.
              atr: atr > 0 ? atr : undefined,
              // Canonical snapshot (same shape the AI Monitor writes) so the
              // post-trade review + per-trade chat get the FULL context — the
              // approving thesis, risk/balance, timeframe, contract spec and the
              // entry candles at the trade's OWN timeframe.
              setupSnapshot: buildSetupSnapshot({
                source: 'price-engine',
                approvalPath: 'trade_manager',
                tradeOrigin: 'engine',
                reasoning: llmResult.reasoning,
                confidence: llmResult.confidence,
                strategyName: zone.strategyName,
                entryZone: zone.entryZoneMin != null && zone.entryZoneMax != null
                  ? `${zone.entryZoneMin}-${zone.entryZoneMax}`
                  : null,
                entryPrice: trackedEntry,
                stopLoss: trackedSl,
                takeProfit: trackedTp,
                riskRewardRatio: rrMultiplier,
                size: finalSize,
                riskPercent,
                riskAmount: Math.round(actualRiskAmount * 100) / 100,
                accountBalance,
                pair: zone.pair,
                timeframe: zone.timeframe,
                direction,
                decisionTrigger: `Price Engine: candle closed in zone ${zone.pair} (${zone.timeframe})`,
                signature: entrySignature,
                entryCandles: buildEntryCandles(
                  (llmResult.candles && llmResult.candles.length > 0) ? llmResult.candles : (llmResult.marketCtx?.candles || []),
                  zone.timeframe as string,
                  undefined,
                  40,
                  zonePricePrecision
                ),
                contractSpec: contractSpecForSnapshot,
                sizeMath: {
                  riskAmount: Math.round(riskAmount * 100) / 100,
                  priceRisk: Number(priceRisk.toFixed(6)),
                  rawSize,
                  cappedSize,
                  finalSize,
                  actualRiskAmount: Math.round(actualRiskAmount * 100) / 100,
                },
                spreadAtEntry: typeof (llmResult.marketCtx as any)?.price?.spread === 'number'
                  ? (llmResult.marketCtx as any).price.spread
                  : undefined,
              }),
            });
            this.strapi.log.info(
              `[PriceEngine] 🎯 Tracked position ${orderResult.positionId} for partial TP + BE (partialTpEnabled=${zone.partialTpEnabled !== false})`
            );
          } catch (trackErr: any) {
            this.strapi.log.warn(`[PriceEngine] ⚠️ Could not track position for partial TP: ${trackErr.message}`);
          }
        } else if (orderResult?.status === 'ACCEPTED') {
          // Order live but no positionId → Trade Manager cannot manage it.
          this.strapi.log.warn(
            `[PriceEngine] ⚠️ Trade executed but no positionId was resolved for ${zone.pair} ` +
            `(dealRef ${orderResult.dealReference || 'n/a'}) — partial TP + BE will NOT track it.`
          );
        }
        // ============================================
        // KRAJ TRADE MANAGER
        // ============================================

        // Ažuriraj alert status na "executed"
        await this.strapi.db.query('api::ai-monitor.ai-monitor').update({
          where: { id: alertId },
          data: {
            status: 'executed',
            executedAt: new Date(),
          },
        });

        this.strapi.log.info(
          `[PriceEngine] ✅ Trade EXECUTED: ${direction} ${finalSize} ${zone.pair} @ ${entryPrice} | ` +
          `Strategy: ${zone.strategyName || 'n/a'} | RR 1:${rrMultiplier} | SL: ${stopLoss} TP: ${takeProfit}`
        );

        // Engine-log ("Auto-Trader status") entry carrying the full trade context so
        // the strategy / planned R:R / stop-loss are visible for post-trade review.
        this.emitSocketEvent('price-engine:log', {
          userId: zone.userId,
          phase: 'phase4',
          status: 'trade_executed',
          pair: zone.pair,
          timeframe: zone.timeframe,
          direction,
          strategyName: zone.strategyName,
          riskReward: rrMultiplier,
          stopLoss,
          takeProfit,
          message:
            `🚀 ${direction} ${finalSize} ${zone.pair} | Strategy: ${zone.strategyName || 'n/a'} | ` +
            `RR 1:${rrMultiplier} | SL ${stopLoss} | TP ${takeProfit}`,
          timestamp: Date.now(),
        });

        // Pošalji informativnu notifikaciju (bez dugmadi — PE sam odlučuje)
        this.emitSocketEvent('trade:executed', {
          type: 'executed',
          alertId,
          userId: zone.userId,
          pair: zone.pair,
          direction,
          entryPrice,
          stopLoss,
          takeProfit,
          size: finalSize,
          strategyName: zone.strategyName,
          rrMultiplier,
          rrSource,
          isAutoExecuted: true,
          timestamp: Date.now(),
          message: `🤖 PE auto-executed: ${direction} ${zone.pair} (${zone.timeframe})`,
        });

      } catch (err: any) {
        this.strapi.log.error(`[PriceEngine] ❌ Auto-execute failed: ${err.message}`);

        // Pošalji notifikaciju o grešci
        this.emitSocketEvent('trade:alert', {
          type: 'error',
          alertId,
          userId: zone.userId,
          pair: zone.pair,
          direction,
          entryPrice,
          status: 'execution_failed',
          message: `❌ Auto-execute failed for ${zone.pair}: ${err.message}`,
          reasoning: llmResult.reasoning,
        // Dijagnostika: LLM je bio poslednji filter (kategorija 'llm')
        rejectSource: 'llm',
        rejectCategory: 'llm_rejected',
          strategyName: zone.strategyName,
          timestamp: Date.now(),
        });
      }
    } else if (alertId) {
      // Samo emit event — korisnik će ručno odlučiti (autoExecute je false)
      this.emitSocketEvent('trade:alert', {
        type: 'pending_review',
        alertId,
        userId: zone.userId,
        pair: zone.pair,
        direction,
        entryPrice,
        stopLoss,
        takeProfit,
        suggestedSize: finalSize,
        riskAmount: actualRiskAmount,
        confidence: llmResult.confidence,
        status: 'pending_review',
        message: `${direction} signal detected on ${zone.pair} (${zone.timeframe}). Manual review required.`,
        reasoning: llmResult.reasoning,
        // Dijagnostika: LLM je bio poslednji filter (kategorija 'llm')
        rejectSource: 'llm',
        rejectCategory: 'llm_rejected',
        strategyName: zone.strategyName,
        rrMultiplier,
        rrSource,
        candle: {
          open: candleEvent.candle.open,
          high: candleEvent.candle.high,
          low: candleEvent.candle.low,
          close: candleEvent.candle.close,
        },
        timestamp: Date.now(),
      });
    }
  }

  /**
   * Izračunaj jednostavni ATR za SL/TP kalibraciju.
   * Koristi shared kalkulator iz sl-tp-calculator.ts.
   */
  private calculateSimpleATR(epic: string): number {
    const lastPrice = this.lastPrices.get(epic);
    // Default: 0.1% cene (konzervativno)
    if (!lastPrice) return 0.001; // ~10 pips za EUR/USD
    return Math.max(lastPrice.mid * 0.001, 0.001);
  }

  /**
   * Izračunaj Stop Loss na osnovu smera, cene, ATR-a i opcionog sugerisanog SL nivoa.
   *
   * Prioritet SL određivanja (shared SL-TP kalkulator):
   *   1. Strukturalni SL — iza nearest support/resistance nivoa (ako je dovoljno udaljen)
   *   2. ATR-based — 1.5× ATR distance (minimum 1× ATR)
   *   3. Minimum distance — nikad manje od 1× ATR
   */
  /**
   * Proceni jačinu korisnički definisane zone iz njene širine u ATR-u.
   *
   * `ActiveZone` je POJAS cena (`entryZoneMin..entryZoneMax`), bez svojstva
   * `strength`. Jedina deterministička mera jačine je koliko je taj pojas uzak u
   * odnosu na ATR timeframe-a:
   *
   *   width ≤ 0.25×ATR  → 'strong'   (precizan nivo, ulaz se ne rasipa)
   *   width ≤ 1.00×ATR  → 'moderate'
   *   width  > 1.00×ATR → 'weak'     (širok pojas = mutan nivo)
   *
   * Bez ATR-a (0) ne izmišljamo ocenu — vraćamo 'moderate'.
   */
  private assessZoneStrength(zone: ActiveZone, atr: number): 'strong' | 'moderate' | 'weak' {
    return assessZoneStrengthFromWidth(Math.abs(zone.entryZoneMax - zone.entryZoneMin), atr);
  }

  private calculateStopLoss(
    direction: 'BUY' | 'SELL',
    entryPrice: number,
    atr: number,
    candle?: CandleCloseEvent,
    tradingStyle?: string,
    structuralCtx?: any,
    instrumentName?: string,
    /** Context for the SL WIDTH POLICY (small-account stop widening). */
    widthCtx?: {
      accountBalance?: number;
      riskAmount?: number;
      minDealSize?: number;
      minStopDistance?: number;
      smallAccountSl?: boolean;
      /** Live spread (ask − bid) za spread floor iz STYLE_PROFILES. */
      spread?: number;
    }
  ): number {
    // Prefer the FULL live market context (candles + support/resistance + S/D
    // zones) so the SL is placed BEYOND real structure. Fall back to the single
    // just-closed candle only when the context is unavailable.
    let marketCtxForSL: any = undefined;
    if (structuralCtx && Array.isArray(structuralCtx.candles) && structuralCtx.candles.length > 0) {
      marketCtxForSL = structuralCtx;
    } else if (candle) {
      marketCtxForSL = {
        candles: [candle.candle],
      };
    }

    const result = calculateSLTP({
      direction,
      entryPrice,
      atr,
      marketCtx: marketCtxForSL,
      tradingStyle, // Stil iz zone/strategije — upravlja SL cap (× ATR)
      instrumentName, // Crypto-aware cap (kripto ima veći ATR)
      ...(widthCtx?.accountBalance && widthCtx.accountBalance > 0
        ? {
            accountBalance: widthCtx.accountBalance,
            riskAmount: widthCtx.riskAmount,
            minDealSize: widthCtx.minDealSize,
            minStopDistance: widthCtx.minStopDistance,
            smallAccountSl: widthCtx.smallAccountSl,
            spread: widthCtx.spread,
          }
        : {}),
    });

    // Diagnostika: SL WIDTH POLICY se loguje UVEK kada je primenjena, da korisnik
    // vidi zašto je stop pomeren (i da li ga je nalog ograničio).
    const policy = result.slWidthPolicy;
    if (policy && policy.slFloor > 0) {
      if (policy.smallAccount) {
        this.strapi.log.info(
          `[PriceEngine] 🛡️ SL width policy for ${instrumentName}: ${policy.detail}`
        );
      }
      if (policy.limitedByDealSize) {
        this.strapi.log.warn(
          `[PriceEngine] ⚠️ ${instrumentName}: the wider stop for this small account was ` +
          `limited to ${policy.maxFeasibleSL.toFixed(6)} — a wider stop would size the ` +
          `position below the broker minimum (${widthCtx?.minDealSize}).`
        );
      }
    }

    // SL/TP nisu definisani (odbijen setup — npr. spread floor preko stil-cap-a).
    // NOTE: ranije se ovde TIHO vraćao `atr × 1.5`, što je skrivalo pravi razlog i
    // moglo da vrati trejd sa mišićavim stopom. Pozivalac sada dobija jasnu grešku.
    if (result.rejected || !result.stopLoss) {
      throw new Error(
        `SL/TP could not be placed for ${instrumentName}: ` +
        (result.rejectReason || 'no valid stop level')
      );
    }
    return result.stopLoss;
  }

  /**
   * Dinamički izračunaj Risk:Reward ratio na osnovu dostupnih informacija.
   *
   * Prioritet RR određivanja (PRVI postavljeni nivo se koristi):
   *   1. MANUAL:   zone.riskRewardRatio (korisnik postavio u strategiji) → direktno koristi
   *   2. AI_LLM:   llmResult.suggestedRR (LLM predložio na osnovu candle strukture) → koristi ako je confidence >= 60
   *   3. AI_DYNAMIC: PE izračunava na osnovu confidence + wick rejection + ATR
   *   4. DEFAULT:  Fallback na 1:2
   *
   * @returns { ratio: number; source: RRSource }
   */
  private determineRiskRewardRatio(
    zone: ActiveZone,
    llmResult: LLMConfirmation,
    candleEvent: CandleCloseEvent,
    atr: number,
    entryPrice: number
  ): { ratio: number; source: RRSource } {
    // ============================================
    // NIVO 1: MANUAL — korisnik postavio RR u strategiji
    // ============================================
    if (zone.riskRewardRatio && zone.riskRewardRatio > 0) {
      // Clamp manual RR to a sane range (1:1 .. 1:5) — same as the LLM branch.
      // Without this, a strategy RR < 1 would make the TP CLOSER than the SL.
      const clampedManualRR = Math.min(Math.max(zone.riskRewardRatio, 1.0), 5.0);
      this.strapi.log.info(
        `[PriceEngine] 📐 Using MANUAL RR: 1:${clampedManualRR} for strategy "${zone.strategyName}"` +
        (clampedManualRR !== zone.riskRewardRatio ? ` (clamped from ${zone.riskRewardRatio})` : '')
      );
      return { ratio: clampedManualRR, source: 'manual' };
    }

    // ============================================
    // NIVO 2: AI LLM SUGGESTED — LLM predložio RR i confidence >= 60
    // ============================================
    if (llmResult.suggestedRR && llmResult.suggestedRR > 0 && llmResult.confidence >= 60) {
      const clampedRR = Math.min(Math.max(llmResult.suggestedRR, 1.0), 5.0); // Clamp 1:1 do 1:5
      this.strapi.log.info(
        `[PriceEngine] 📐 Using LLM-suggested RR: 1:${clampedRR} (confidence: ${llmResult.confidence}%)`
      );
      return { ratio: clampedRR, source: 'ai_llm_suggested' };
    }

    // ============================================
    // NIVO 3: AI DYNAMIC — PE izračunava iz dostupnih podataka
    // ============================================
    const dynamicRR = this.calculateDynamicRR(llmResult, candleEvent, atr, entryPrice, zone.style);
    return { ratio: dynamicRR, source: 'ai_dynamic_calculated' };

    // NIVO 4: DEFAULT (1:2) — ovo se nikad ne bi trebalo desiti jer calculateDynamicRR uvek vraća >= 1.0
  }

  /**
   * Izračunaj RR na osnovu LLM confidence-a, wick rejection-a i ATR-a.
   * Delegira shared kalkulatoru u sl-tp-calculator.ts.
   *
   * Faktori koji utiču na RR:
   *   - Confidence (0-100): viši confidence = viši RR
   *   - Wick rejection ratio: jaka reakcija na ivici zone = viši RR
   *   - ATR volatilnost: veća volatilnost = veći RR (do limita)
   *
   * @returns RR multiplikator (npr. 2.0 = 1:2, 3.5 = 1:3.5)
   */
  private calculateDynamicRR(
    llmResult: LLMConfirmation,
    candleEvent: CandleCloseEvent,
    atr: number,
    entryPrice: number,
    tradingStyle?: string
  ): number {
    return calculateDynamicRR(
      llmResult.confidence,
      candleEvent.candle,
      llmResult.direction,
      entryPrice,
      atr,
      undefined,
      tradingStyle // bazni RR iz STYLE_PROFILES (scalping = niži)
    );
  }

  /**
   * Izračunaj wick/tail procenat za logovanje.
   */
  private getWickRatio(candleEvent: CandleCloseEvent): string {
    const candle = candleEvent.candle;
    const range = candle.high - candle.low;
    if (range <= 0) return '0';

    const upperWick = (candle.high - Math.max(candle.open, candle.close)) / range * 100;
    const lowerTail = (Math.min(candle.open, candle.close) - candle.low) / range * 100;

    return `upper=${upperWick.toFixed(0)}% lower=${lowerTail.toFixed(0)}%`;
  }

  /**
   * Izračunaj Take Profit na osnovu dinamičkog RR (Risk:Reward) umesto fiksnog 1:2.
   * Koristi shared SL-TP kalkulator za konzistentnost.
   *
   * TP = entryPrice ± (|entryPrice - stopLoss| * riskRewardMultiplier)
   * Sa zaokruživanjem na "lepe" brojeve.
   */
  private calculateTakeProfit(
    direction: 'BUY' | 'SELL',
    entryPrice: number,
    stopLoss: number,
    rrMultiplier: number
  ): number {
    const priceRisk = Math.abs(entryPrice - stopLoss);

    if (direction === 'BUY') {
      const tp = entryPrice + priceRisk * rrMultiplier;
      return roundToNicePrice(tp, 'up');
    } else {
      const tp = entryPrice - priceRisk * rrMultiplier;
      return roundToNicePrice(tp, 'down');
    }
  }

  /**
   * Izvrši market order na Capital.com preko REST API-ja.
   * Koristi korisnikove kredencijale.
   */
  private async executeMarketOrder(
    userId: number,
    environment: 'demo' | 'real',
    epic: string,
    direction: 'BUY' | 'SELL',
    size: number,
    stopLoss: number,
    takeProfit: number,
    strategyName: string
  ): Promise<any> {
    try {
      const client = await getAuthenticatedClient(this.strapi, userId, environment);

      // ---------------------------------------------------------------
      // Pre-send guard: respect the broker's MINIMUM stop distance.
      // ---------------------------------------------------------------
      // Same protection as the shared executeTrade() path so a valid setup is not
      // rejected with `error.invalid.stoploss.minvalue`. Uses the live snapshot price
      // (already fetched by getDealingRules) as the entry anchor; no extra call.
      let finalStopLoss = stopLoss;
      let finalTakeProfit = takeProfit;
      let entryAnchor = 0;
      let parseMinStopPriceFromError: ((c: string | undefined | null) => number) | null = null;
      try {
        const { getDealingRules, adjustSltpForMinStopDistance, parseMinStopPriceFromError: parseMinStop } =
          await import('../api/ai-trader/services/ai-trader.js');
        parseMinStopPriceFromError = parseMinStop;
        const dr = await getDealingRules(this.strapi, userId, environment, epic);
        // Live snapshot for the entry anchor (best-effort).
        try {
          const snap = await client.get(`/markets/${epic}`);
          const snapData = snap.data?.snapshot || {};
          const bid = Number(snapData.bid) || 0;
          const offer = Number(snapData.offer) || 0;
          entryAnchor = direction === 'BUY' ? (offer || (bid + offer) / 2) : (bid || (bid + offer) / 2);
        } catch { /* anchor unknown → skip the widening guard */ }

        const fix = adjustSltpForMinStopDistance({
          direction,
          entryPrice: entryAnchor,
          stopLoss: finalStopLoss > 0 ? finalStopLoss : undefined,
          takeProfit: finalTakeProfit > 0 ? finalTakeProfit : undefined,
          minStopDistance: dr.minStopDistance,
        });
        if (fix.adjusted) {
          this.strapi.log.warn(
            `[PriceEngine] 🛡️ SL closer than the broker minimum stop distance (${dr.minStopDistance}) — ` +
            `widened SL ${finalStopLoss}→${fix.stopLoss} and TP ${finalTakeProfit}→${fix.takeProfit ?? '-'} (same R:R).`
          );
          if (fix.stopLoss !== undefined) finalStopLoss = fix.stopLoss;
          if (fix.takeProfit !== undefined) finalTakeProfit = fix.takeProfit;
        }
      } catch (guardErr: any) {
        this.strapi.log.warn(`[PriceEngine] min-stop guard skipped: ${guardErr.message}`);
      }

      const buildPayload = (sl: number, tp: number) => {
        const payload: any = {
          epic,
          direction: direction,
          size: String(size),
          orderType: 'MARKET',
          guaranteedStop: false,
          forceOpen: true,
        };
        // Dodaj SL i TP ako su validni — Capital.com API format: stopLevel, profitLevel
        if (sl > 0) payload.stopLevel = sl;
        if (tp > 0) payload.profitLevel = tp;
        return payload;
      };

      // ⚠️ Rate-limited order execution
      await capitalRateLimiter.acquire(10000);
      let response: any;
      try {
        response = await client.post('/positions', buildPayload(finalStopLoss, finalTakeProfit));
      } catch (firstErr: any) {
        const firstCode = firstErr?.response?.data?.errorCode || firstErr?.message;
        const minStopPrice = parseMinStopPriceFromError ? parseMinStopPriceFromError(firstCode) : 0;
        // One-shot retry with the exact price the broker demands (+ tiny buffer) and a
        // TP scaled to keep the same R:R. Only when the broker told us the minimum.
        if (minStopPrice > 0 && finalStopLoss > 0 && entryAnchor > 0) {
          const isBuy = direction === 'BUY';
          const buffer = Math.abs(entryAnchor) * 0.0002 || 0;
          const correctedSl = isBuy ? minStopPrice - buffer : minStopPrice + buffer;
          const plannedRisk = Math.abs(entryAnchor - finalStopLoss);
          if (plannedRisk > 0) {
            const scale = Math.abs(entryAnchor - correctedSl) / plannedRisk;
            let correctedTp = finalTakeProfit;
            if (finalTakeProfit > 0) {
              const reward = Math.abs(finalTakeProfit - entryAnchor) * scale;
              correctedTp = isBuy ? entryAnchor + reward : entryAnchor - reward;
            }
            const round = (v: number) => Math.round(v * 100000) / 100000;
            this.strapi.log.warn(
              `[PriceEngine] 🛡️ ${firstCode} — retrying with SL ${finalStopLoss}→${round(correctedSl)} ` +
              `and TP ${finalTakeProfit}→${correctedTp > 0 ? round(correctedTp) : '-'} (same R:R).`
            );
            await capitalRateLimiter.acquire(10000);
            response = await client.post('/positions', buildPayload(round(correctedSl), correctedTp > 0 ? round(correctedTp) : 0));
            finalStopLoss = round(correctedSl);
            finalTakeProfit = correctedTp > 0 ? round(correctedTp) : finalTakeProfit;
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }

      this.strapi.log.info(
        `[PriceEngine] 📈 Market order executed: ${direction} ${size} ${epic} | ` +
        `DealRef: ${response.data?.dealReference || 'N/A'}`
      );

      return response.data;
    } catch (err: any) {
      const errorMsg = err.response?.data?.errorCode || err.message;
      throw new Error(`Capital.com order failed: ${errorMsg}`);
    }
  }

  /**
   * Feed a tick (from the REST poll fallback) into the Auto-Trader, so accounts that
   * the single websocket feed does NOT cover still get evaluated. Best-effort — never
   * throws into the poll loop.
   */
  private async feedAutoTraderTick(tick: PriceTick): Promise<void> {
    try {
      const { getAutoTrader } = await import('./auto-trader.js');
      const at = getAutoTrader?.();
      if (at && typeof (at as any).processTick === 'function') {
        await (at as any).processTick(tick);
      }
    } catch {
      // Auto-Trader not ready — ignore.
    }
  }

  /**
   * Emituj Socket.io događaj.
   */
  private emitSocketEvent(eventName: string, data: any): void {
    try {
      // Persist server-side FIRST (best-effort) so the log history survives even
      // when nobody is connected to receive the socket event.
      // Uses the top-level import — `require()` here ran on EVERY emit (this method is
      // called from ~39 sites), adding avoidable work to the hot path.
      if (eventName === 'price-engine:ai-reasoning') {
        recordReasoning(data?.userId, data);
      } else if (eventName === 'price-engine:log') {
        // Heartbeats reach live viewers but are never persisted (see engine-log-store).
        recordEngineLog(data?.userId, data, data?.phase !== 'heartbeat');
      }

      const io = (this.strapi as any).io;
      if (!io) return;

      // Emituj korisniku (u room user:{userId})
      // Samo ako userId postoji i nije 0 (0 = globalni događaj poput circuit_breaker)
      if (data.userId && data.userId > 0) {
        io.to(`user:${data.userId}`).emit(eventName, data);
      } else {
        // Globalni događaji (npr. circuit_breaker sa userId: 0) idu svima
        io.emit(eventName, data);
      }
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Socket.io emit failed: ${err.message}`);
    }
  }

  /**
   * Promise-based delay.
   */
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // ================================================
  // POMOĆNE FUNKCIJE
  // ================================================

  /**
   * Proveri da li je korisnik već iskoristio dnevni limit auto-executed trade-ova.
   *
   * Računa sve auto-executed trade-ove (ai-monitor alerti sa statusom 'executed'
   * i isAutoExecuted=true) kreirane danas (od ponoći u lokalnoj vremenskoj zoni).
   *
   * Limit se čuva u user polju `ai_trader_max_daily_trades` (Trading Settings).
   * Ako limit nije postavljen ili je 0, smatra se da nema ograničenja.
   */
  /**
   * Read a user's CURRENT session-gate context (timezone + per-strategy inactive
   * sessions), with a short TTL cache (see `sessionGateCache`).
   *
   * Zones store `inactiveSessions` from parse time, so relying on the zone copy meant
   * an edit made while the server was running would not take effect until the next
   * re-parse — the strategy kept trading through a session the user had just paused.
   *
   * PER-STRATEGY: the context maps each strategy id to its own list, so pausing Asia
   * on one strategy no longer mutes the user's other strategies.
   */
  private async getSessionGateContext(
    userId: number
  ): Promise<{ timeZone: string | null; byStrategyId: Map<string, string[]> }> {
    const now = Date.now();
    const cached = this.sessionGateCache.get(userId);
    if (cached && now - cached.at < PriceEngine.INACTIVE_SESSIONS_TTL_MS) {
      return { timeZone: cached.timeZone, byStrategyId: cached.byStrategyId };
    }

    const ctx = await resolveSessionGateContext(this.strapi, userId);
    this.sessionGateCache.set(userId, { ...ctx, at: now });
    return ctx;
  }

  /**
   * Throttled upozorenje kada zona nosi stil koji engine ne prepoznaje i tiho
   * padne na `DEFAULT_STYLE` (`day_trading`). Bez ovoga korisnik vidi log
   * "day_trading" iako je u strategiji izabrao npr. scalping — i to izgleda kao
   * bug u engine-u, a stvarno se primenjuju pogrešna pravila po stilu.
   * Keyed per user+strategy, at most once per 10 minutes.
   */
  private warnStyleFallback(z: any, issue: string): void {
    const key = `style:${z.userId}:${z.strategyId || z.strategyName || '?'}`;
    const last = this.styleWarnAt.get(key) || 0;
    if (Date.now() - last < 600_000) return;
    this.styleWarnAt.set(key, Date.now());

    this.strapi.log.warn(`[PriceEngine] ⚠️ ${issue}`);
    this.emitSocketEvent('price-engine:log', {
      userId: z.userId,
      phase: 'phase3',
      status: 'style_fallback',
      pair: z.pair,
      timeframe: z.timeframe,
      strategyName: z.strategyName,
      receivedStyle: String(z.style ?? ''),
      resolvedStyle: normalizeStyle(z.style),
      message: `[PE] ⚠️ ${issue}`,
      timestamp: Date.now(),
    });
  }

  /**
   * Emit a throttled `session_paused` engine log for zones hidden by the session
   * gate, so the UI can show WHY a strategy is not trading (instead of going silent).
   * Keyed per user+strategy, at most once per 5 minutes.
   */
  private emitSessionGateLogs(
    zones: any[],
    gateByUser: Map<number, { timeZone: string | null; byStrategyId: Map<string, string[]> }>
  ): void {
    const seen = new Set<string>();
    for (const z of zones) {
      const gate = gateByUser.get(z.userId);
      if (!gate) continue;

      // TWO causes, both must reach the UI the same way:
      //  - the STYLE only trades certain sessions (scalping → London + NY);
      //  - the user ticked a session OFF on the strategy (inactiveSessions).
      const styleAllowed = getStyleProfile(z.style).sessions;
      const live = z.strategyId ? gate.byStrategyId.get(z.strategyId) : undefined;
      const inactive = live !== undefined ? live : (Array.isArray(z.inactiveSessions) ? z.inactiveSessions : []);
      // Advisory styles yield to the user's list, so a style-imposed pause must be
      // reported only when the style window actually applies.
      const styleBlocked = styleAllowed.length > 0
        && !isWithinStyleSessions(z.style, inactive);
      const inactiveGated = inactive.length > 0 &&
        isStrategyGatedBySessions(gate.byStrategyId, z.strategyId, z.inactiveSessions, gate.timeZone);

      if (!styleBlocked && !inactiveGated) continue;

      const cause: 'inactive' | 'style_window' = inactiveGated ? 'inactive' : 'style_window';
      const blocked = cause === 'style_window' ? sessionsBlockedByStyle(styleAllowed) : inactive;

      const key = `session_gate:${z.userId}:${z.strategyId || z.strategyName || '?'}:${cause}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const last = this.sessionGateLogAt.get(key) || 0;
      if (Date.now() - last < 300_000) continue;
      this.sessionGateLogAt.set(key, Date.now());

      // Name only the session that is ACTUALLY running now, never one that ended.
      const activeNow = sessionsActiveNow(blocked);
      const shown = activeNow.length > 0 ? activeNow : blocked;
      const names = shown.map((id: string) => getTradingSession(id)?.label || id).join(', ');

      // Compute the local + UTC resume time (first matching session's end).
      let resume = '';
      let resumeUtc = '';
      for (const id of shown) {
        const s = getTradingSession(id);
        if (!s) continue;
        const win = sessionLocalWindow(id, gate.timeZone);
        if (win) { resume = win.toLabel; }
        if (s) { resumeUtc = s.toLabel; }
        if (win || s) break;
      }

      const reason =
        cause === 'style_window'
          ? `the "${normalizeStyle(z.style)}" style trades only ${
              styleAllowed.map((id: string) => getTradingSession(id)?.label || id).join(' + ')
            }`
          : `${names} session${shown.length > 1 ? 's' : ''} active`;

      this.emitSocketEvent('price-engine:log', {
        userId: z.userId,
        phase: 'session_gate',
        status: 'paused',
        pair: z.pair,
        timeframe: z.timeframe,
        strategyName: z.strategyName,
        gateCause: cause,
        sessionNames: names,
        resumeAtLocal: resume,
        resumeAtUtc: resumeUtc,
        timeZone: gate.timeZone,
        message:
          `⏸️ Paused — ${reason}` +
          `${resume ? ` (resumes ${resume} local${resumeUtc ? ` / ${resumeUtc} UTC` : ''})` : ''}. ` +
          `Strategy "${z.strategyName || 'n/a'}" is not trading.`,
        timestamp: Date.now(),
      });
    }
  }

  private async hasReachedDailyTradeLimit(userId: number): Promise<boolean> {
    try {
      // Dobavi korisnika i njegov dnevni limit
      const user = await this.strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });

      if (!user) return false;

      const maxDailyTrades = user.ai_trader_max_daily_trades;
      // Ako limit nije postavljen ili je 0 → nema ograničenja
      if (!maxDailyTrades || maxDailyTrades <= 0) return false;

      // Izračunaj početak dana (ponoć) u lokalnoj vremenskoj zoni
      const now = new Date();
      const startOfDay = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        0, 0, 0, 0
      );

      // Prebroji auto-executed trade-ove od ponoći.
      // Uzimamo u obzir i 'executed' i 'pending_review' status, jer:
      // - 'executed' = trejd je izvršen preko Capital.com API-ja
      // - 'pending_review' = alert je kreiran i trejd se upravo izvršava (sprečava race condition)
      // Ovo sprečava situaciju gde sledeći tick stigne pre nego što se status ažurira na 'executed'.
      const todayTrades = await this.strapi.db.query('api::ai-monitor.ai-monitor').count({
        where: {
          user: userId,
          isAutoExecuted: true,
          publishedAt: { $gte: startOfDay.toISOString() },
          $or: [
            { status: 'executed' },
            { status: 'pending_review' },
          ],
        },
      });

      if (todayTrades >= maxDailyTrades) {
        if (todayTrades === maxDailyTrades) {
          this.strapi.log.info(
            `[PriceEngine] ⏸️ User ${userId}: daily trade limit reached (${todayTrades}/${maxDailyTrades}). Monitoring paused.`
          );
        }
        return true;
      }

      return false;
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Failed to check daily trade limit for user ${userId}: ${err.message}`);
      return false; // Fail safe — dozvoli nastavak monitoringa
    }
  }

  /**
   * Pronađi owner (app owner) korisnika — kešira se posle prvog dohvatanja
   * da izbegnemo SQLite "Unable to acquire a connection" na svakom poll ciklusu.
   */
  private async getOwnerUser(): Promise<any> {
    if (this.ownerUserLoaded) return this.ownerUserCache;

    const ownerEmail = process.env.JOURNAL_USER_EMAIL;
    if (!ownerEmail) {
      this.strapi.log.warn('[PriceEngine] JOURNAL_USER_EMAIL not set, cannot authenticate');
      return null;
    }

    const user = await this.strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email: ownerEmail },
    });

    if (user) {
      this.ownerUserCache = user;
      this.ownerUserLoaded = true;
    }

    return user;
  }

  /**
   * Dohvati listu email adresa svih korisnika koji su u
   * ai_monitor_auto_execute_users listi (vlasnik im je dozvolio auto-execute).
   * Ovo se koristi za slanje email notifikacija svim zainteresovanim korisnicima.
   */
  private async getAutoExecuteNotificationEmails(): Promise<string[]> {
    try {
      const ownerUser = await this.getOwnerUser();
      if (!ownerUser) return [];
      const rawAllowed = ownerUser.ai_monitor_auto_execute_users;
      const allowedUserIds: number[] = Array.isArray(rawAllowed) ? rawAllowed : [];
      if (allowedUserIds.length === 0) return [];

      const users = await this.strapi.db.query('plugin::users-permissions.user').findMany({
        where: { id: { $in: allowedUserIds } },
      });

      return users.map((u: any) => u.email).filter(Boolean);
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] Failed to get auto-execute notification emails: ${err.message}`);
      return [];
    }
  }

  /**
   * Pošalji email notifikaciju svim korisnicima koji imaju auto-execute dozvolu.
   */
  private async sendAutoExecuteEmailNotification(alertData: {
    pair: string;
    direction: string;
    entryZone: string;
    stopLoss: string;
    takeProfit: string;
    confidence: number;
    reasoning: string;
    type: string;
    timeframe: string;
    createdAt: string;
    suggestedSize?: number;
    riskAmount?: number;
    accountBalance?: number;
    riskPercent?: number;
    riskRewardRatio?: number;   // NOVO: dinamički RR
    rrSource?: string;          // NOVO: izvor RR-a
  }): Promise<void> {
    try {
      const { sendTradeAlertEmail } = await import('./email.js');
      const emails = await this.getAutoExecuteNotificationEmails();

      if (emails.length === 0) {
        this.strapi.log.debug('[PriceEngine] No auto-execute notification emails to send');
        return;
      }

      for (const email of emails) {
        try {
          const result = await sendTradeAlertEmail(email, alertData);
          if (result.success) {
            this.strapi.log.info(`[PriceEngine] 📧 Email sent to ${email} for ${alertData.pair}`);
          } else {
            this.strapi.log.warn(`[PriceEngine] 📧 Email not sent to ${email}: ${result.message}`);
          }
        } catch (err: any) {
          this.strapi.log.warn(`[PriceEngine] 📧 Failed to send email to ${email}: ${err.message}`);
        }
      }
    } catch (err: any) {
      this.strapi.log.warn(`[PriceEngine] 📧 Email notification error: ${err.message}`);
    }
  }

  /**
   * Proveri da li korisnik ima aktivnu Socket.io sesiju.
   * Ako nema, preskačemo Fazu 3 (LLM) i Fazu 4 (trade) za njega.
   */
  /**


   * Vrati statistiku za monitoring.
   */
  /**
   * The epics the Price Engine is actively monitoring (from its active zones).
   * Used by the Trade Manager before releasing a shared WS subscription.
   */
  getActiveZoneEpics(): string[] {
    return Array.from(this.activeZones.keys());
  }

  getStats() {
    return {
      ...this.stats,
      activeZones: this.countTotalZones(),
      activeUsers: this.countUsers(),
      trackedEpics: Array.from(this.activeZones.keys()),
      candleBuilders: this.candleManager.getStats(),
      circuitBreaker: this.circuitBreaker ? this.circuitBreaker.getStats() : null,
      isActive: this.isActive,
      config: this.config,
    };
  }

  /**
   * Debug: prikaži sve aktivne zone.
   */
  debugZones(): string {
    let output = '';
    Array.from(this.activeZones.entries()).forEach(([epic, zones]) => {
      output += `\n${epic}:`;
      zones.forEach(z => {
        const rrInfo = z.riskRewardRatio
          ? ` RR=1:${z.riskRewardRatio}(${z.rrSource || 'manual'})`
          : ' RR=auto';
        output += `\n  [${z.userId}] ${z.pair} ${z.entryZoneMin}-${z.entryZoneMax} @${z.timeframe} | auto=${z.autoExecute} risk=${z.riskPercent}%${rrInfo} "${z.strategyName}"`;
      });
    });
    return output || '(no active zones)';
  }
}

// ================================================
// SINGLETON INSTANCA
// ================================================

/** Globalna instanca Price Engine-a (dostupna preko strapi.priceEngine) */
let instance: PriceEngine | null = null;

/**
 * Inicijalizuj Price Engine (poziva se iz index.ts bootstrap).
 */
export async function initializePriceEngine(strapi: any): Promise<PriceEngine> {
  if (instance) {
    strapi.log.warn('[PriceEngine] Already initialized, stopping old instance...');
    instance.stop();
  }

  instance = new PriceEngine(strapi);
  await instance.initialize();

  // Sačuvaj instancu u strapi za pristup iz drugih servisa
  (strapi as any).priceEngine = instance;

  return instance;
}

/**
 * Dobavi instancu Price Engine-a.
 */
export function getPriceEngine(): PriceEngine | null {
  return instance;
}

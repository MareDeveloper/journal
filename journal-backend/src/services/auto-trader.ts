/**
 * Auto-Trade Service
 *
 * Samostalan servis koji radi paralelno sa Price Engine-om.
 *
 * Ključne karakteristike:
 * - Ne koristi korisnički-definisane zone (sam računa zone iz cena)
 * - Koristi WebSocket (capital-stream.ts) umesto polling-a
 * - Trading style iz strategije određuje broj sveća za kalkulaciju trenda
 * - Daily limit i risk percent iz Trading Settings korisnika
 * - 5-minutni cooldown (vs 15 min za AI Monitor)
 * - Samo strategije sa autoTradeEnabled: true
 * - Samo jedna strategija po korisniku može biti aktivna (mutual exclusion)
 */

import { SpreadCircuitBreaker, getSpreadCircuitBreaker } from './spread-circuit-breaker';
import { resolveEpic as resolveEpicDynamic } from '../api/agent/services/market-data';
import type { MarketContext } from '../api/agent/services/market-data';
import { calculateSLTP, calculateATRFromCandles, calculateDynamicRR, STYLE_ZONE_LOOKBACK, DEFAULT_ZONE_LOOKBACK } from './sl-tp-calculator';
import { styleCooldownMs, isWithinStyleSessions, getStyleProfile, normalizeStyle, timeframeMs } from './style-profile';
import { nodeDecisionFunnel, assessZoneStrengthFromWidth, findPreviousCandle } from './node-decision';
import type { TrendMode } from './node-decision';
import { resolveSessionGateContext, normalizeInactiveSessions, getTradingSession, sessionLocalWindow, isStrategyGatedBySessions, sessionsBlockedByStyle, sessionsActiveNow } from './trading-sessions';
import { capSizeByNotional, MAX_POSITION_LEVERAGE } from './position-sizing';
import {
  assessSizeFeasibility,
  affordableStopDistance,
  scaleTakeProfitForStopChange,
} from './sizing-gate';
import { SMALL_ACCOUNT_THRESHOLD } from './sl-width-policy';
import { evaluateConfidence, resolveUserMinConfidence, describeRrEconomics } from './confidence-gate';
import { resolveUserRiskPercent, normalizeRiskPercent, DEFAULT_RISK_PERCENT } from './risk-settings';
import { resolveTradingEnvironment } from './trading-environment';
import { buildSetupSnapshot, buildEntryCandles } from './setup-snapshot';
import { executeTrade as executeTradeOnCapital } from '../api/ai-trader/services/ai-trader';
import { recordEngineLog, recordReasoning } from './engine-log-store';

// ================================================
// INTERFEJSI
// ================================================

/**
 * KOJI je stage odbio setup — dijagnostika za UI i za "zašto nema trejdova".
 *
 * Ranije su sva odbijanja posle LLM-a izgledala isto u logu ("skipped"/"rejected"),
 * pa se nije moglo razlikovati da li je pao confidence prag, SL cap, naučena
 * memorija gubitka, korisničko pravilo ili dnevni limit. Svaki od njih ima
 * DRUGAČIJU popravku — bez ovog polja dijagnostika je bila nagađanje.
 */
export type AutoRejectStage =
  /** Node hard filter (SL cap, RR, trend, confirmation, ranging) — pre LLM-a. */
  | 'node_setup_invalid'
  /** LLM je ocenio setup kao nevalidan. */
  | 'llm_setup_invalid'
  /** Ispod korisnikovog `minConfidence` praga. */
  | 'confidence_below_min'
  /** High-impact news blokada. */
  | 'news_guard'
  /** Identičan setup je već izgubljen (learning). */
  | 'lost_setup_memory'
  /** Korisničko pravilo tipa "block". */
  | 'user_rule'
  /** Dnevni limit broja trejdova. */
  | 'daily_limit'
  /** SL/TP ne pristaje stilu (SL cap / timeframu). */
  | 'sl_not_within_style'
  /** Sizing nemoguć (minDealSize vs rizik). */
  | 'sizing_infeasible'
  /** Sesijski gate (stil ili korisnikov izbor). */
  | 'session_gated';

export interface AutoTradeConfig {
  userId: number;
  strategyId: string;
  strategyName: string;
  strategyDescription?: string;
  style?: string;             // Trading style iz strategije
  pair: string;               // Npr. "EUR/USD"
  epic: string;               // Capital.com epic
  timeframe: string;          // Npr. "15m"
  environment: 'demo' | 'real';
  riskPercent: number;        // Iz Trading Settings (risk_percent)
  maxDailyTrades: number;     // Iz Trading Settings (ai_trader_max_daily_trades)
  riskRewardRatio?: number;   // Iz strategije
  /** Da li je partial TP + SL-to-BE uključen za ovu strategiju (default true) */
  partialTpEnabled?: boolean;
  /**
   * Da li je korisnik DODIRNUO to polje u formi.
   *
   * Bez ovoga se ne može razlikovati „korisnik je izabrao partial ON" od „polje nikad
   * nije postavljeno, pa je default ON". Trade Manager poštuje strategiju SAMO kada je
   * ovo `true` — inače izlaznu politiku preuzima profil stila (scalping = 100% na 1R).
   */
  partialTpExplicit?: boolean;
  /** Per-strategy: odbij ako actualRR < riskRewardRatio (strogi minimum RR). */
  enforceTargetRR?: boolean;
  /** Per-strategy: trend-following only — odbij counter-trend ulaze. */
  /**
   * Koliko strogo se primenjuje trend-following (trading timeframe).
   * 'strict' | 'soft' | 'off' — vidi `TrendMode` u node-decision.ts.
   */
  trendMode?: TrendMode;
  /**
   * @deprecated Koristi `trendMode`. `true` bez `trendMode` = 'soft'.
   */
  trendFollowingOnly?: boolean;
  /** Per-strategy: zahtevaj confirmation candle pre ulaska. */
  requireConfirmationCandle?: boolean;
  /** Per-strategy: odbij ulaz kada tržište rangira / je choppy. */
  avoidRangingMarket?: boolean;
  /** Trading sessioni (UTC) tokom kojih je strategija NEAKTIVNA (soft gate). */
  inactiveSessions?: string[];
  /** Da li auto-trader sme da trguje za ovog korisnika i kada je izlogovan (nema aktivnu sesiju) */
  runsWhenLoggedOut: boolean;
}

interface ZoneRetestInfo {
  retestCount: number;
  lastRetestAt: number;
  /** Candle na kojoj je poslednji put brojan retest — sprecava duplo
   *  brojanje iste zone na istom candle-u. */
  lastRetestCandle: string | null;
  /** Da li je cena trenutno u ovoj zoni (trajan boravak) — sprecava
   *  brojanje svakog 2-sekundnog polla kao novog retesta. */
  currentlyInZone: boolean;
}

/** Proširena zona sa metrikama snage za LLM kontekst */
interface ExtendedZone {
  min: number;
  max: number;
  direction: 'BUY' | 'SELL';
  strength: 'strong' | 'moderate' | 'weak';
  candleCount: number;        // Broj high-volume sveća koje formiraju zonu
  avgVolumeRatio: number;     // Prosečan volume ratio (× median)
  source: string;             // Odakle je zona: 'supply_demand' | 'support_resistance' | 'ema20' | 'high_low'
}

interface AutoTradeState {
  active: boolean;
  lastLLMCheck: number;       // Timestamp poslednjeg LLM poziva (cooldown)
  lastTradeAt: number;        // Timestamp poslednjeg trejda
  todayTradeCount: number;    // Broj današnjih trejdova
  lastCandle: any | null;     // Poslednji zatvoreni candle
  lastZoneCheck: number;      // Timestamp poslednje provere zona
  lastZoneCount: number;      // Broj pronađenih zona na poslednjoj proveri
  lastInZone: boolean;        // Da li je cena bila u zoni na poslednjoj proveri
  lastAnalyzedCandleKey: string | null; // Ključ poslednje analizirane sveće (sprečava duple LLM pozive za isti candle)
  /** Runtime tracking retesta zona — ključ: `${pair}:${zoneMin}-${zoneMax}`, vrednost: broj retesta i vreme */
  zoneRetestTracker: Map<string, ZoneRetestInfo>;
  /**
   * Rate-limit za sizing-skip logove — ključ: `${pair}:${direction}:${reason}`,
   * vrednost: timestamp poslednjeg emitovanog događaja.
   *
   * Zašto: gate odbija trejd na SVAKOM zatvorenom candle-u (svakih 15m), pa je
   * korisnik dobijao identičnu poruku "broker minimum … would risk …%" posle
   * svakog node odobrenja. Jedan događaj po uzroku unutar cooldown-a je dovoljan
   * da korisnik vidi problem, a da log ne bude zatrpan.
   */
  sizingSkipLogAt: Map<string, number>;
}

// ================================================
// Broj sveća po trading style-u za LLM kontekst
// ================================================
// Ove vrednosti kontrolišu koliko sveća se prosleđuje LLM-u za analizu.
// Veći broj = više konteksta, ali i više tokena.
// Style dolazi iz strategije koju je korisnik selektovao (ne hardkodovano).
// Broj sveća po stilu je CENTRALNO definisan u sl-tp-calculator.ts, sada
// RAZDVOJENO: STYLE_ZONE_LOOKBACK (S/D zone + support/resistance) i
// STYLE_LLM_CANDLE_COUNT (LLM kontekst). Zone koriste kraći (svež) prozor,
// a LLM duži kontekst.

/**
 * Koliko dugo se isti sizing-skip uzrok NE ponavlja u korisničkom logu.
 *
 * Gate se proverava na svakom zatvorenom candle-u (5m/15m/1H), pa bi bez ovoga
 * korisnik dobijao identičnu poruku "broker minimum … would risk …%" posle
 * svakog node odobrenja. 15 min = jedna 15m sveća: dovoljno da poruka ostane
 * vidljiva, a da log ne bude zatrpan. Server log beleži svaki pokušaj.
 */
const SIZING_SKIP_LOG_COOLDOWN_MS = 15 * 60 * 1000;

// ================================================
// AUTO TRADER KLASA
// ================================================

export class AutoTrader {
  private strapi: any;
  private configs: Map<string, AutoTradeConfig> = new Map(); // key: `${userId}:${strategyId}`
  private states: Map<string, AutoTradeState> = new Map();
  private isRunning: boolean = false;

  /**
   * Prilagodi intervale na osnovu timeframe-a strategije.
   * Manji timeframe = češće provere, veći timeframe = ređe (štedi AI tokene).
   *
   * ⚡ OPTIMIZOVANO: Sada proveravamo na svaki WebSocket tick (1 sekunda).
   * Cene dolaze tick-by-tick preko WebSocket-a, provera zone je O(1) matematika
   * bez API poziva — nema razloga da čekamo. Intra-candle "touch detection"
   * dodatno ubrzava detekciju proboja zone.
   */
  private getZoneCheckInterval(_timeframe: string): number {
    return 2000; // 3 sekunde — proveri na svaki WebSocket tick
  }

  /**
   * Cooldown između LLM poziva za istu strategiju.
   *
   * ⚡ OPTIMIZOVANO: Smanjeno na 1 minut uniformno. LLM troškovi su prihvatljivi,
   * a brže donošenje odluka je prioritet. Capital.com API rate limit (3 req/s)
   * nije pogođen jer LLM pozivi idu direktno na Gemini/OpenAI API.
   */
  private getLLMCooldown(timeframe: string, style?: string): number {
    // Cooldown skalira sa svećom i stilom (STYLE_PROFILES.cooldownCandles):
    // fiksnih 60s je na 5m skalpu preskakalo sveću, a na 1H zvalo LLM besmisleno često.
    return styleCooldownMs(style, timeframe);
  }

  /** Spread Circuit Breaker — štiti od news event i abnormalnog spread-a */
  private circuitBreaker: SpreadCircuitBreaker | null = null;
  /** Da li je spread breaker upravo aktivirao (za logovanje bez dupliranja) */
  private lastBrokenLogged: Map<string, number> = new Map();
  /** Throttle za "skipped due to spread breaker" engine-log poruke (po epic-u) */
  private lastSpreadSkipLogged: Map<string, number> = new Map();

  /** 
   * Keš zona za intra-candle touch detection.
   * Popunjava se u checkSetup(), koristi u processTick() za brzu proveru
   * da li je cena u zoni bez REST API poziva.
   * key: `${userId}:${strategyId}`, value: zona[] 
   */
  private cachedZones: Map<string, Array<{ min: number; max: number; direction: string }>> = new Map();

  /**
   * Keš pre-trade checkliste — izbegava DB query na svaki tick.
   * Pošto se checklista menja samo kada korisnik ručno edituje trading plan,
   * dovoljno je da je keširamo na duži period.
   * key: `${userId}`, value: { checklistStr: string, timestamp: number }
   */
  private checklistCache: Map<string, { checklistStr: string; pendingCount: number; pendingItems: string[]; timestamp: number }> = new Map();
  private readonly CHECKLIST_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minuta

  /**
   * Keš dnevne brojača trejdova po KORISNIKU (svi parovi zajedno).
   * Koristi se za daily limit — identično kao price-engine (hasReachedDailyTradeLimit):
   * broji SVE izvršene (executed + pending_review) auto-trejdove od ponoći,
   * agregirano preko svih parova/strategija.
   * Kratki TTL (5s) da ne opteretimo bazu na svaki tick po svakom config-u.
   * key: `${userId}`, value: { count, timestamp }
   * `failed` flag označava da je poslednji DB upit bacio grešku (backoff).
   */
  private dailyTradeCountCache: Map<string, { count: number; timestamp: number; failed?: boolean }> = new Map();
  private readonly DAILY_TRADE_COUNT_CACHE_TTL_MS = 5 * 1000; // 5 sekundi
  /**
   * Backoff TTL za DB-down stanje: kada count() query ne uspe, keširamo
   * marker (count: 0) sa ovim TTL-om da NE spam-ujemo bazu na svaki tick.
   * Duži je od uspešnog keša da bismo dali vremenu connection pool da se oporavi.
   */
  private readonly DAILY_TRADE_COUNT_FAILURE_BACKOFF_MS = 15 * 1000; // 15 sekundi

  /**
   * Cache of each user's LIVE session-gate context (timezone + per-strategy inactive
   * sessions), short TTL. The tick handler runs many times/second per config, so one
   * DB read per TTL per user is plenty; edits still reach the gate within the TTL.
   */
  private sessionGateCache: Map<number, { timeZone: string | null; byStrategyId: Map<string, string[]>; at: number }> = new Map();
  private readonly SESSION_GATE_CACHE_TTL_MS = 15 * 1000; // 15 sekundi

  /** Throttle for the visible "paused by session" engine log (ms since epoch). */
  private sessionPausedLogAt: Map<string, number> = new Map();

  /** In-flight refresh promise — serializes concurrent refresh() calls. */
  private refreshInFlight: Promise<void> | null = null;

  /**
   * Keš za MarketContext (cene, sveće, trend) — izbegava Capital.com API rate limit.
   * Pošto se sveće formiraju na 5-15 minuta, nema potrebe za dohvatanjem češće od 30s.
   * key: `${userId}:${pair}:${timeframe}`, value: { marketCtx, timestamp }
   */
  private marketContextCache: Map<string, { marketCtx: any; timestamp: number }> = new Map();
  private readonly MARKET_CTX_CACHE_TTL_MS = 30 * 1000; // 30 sekundi

  /**
   * Keš otvorenih pozicija (per user+env). `checkSetup()` se poziva na ~svaki tick
   * (zone interval je 2s) i radi REST `getOpenPositions()`. Na real nalogu taj poziv
   * traje ~600-900ms, pa je gušio tick processing (izgledalo je kao da engine "ne radi").
   * Pozicija se ne otvori/zatvori u okviru 2s, pa je kratak TTL bezbedan i drastično
   * smanjuje REST pritisak na Capital.com (3 req/s limit).
   */
  private openPositionsCache: Map<string, { positions: any[]; timestamp: number }> = new Map();
  private readonly OPEN_POSITIONS_CACHE_TTL_MS = 5 * 1000; // 5 sekundi

  /** Cleanup funkcija za tick listener (vraćena iz addOnTickListener) */
  private removeTickListener: (() => void) | null = null;
  /** Tick-listener cleanups, one per stream (demo + real). */
  private removeTickListeners: Array<() => void> = [];

  /**
   * EPICs this AutoTrader has itself subscribed to on the shared stream. Tracked so
   * `subscribeToStreams()` (called on start AND on every watchdog restart) does not
   * bump the stream's ref-count repeatedly, and so `unsubscribeAllFromStreams()`
   * releases exactly the reference we took.
   */
  private autoSubscribedEpics: Set<string> = new Set();
  /** Brojač primljenih tickova po EPIC-u — samo za proof-of-life logovanje. */
  private tickCounters: Map<string, number> = new Map();

  /**
   * Watchdog timer — proverava da li Capital stream i dalje radi.
   * Ako nema tick-ova duže od WATCHDOG_TIMEOUT_MS, restartuje stream.
   */
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastTickTimestamp: number = 0;
  private readonly WATCHDOG_INTERVAL_MS = 30 * 1000;  // Proverava svakih 30s
  private readonly WATCHDOG_TIMEOUT_MS = 3 * 60 * 1000; // Smatra mrtvim ako nema tick-a 3 min

  constructor(strapi: any) {
    this.strapi = strapi;
  }

  /**
   * Broj sveća (kontekst) za dati trading style — koristi centralnu
   * STYLE_CANDLE_COUNT tabelu iz sl-tp-calculator.ts.
   * Ovaj isti broj koriste i LLM i node zone, tako da su konzistentni.
   */
  private getStyleCandleCount(style?: string): number {
    const key = (style || '').trim().toLowerCase();
    return STYLE_ZONE_LOOKBACK[key] || DEFAULT_ZONE_LOOKBACK;
  }

  // ================================================
  // PUBLIC API
  // ================================================

  async start(): Promise<void> {
    if (this.isRunning) {
      this.strapi.log.warn('[AutoTrader] Already running');
      return;
    }

    this.isRunning = true;
    this.strapi.log.info('[AutoTrader] 🚀 Starting Auto-Trader...');

    await this.loadConfigs();

    // Dohvati globalni SpreadCircuitBreaker (inicijalizovan u PriceEngine)
    this.circuitBreaker = getSpreadCircuitBreaker();
    if (this.circuitBreaker) {
      this.strapi.log.info('[AutoTrader] ✅ SpreadCircuitBreaker attached');
    } else {
      this.strapi.log.warn('[AutoTrader] ⚠️ SpreadCircuitBreaker not available (PriceEngine not initialized?)');
    }

    // Subscribe na WebSocket tickove za sve aktuelne EPIC-ove
    await this.subscribeToStreams();

    // ⚡ Pokreni watchdog timer — proverava da li Capital stream i dalje radi
    this.startWatchdog();

    this.strapi.log.info(`[AutoTrader] ✅ Started with ${this.configs.size} active auto-trade configs`);
  }

  /**
   * Watchdog: restartuje stream ako nema tick-ova duže od WATCHDOG_TIMEOUT_MS.
   */
  private startWatchdog(): void {
    this.lastTickTimestamp = Date.now();
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      const elapsed = Date.now() - this.lastTickTimestamp;
      if (elapsed > this.WATCHDOG_TIMEOUT_MS) {
        // MARKET-CLOSED GUARD: over the weekend the broker sends no ticks for days.
        // Restarting the stream then is pointless and burn a Capital.com session each
        // time (the log showed a restart every 3 minutes all weekend). Only recover
        // when a subscribed market is actually open.
        if (!this.hasAnyOpenMarketSubscription()) {
          // Keep the clock fresh so we do not "catch up" with a burst on Monday.
          this.lastTickTimestamp = Date.now();
          const lastIdleLog = this.lastBrokenLogged.get('wd:market_closed') || 0;
          if (Date.now() - lastIdleLog >= 30 * 60 * 1000) {
            this.lastBrokenLogged.set('wd:market_closed', Date.now());
            this.strapi.log.info(
              `[AutoTrader] 💤 Watchdog idle: no ticks for ${Math.round(elapsed / 1000)}s but ` +
              `every subscribed market is CLOSED (weekend/holiday) — no restart needed.`
            );
          }
          return;
        }

        this.strapi.log.warn(
          `[AutoTrader] ⚠️ Watchdog: no ticks for ${Math.round(elapsed / 1000)}s. Restarting stream subscription...`
        );
        this.subscribeToStreams().catch(err => {
          this.strapi.log.error(`[AutoTrader] Watchdog restart failed: ${err.message}`);
        });
        this.lastTickTimestamp = Date.now();
      }
    }, this.WATCHDOG_INTERVAL_MS);
    if (this.watchdogTimer) this.watchdogTimer.unref();
  }

  /**
   * True when at least one configured pair's market is open right now.
   * Used by the watchdog so a weekend is not mistaken for a dead feed.
   * Unknown/missing info counts as OPEN (better to attempt recovery than to stay silent).
   */
  private hasAnyOpenMarketSubscription(): boolean {
    if (this.configs.size === 0) return false;
    try {
      const { getMarketStatus } = require('../api/agent/services/market-hours');
      for (const config of this.configs.values()) {
        const status = getMarketStatus(config.pair);
        if (!status || status.open) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  async stop(): Promise<void> {
    this.isRunning = false;

    // Zaustavi watchdog timer
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }

    // Ukloni tick listener-e (po stream-u)
    for (const rm of this.removeTickListeners) {
      try { rm(); } catch { /* ignore */ }
    }
    this.removeTickListeners = [];
    if (this.removeTickListener) {
      // legacy single ref (kept for safety)
      this.removeTickListener();
      this.removeTickListener = null;
    }

    // Unsubscribe sa svih EPIC-ova
    await this.unsubscribeAllFromStreams();

    this.strapi.log.info('[AutoTrader] 🛑 Stopped');
  }

  async refresh(): Promise<void> {
    // Serialize concurrent refreshes (a plan save + a settings save can land at the
    // same time). Without this, two interleaved loadConfigs()/unsubscribe/subscribe
    // passes could leave configs and WS subscriptions inconsistent.
    if (this.refreshInFlight) {
      this.strapi.log.info('[AutoTrader] 🔄 Refresh already in progress — coalescing.');
      return this.refreshInFlight;
    }
    this.refreshInFlight = this.doRefresh().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async doRefresh(): Promise<void> {
    this.strapi.log.info('[AutoTrader] 🔄 Refreshing auto-trade configs...');
    // Obriši keširani market context — strategija je možda promenjena
    // (style/timeframe/pair), pa stari kontekst/zone ne smeju da se koriste.
    // Bez ovoga bi do 30s (TTL) AutoTrader koristio zone građene po STAROM stilu
    // dok se ne uradi prvi svež fetch.
    this.marketContextCache.clear();
    const oldEpics = new Set(Array.from(this.configs.values()).map(c => c.epic));
    await this.loadConfigs();
    const newEpics = new Set(Array.from(this.configs.values()).map(c => c.epic));

    // Unsubscribe sa EPIC-ova koji više nisu u upotrebi
    for (const epic of oldEpics) {
      if (!newEpics.has(epic)) {
        await this.unsubscribeEpic(epic);
      }
    }

    // Subscribe na nove EPIC-ove
    for (const epic of newEpics) {
      if (!oldEpics.has(epic)) {
        await this.subscribeEpic(epic);
      }
    }

    this.strapi.log.info(`[AutoTrader] ✅ Refreshed: ${this.configs.size} active auto-trade configs`);

    // Make the refresh VISIBLE in the live engine log. An environment switch used to
    // stop the engine silently; now the user sees that configs were reloaded and on
    // which account the engine will trade next.
    try {
      const envs = Array.from(new Set(Array.from(this.configs.values()).map(c => c.environment)));
      const userIds = Array.from(new Set(Array.from(this.configs.values()).map(c => c.userId)));
      for (const userId of userIds) {
        const mine = this.getActiveConfigs().filter(c => c.userId === userId);
        if (mine.length === 0) continue;
        const pairs = mine.map(c => `${c.pair}@${c.environment}`).join(', ');
        this.emitSocketEvent('price-engine:log', {
          userId,
          phase: 'health',
          status: 'configs_reloaded',
          message:
            `🔄 Auto-Trader configs reloaded: ${mine.length} strategy pair(s) — ${pairs}. ` +
            `Trading account: ${Array.from(new Set(mine.map(c => c.environment))).join(' + ')}, ` +
            `daily limit ${mine[0].maxDailyTrades === Infinity ? 'unlimited' : mine[0].maxDailyTrades}.`,
          timestamp: Date.now(),
        });
      }
      if (envs.length > 0) {
        this.strapi.log.info(`[AutoTrader] 🌍 Trading environment(s) after refresh: ${envs.join(', ')}`);
      }
    } catch {
      // never let logging break a refresh
    }
  }

  getActiveConfigs(): AutoTradeConfig[] {
    return Array.from(this.configs.values());
  }

  getStats(): any {
    return {
      activeConfigs: this.configs.size,
      isRunning: this.isRunning,
      circuitBreaker: this.circuitBreaker ? this.circuitBreaker.getStats() : null,
      configs: Array.from(this.configs.entries()).map(([key, config]) => ({
        key,
        pair: config.pair,
        strategy: config.strategyName,
        timeframe: config.timeframe,
        state: this.states.get(key) ? {
          active: true,
          lastLLMCheck: this.states.get(key)!.lastLLMCheck,
          lastTradeAt: this.states.get(key)!.lastTradeAt,
          todayTradeCount: this.states.get(key)!.todayTradeCount,
          hasLastCandle: this.states.get(key)!.lastCandle !== null,
        } : null,
      })),
    };
  }

  // ================================================
  // TICK PROCESSING (poziva se iz CapitalStream onTick)
  // ================================================

  /**
   * Otvorene pozicije sa kratkim kešom (5s). Vidi `openPositionsCache` za razlog.
   * `force` preskače keš — koristi se neposredno pred egzekuciju trejda, gde
   * zastareli podatak može da dovede do duplog otvaranja.
   */
  private async getOpenPositionsCached(
    userId: number,
    environment: 'demo' | 'real',
    force = false
  ): Promise<any[]> {
    const key = `${userId}:${environment}`;
    const cached = this.openPositionsCache.get(key);
    if (!force && cached && Date.now() - cached.timestamp < this.OPEN_POSITIONS_CACHE_TTL_MS) {
      return cached.positions;
    }
    const { getOpenPositions } = await import('../api/ai-trader/services/ai-trader.js');
    const positions = await getOpenPositions(this.strapi, userId, environment);
    this.openPositionsCache.set(key, { positions, timestamp: Date.now() });
    return positions;
  }

  /**
   * Obradi novi tick sa WebSocket-a.
   * 
   * NE koristi CandleBuilderManager direktno - to radi PriceEngine.
   * Auto-Trader samo pamti poslednju cenu i povremeno proverava
   * zone putem REST API-ja (market-data.ts).
   */
  async processTick(tick: { epic: string; bid: number; ask: number; timestamp: number }): Promise<void> {
    if (!this.isRunning) return;

    // ⚡ Watchdog: ažuriraj vreme poslednjeg tick-a
    this.lastTickTimestamp = Date.now();

    const epic = tick.epic;

    // PROOF-OF-LIFE: log the first tick per EPIC (and then rarely) so a silent feed is
    // distinguishable from a silent engine. Without this, "no logs" could mean either
    // "no ticks arrived" or "ticks arrived but every path is quiet" — impossible to tell.
    const tickLogKey = `tick:${epic}`;
    const seen = (this.tickCounters.get(tickLogKey) || 0) + 1;
    this.tickCounters.set(tickLogKey, seen);
    if (seen === 1 || seen % 500 === 0) {
      this.strapi.log.info(`[AutoTrader] 💓 tick #${seen} ${epic} bid=${tick.bid} ask=${tick.ask}`);
    }

    // ================================================
    // SPREAD CIRCUIT BREAKER — prva linija odbrane
    // ================================================
    // Ako je breaker aktivan za ovaj epic, tick se tiho ispušta.
    // Ovo je redundantna zaštita uz CapitalStream i PriceEngine.
    if (this.circuitBreaker) {
      const status = this.circuitBreaker.update(epic, tick.bid, tick.ask);
      if (status.isBroken) {
        // Log samo jednom u 5 sekundi po EPIC-u (ne zatrpava log)
        const lastLog = this.lastBrokenLogged.get(epic) || 0;
        if (Date.now() - lastLog > 5000) {
          this.lastBrokenLogged.set(epic, Date.now());
          this.strapi.log.debug(
            `[AutoTrader] 🔒 SpreadBreaker ACTIVE for ${epic}: ` +
            `spread=${status.currentSpread.toFixed(5)} baseline=${status.baselineSpread.toFixed(5)}`
          );
        }
        return; // Tick se tiho ispušta — ne obrađuje se dalje
      }
    }
    // ================================================
    // KRAJ SPREAD CIRCUIT BREAKER
    // ================================================

    // Samo ažuriramo poslednju cenu za svaki config koji prati ovaj epic
    for (const [key, config] of this.configs) {
      if (config.epic !== epic) continue;

      const state = this.states.get(key);
      if (!state || !state.active) continue;

      // Trading session soft gate: preskoči config ako je NJEGOVA strategija trenutno
      // u neaktivnoj sesiji (runtime provera — čim sesija prođe, ponovo radi).
      //
      // The list is resolved LIVE from the stored plan instead of `config.inactiveSessions`
      // (which is only as fresh as the last loadConfigs()/refresh()). A strategy edited
      // while the server is up used to keep trading through a session the user had just
      // marked inactive. `risk-settings.ts` does the same for the risk %.
      //
      // PER-STRATEGY + TIMEZONE: gated on `config.strategyId`'s own list, evaluated in
      // the user's local timezone when set — so pausing Asia on one strategy never
      // silences another, and the window matches the user's wall clock.
      // Style-level session window (STYLE_PROFILES.sessions): scalping RECOMMENDS liquid
      // hours. Advisory styles (`sessionsAdvisory: true`) yield to the user's own choice:
      // passing `config.inactiveSessions` makes the style window a pure default, so the
      // strategy no longer dies at 21:00 UTC while the checkboxes are ignored.
      //
      // VAŽNO: ovo se NE sme vratiti kao tihi `continue` — bez emitovanja nema ni
      // bannera ni loga, pa je stranica izgledala kao da engine „ne radi" iako ga je
      // stil pauzirao. Emitujemo isti `session_gate` događaj kao za inactiveSessions.
      const styleSessions = getStyleProfile(config.style).sessions;
      if (styleSessions.length > 0 && !isWithinStyleSessions(config.style, config.inactiveSessions)) {
        this.emitSessionPaused(config, [], null, 'style_window');
        continue;
      }

      const gateContext = await this.getSessionGateContext(config.userId);
      if (isStrategyGatedBySessions(gateContext.byStrategyId, config.strategyId, config.inactiveSessions, gateContext.timeZone)) {
        const liveSessions = gateContext.byStrategyId.get(config.strategyId);
        const inactiveSessions =
          liveSessions !== undefined ? liveSessions : normalizeInactiveSessions(config.inactiveSessions);
        this.emitSessionPaused(config, inactiveSessions, gateContext.timeZone);
        continue;
      }

      // ================================================
      // SESSION GATING — auto-trader i sesija korisnika
      // ================================================
      // Kada korisnik NIJE omogućio "radi i kada sam izlogovan",
      // auto-trader trguje samo dok korisnik ima aktivnu sesiju.
      // Kada je `runsWhenLoggedOut` true (default), auto-trader radi
      // nezavisno od sesije (sve vreme, dok je server pokrenut).
      if (!config.runsWhenLoggedOut) {
        const { SessionTracker } = await import('./session-tracker.js');
        if (!SessionTracker.hasUserActive(config.userId)) {
          // Bešumno preskačemo — korisnik nije aktivan i ovo nije dozvoljeno.
          // Logujemo retko (jednom u 5 min po user-u) da ne zatrpamo log.
          const gateLogKey = `session_gate:${config.userId}`;
          const lastGateLog = this.lastBrokenLogged.get(gateLogKey) || 0;
          if (Date.now() - lastGateLog > 300000) {
            this.lastBrokenLogged.set(gateLogKey, Date.now());
            this.strapi.log.info(
              `[AutoTrader] ⏸️ User ${config.userId} has no active session and "run while logged out" is OFF — pausing ${config.pair}`
            );
          }
          continue;
        }
      }
      // ================================================
      // KRAJ SESSION GATING
      // ================================================

      // Resetuj dnevni brojač ako je novi dan
      this.resetDailyCounterIfNeeded(state);

      // Proveri daily limit — PO KORISNIKU (svi parovi zajedno), identično
      // kao price-engine. Broji sve izvršene + aktivne trejdove od ponoći,
      // pa ako je npr. 3/3 popunjeno na bilo kom paru, ni jedan drugi par
      // ne otvara novi trejd.
      // Ako korisnik nema limit (Infinity), preskačemo DB upit potpuno —
      // nema smisla brojati trejdove kad nijedan limit ne postoji.
      if (Number.isFinite(config.maxDailyTrades)) {
        try {
          const todayTradesUser = await this.getUserTodayTradeCount(config.userId);
          if (todayTradesUser >= (config.maxDailyTrades as number)) continue;
        } catch (err: any) {
          // Db greška ne sme da sruši tick petlju — preskačemo daily-limit
          // proveru za ovaj config i nastavljamo.
          this.strapi.log.warn(
            `[AutoTrader] daily-limit check skipped for user ${config.userId}: ${err.message}`
          );
        }
      }

      const now = Date.now();

      // ================================================
      // ⚡ INTRA-CANDLE TOUCH DETECTION
      // ================================================
      // Pre nego što proverimo zone interval i cooldown, 
      // proveravamo da li je mid cena upravo ušla u zonu.
      // Ovo detektuje proboje zone unutar sveće (ne čekamo zatvaranje).
      //
      // Provera je O(1) — samo matematika, nema API poziva.
      // Ako cena nije u zoni, samo nastavljamo regularnim putem.
      // ================================================
      const midPrice = (tick.bid + tick.ask) / 2;
      const wasPriceInZone = state.lastInZone;

      // Proveri da li je cena u zoni KORISTEĆI poslednje sačuvane zone
      // (iz checkSetup-a). Ovo je brza provera bez REST API poziva.
      if (state.lastZoneCount > 0 && state.lastCandle) {
        const zones = this.cachedZones.get(key);
        if (zones && zones.length > 0) {
          const priceInZone = zones.some(z => midPrice >= z.min && midPrice <= z.max);

          if (priceInZone && !wasPriceInZone) {
            // ⚡ Cena je upravo UŠLA u zonu! Odmah pokreni checkSetup
            // bez obzira na zone interval (ali poštujemo LLM cooldown).
            this.strapi.log.info(
              `[AutoTrader] ⚡ Intra-candle zone touch detected for ${config.pair} @ ${config.timeframe}: price=${midPrice.toFixed(5)}`
            );
            state.lastZoneCheck = 0; // Resetuj da prođe zone interval
          }

          // Ažuriraj lastInZone za sledeći tick
          state.lastInZone = priceInZone;
        }
      }
      // ================================================
      // KRAJ INTRA-CANDLE TOUCH DETECTION
      // ================================================

      // Provera zona — interval zavisi od timeframe-a
      const zoneInterval = this.getZoneCheckInterval(config.timeframe);
      if (now - state.lastZoneCheck < zoneInterval) {
        this.strapi.log.debug(`[AutoTrader] ⏭️ zoneInterval skip for ${key}: ${now - state.lastZoneCheck}ms < ${zoneInterval}ms`);
        continue;
      }
      state.lastZoneCheck = now;

      // Proveri cooldown — zavisi od timeframe-a
      const llmCooldown = this.getLLMCooldown(config.timeframe, config.style);
      if (now - state.lastLLMCheck < llmCooldown) {
        this.strapi.log.debug(`[AutoTrader] ⏭️ cooldown skip for ${key}: ${now - state.lastLLMCheck}ms < ${llmCooldown}ms`);
        continue;
      }

      try {
        this.strapi.log.debug(`[AutoTrader] 🔄 Calling checkSetup for ${key} (epic=${epic})`);
        await this.checkSetup(config, state, Math.abs(Number(tick.ask) - Number(tick.bid)));
      } catch (err: any) {
        this.strapi.log.warn(`[AutoTrader] Error checking setup for ${key}: ${err.message}`);
      }

      // Heartbeat log — prati interval cooldown-a za ovaj timeframe
      const lastHeartbeat = this.lastBrokenLogged.get(`hb:${key}`) || 0;
      if (Date.now() - lastHeartbeat >= llmCooldown) {
        const zoneStatus = state.lastInZone
          ? 'price IN zone ✅'
          : state.lastZoneCount > 0
            ? `${state.lastZoneCount} zones found, price outside`
            : 'no zones found';

        // Dohvati keširane zone za prikaz na frontendu
        const cached = this.cachedZones.get(key) || [];
        const zonesDetail = cached.length > 0
          ? cached.map(z => {
              const zoneKey = `${config.pair}:${z.min.toFixed(5)}-${z.max.toFixed(5)}:${z.direction}`;
              const retestInfo = state?.zoneRetestTracker.get(zoneKey);
              const retestStr = retestInfo ? ` [retested ${retestInfo.retestCount}x]` : '';
              return `${z.direction} ${z.min.toFixed(1)}-${z.max.toFixed(1)}${retestStr}`;
            }).join(', ')
          : '';

        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'heartbeat',
          status: 'watching',
          pair: config.pair,
          timeframe: config.timeframe,
          source: 'auto-trader',
          zones: zonesDetail ? cached.map(z => ({
            direction: z.direction,
            min: z.min,
            max: z.max,
          })) : undefined,
          message: `[Auto] ✅ Heartbeat — watching ${config.pair} @ ${config.timeframe}, ${zoneStatus}${zonesDetail ? ` | Zones: ${zonesDetail}` : ''}`,
          timestamp: Date.now(),
        });
        this.lastBrokenLogged.set(`hb:${key}`, Date.now());
      }
    }
  }

  /**
   * Proveri da li postoji setup za automatski trejd.
   * Dohvata sveće putem REST API-ja i računa zone.
   */
  private async checkSetup(
    config: AutoTradeConfig,
    state: AutoTradeState,
    /** Live spread (ask - bid) iz tick-a — SL floor + costR filter u node-u. */
    liveSpread?: number
  ): Promise<void> {
    // Skip ako je market zatvoren (weekend/holiday)
    try {
      const { getMarketStatus } = await import('../api/agent/services/market-hours.js');
      const marketStatus = getMarketStatus(config.pair);
      if (!marketStatus.open) {
        // Emituj market_closed log samo jednom u 5 minuta
        const marketKey = `mc:${config.pair}`;
        const lastMarketLog = this.lastBrokenLogged.get(marketKey) || 0;
        if (Date.now() - lastMarketLog > 5 * 60 * 1000) {
          this.lastBrokenLogged.set(marketKey, Date.now());
          this.emitSocketEvent('price-engine:log', {
            userId: config.userId,
            phase: 'market_closed',
            status: 'closed',
            pair: config.pair,
            timeframe: config.timeframe,
            message: `[Auto] 🌙 Markets closed for ${config.pair}${marketStatus.reason ? ` (${marketStatus.reason})` : ''}`,
            timestamp: Date.now(),
          });
        }
        return;
      }
    } catch {
      // market-hours module not available, assume open
    }

    // ================================================
    // SPREAD CIRCUIT BREAKER — druga linija odbrane
    // ================================================
    // Ovo je redundantna zaštita za slučajeve gde tick prođe kroz
    // CapitalStream i processTick, ali je spread i dalje abnormalan
    // u trenutku provere setup-a (npr. news event se desio između).
    //
    // Ako je breaker aktivan za ovaj epic, preskačemo proveru setup-a.
    if (this.circuitBreaker && this.circuitBreaker.isCircuitBroken(config.epic)) {
      // Visible now (it used to be log.debug, which is suppressed at the default
      // info level) + surfaced on the engine log. Throttled to once / 30s per epic.
      const lastSkip = this.lastSpreadSkipLogged.get(config.epic) || 0;
      if (Date.now() - lastSkip > 30_000) {
        this.lastSpreadSkipLogged.set(config.epic, Date.now());
        this.strapi.log.info(
          `[AutoTrader] 🔒 SpreadBreaker ACTIVE for ${config.epic}, skipping checkSetup`
        );
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'circuit_breaker',
          status: 'skipped_spread',
          pair: config.pair,
          timeframe: config.timeframe,
          message: `🔒 Skipped ${config.pair}: spread circuit breaker active (abnormal spread)`,
          timestamp: Date.now(),
        });
      }
      return;
    }
    // ================================================
    // KRAJ SPREAD CIRCUIT BREAKER
    // ================================================

    // ================================================
    // HARD LIMIT (RANO): Ako već postoji otvorena pozicija na ovom paru,
    // preskačemo ZONE i LLM analizu u potpunosti — ne trošimo API pozive.
    // Ovo je preseljeno RANO (pre fetch-ova sveća/zona) da bi se zaista
    // "preskočila analiza" kada je pozicija otvorena, i prikazuje log
    // na frontendu "Open position detected - skipping analyze".
    // ================================================
    try {
      const openPositions = await this.getOpenPositionsCached(config.userId, config.environment);

      if (openPositions.length > 0) {
        // Poredimo po EPIC-u (Capital-ov interni kod) jer je to jedinstven
        // i isti je u config.epic i position.epic.
        // getOpenPositions vraća:
        //   - epic: Capital instrument epic (npr. "XAUUSD", "EURUSD", "GOLD")
        //   - pair: market.instrumentName (npr. "Gold Spot", "EUR/USD")
        //   - positionId: dealId (NIJE epic — koristimo tek kao fallback)
        const epicLower = config.epic?.toLowerCase();
        const pairNormalized = config.pair?.toLowerCase().replace('/', '');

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
              const cfgEpicNorm = normalizeEpic(config.epic || '');
              if (cfgEpicNorm === posEpic) return true;
              if (cfgEpicNorm.includes(posEpic) || posEpic.includes(cfgEpicNorm)) return true;
            }

            // 2. Match normalized pair name (bez "/") — npr. "xauusd" === "xauusd"
            if (pairNormalized && posPairNormalized.includes(pairNormalized)) return true;

            // 3. Fallback: match original posPair (Capital name) i dealId
            if (pairNormalized && (posPair.includes(pairNormalized) || posPairNormalized.includes(pairNormalized))) return true;
            if (epicLower && (posDealId.includes(epicLower) || epicLower.includes(posDealId))) return true;

            return false;
          }
        );

        if (positionOnThisPair) {
          // ⚡ Log samo jednom u 60 sekundi dok je pozicija otvorena
          const positionLogKey = `open_pos:${config.userId}:${config.pair}`;
          const lastPosLog = this.lastBrokenLogged.get(positionLogKey) || 0;
          if (Date.now() - lastPosLog > 60 * 1000) {
            this.lastBrokenLogged.set(positionLogKey, Date.now());
            this.emitSocketEvent('price-engine:log', {
              userId: config.userId,
              phase: 'phase3',
              status: 'skipped_position_open',
              pair: config.pair,
              timeframe: config.timeframe,
              message: `[Auto] ⏸️ ${config.pair}: Open position detected - skipping analyze`,
              timestamp: Date.now(),
            });
          }
          return; // Preskačemo analizu zona i LLM
        }
      }
    } catch (err: any) {
      // FAIL-CLOSED: if the open-position state cannot be resolved we do NOT know
      // whether a position is already live on this pair. Continuing here could send a
      // second order on the same instrument — the one thing this guard exists to prevent
      // — so the tick is skipped instead. The next tick retries the lookup (~5s cache).
      this.strapi.log.warn(
        `[AutoTrader] ⛔ Could not read open positions for ${config.pair} (${err.message}) — ` +
        `skipping analysis this tick rather than risking a duplicate entry.`
      );
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase3',
        status: 'skipped_position_unknown',
        pair: config.pair,
        timeframe: config.timeframe,
        message:
          `[Auto] ⛔ ${config.pair}: could not verify open positions — ` +
          `skipping this tick (no duplicate-entry risk taken).`,
        timestamp: Date.now(),
      });
      return;
    }
    // ============================================
    // KRAJ HARD LIMIT (RANO)
    // ============================================

    // Dohvati sveće i izračunaj zone (jedan API poziv umesto dva)
    const { getMarketContext } = await import('../api/agent/services/market-data.js');

    // Odredi viši timeframe za multi-timeframe trend analizu (isto kao PriceEngine)
    const higherTimeframeMap: Record<string, '15m' | '1H' | '4H' | '1D' | null> = {
      '5m': '15m',
      '15m': '1H',
      '1H': '4H',
      '4H': '1D',
      '1D': null,
    };
    const higherTf = higherTimeframeMap[config.timeframe] || undefined;

    // ⚡ Keširan MarketContext — izbegava Capital.com API rate limit (429)
    // Sveće se formiraju na 5-15 minuta, dovoljno je da ih osvežimo na 30s.
    // NAPOMENA: style je deo ključa — promena trading style-a menja
    // `getStyleCandleCount` (prozor sveća za S/D zone), pa keš sa starim stilom
    // NE sme da se iskoristi posle save-a nove strategije. Bez ovoga bi do 30s
    // mogao da se koristi kontekst/zone građene po STAROM stilu.
    // `environment` je takođe deo ključa: demo i real imaju odvojene cene/sveće, pa
    // keš ne sme da pomeša kontekst između naloga posle prebacivanja demo↔real.
    const marketCtxKey = `${config.userId}:${config.environment}:${config.pair}:${config.timeframe}:${config.style || ''}`;
    const cachedCtx = this.marketContextCache.get(marketCtxKey);
    let marketCtx: MarketContext | null = null;

    if (cachedCtx && Date.now() - cachedCtx.timestamp < this.MARKET_CTX_CACHE_TTL_MS) {
      marketCtx = cachedCtx.marketCtx;
    } else {
      marketCtx = await getMarketContext(
        this.strapi,
        config.userId,
        config.pair,
        config.timeframe as any,
        config.environment,
        higherTf,
        this.getStyleCandleCount(config.style) // ograniči zone na stil-okvir
      ).catch(() => null);

      if (marketCtx) {
        this.marketContextCache.set(marketCtxKey, { marketCtx, timestamp: Date.now() });
      }
    }

    if (!marketCtx?.candles?.length) {
      state.lastZoneCount = 0;
      state.lastInZone = false;
      return;
    }
    const lastCandle = marketCtx.candles[marketCtx.candles.length - 1];
    const currentPrice = lastCandle.close;
    state.lastCandle = lastCandle;

    // Izračunaj zone iz već dohvaćenog market context-a
    const zones = this.calculateZonesFromContext(config, marketCtx, currentPrice);
    state.lastZoneCount = zones?.length || 0;

    // ⚡ Ažuriraj keš zona za intra-candle touch detection
    const key = `${config.userId}:${config.strategyId}`;
    this.cachedZones.set(key, zones?.map(z => ({
      min: z.min,
      max: z.max,
      direction: z.direction,
    })) || []);

    // Očisti retest tracker — ukloni zone koje više ne postoje (da ne gomilamo)
    const activeZoneKeys = new Set(
      (zones || []).map(z => `${config.pair}:${z.min.toFixed(5)}-${z.max.toFixed(5)}:${z.direction}`)
    );
    for (const trackerKey of state.zoneRetestTracker.keys()) {
      if (!activeZoneKeys.has(trackerKey)) {
        state.zoneRetestTracker.delete(trackerKey);
      }
    }

    if (!zones || zones.length === 0) {
      state.lastInZone = false;
      return;
    }

    // Proveri da li je cena u nekoj zoni
    const matchedZone = zones.find(z => currentPrice >= z.min && currentPrice <= z.max);
    state.lastInZone = !!matchedZone;
    if (!matchedZone) {
      // ⚡ FIX (Bug #1): cena nije ni u jednoj zoni — resetuj "currentlyInZone"
      // za postojeće zone da bi sledeći ulazak u zonu ispravno brojao kao
      // novi retest (a ne kao trajni boravak koji se ne resetuje).
      for (const retest of state.zoneRetestTracker.values()) {
        retest.currentlyInZone = false;
      }
      return;
    }

    // Emituj engine log: cena u zoni (Phase 1)
    this.emitSocketEvent('price-engine:log', {
      userId: config.userId,
      phase: 'phase1',
      status: 'price_in_zone',
      pair: config.pair,
      timeframe: config.timeframe,
      price: currentPrice,
      zoneMin: matchedZone.min,
      zoneMax: matchedZone.max,
      message: `[Auto] ${config.pair}: Price ${currentPrice.toFixed(5)} in zone ${matchedZone.min.toFixed(5)}-${matchedZone.max.toFixed(5)} (${matchedZone.direction})`,
      timestamp: Date.now(),
    });

    // ============================================
    // CANDLE KEY — definišemo rano jer ga koriste retest tracking i candle check
    // ============================================
    const currentCandleKey = `${lastCandle.open}-${lastCandle.timestamp}`;

    // ============================================
    // ZONE RETEST TRACKING — preskoči ako je zona već 2+ puta retestirana
    // ============================================
    // Pamtimo koliko puta je cena ušla u svaku zonu. Ako je već 2 puta
    // retestirana, zona slabi i ignorišemo je (verovatno će probiti).
    const zoneKey = `${config.pair}:${matchedZone.min.toFixed(5)}-${matchedZone.max.toFixed(5)}:${matchedZone.direction}`;
    const retestInfo = state.zoneRetestTracker.get(zoneKey) || { retestCount: 0, lastRetestAt: 0, lastRetestCandle: null, currentlyInZone: false };

    // ⚡ FIX (Bug #1): Ranije se retest brojao na SVAKI 2-sekundni poll dok
    // je cena u zoni, pa je zona posle ~4s bila trajno "retestirana 2x" i
    // zauvek preskakana (nikad se nije resetovala). To je ubijalo skoro sve
    // trejdove pre Faze 3/4.
    //
    // Ispravna logika prema nameri: retest se broji SAMO kada cena zaista
    // UĐE u zonu (prelaz iz "van zone" u "u zoni" za taj zonu), i najviše
    // JEDNOM po zatvorenoj sveći. Kada cena izađe iz zone, omogućavamo
    // sledeći retest; kada se sveća promeni, resetujemo brojač tako da se
    // stari "2 retesta" ne prenose kao doživotna zabrana.

    // Novi candle — resetuj brojač (retest na novoj sveći je legitiman signal,
    // ne doživotna zabrana).
    if (retestInfo.lastRetestCandle !== null && retestInfo.lastRetestCandle !== currentCandleKey) {
      retestInfo.retestCount = 0;
      retestInfo.currentlyInZone = false;
    }

    // Broji retest samo na prelazu "van zone" → "u zoni" (i maks jednom/candle).
    const isFreshTouch = !retestInfo.currentlyInZone && retestInfo.lastRetestCandle !== currentCandleKey;
    if (isFreshTouch) {
      retestInfo.retestCount++;
      retestInfo.lastRetestAt = Date.now();
      retestInfo.lastRetestCandle = currentCandleKey;
      retestInfo.currentlyInZone = true;
    }

    state.zoneRetestTracker.set(zoneKey, retestInfo);

    this.strapi.log.debug(
      `[AutoTrader] 📊 Zone touch #${retestInfo.retestCount} for ${config.pair}: ` +
      `${matchedZone.min.toFixed(5)}-${matchedZone.max.toFixed(5)} (${matchedZone.direction}, ${matchedZone.strength})${isFreshTouch ? ' [fresh touch]' : ' [still in zone]'}`
    );

    if (retestInfo.retestCount >= 2) {
      // ⚡ Throttle: emituj retest log max jednom u 5 minuta
      const retestLogKey = `retested_zone:${key}`;
      const lastRetestLog = this.lastBrokenLogged.get(retestLogKey) || 0;
      if (Date.now() - lastRetestLog > 300000) {
        this.lastBrokenLogged.set(retestLogKey, Date.now());
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase3',
          status: 'skipped_retested_zone',
          pair: config.pair,
          timeframe: config.timeframe,
          zoneMin: matchedZone.min,
          zoneMax: matchedZone.max,
          retestCount: retestInfo.retestCount,
          message: `[Auto] ⏭️ ${config.pair}: Zone ${matchedZone.min.toFixed(5)}-${matchedZone.max.toFixed(5)} already retested ${retestInfo.retestCount}x - skipping`,
          timestamp: Date.now(),
        });
      }
      state.lastAnalyzedCandleKey = currentCandleKey; // označi kao analiziran da ne bi ponovo pokušavao
      return;
    }
    // ============================================
    // KRAJ ZONE RETEST TRACKING
    // ============================================

    // ============================================
    // CANDLE CHANGE CHECK — ne pozivaj LLM ako se sveća nije promenila
    // ============================================
    // OVA PROVERA MORA DA BUDE PRE HARD LIMIT-a (provere open positions)
    // jer je jeftinija (ne zahteva API poziv ka Capital.com) i brža.
    // ⚡ Koristimo samo open + timestamp za candle key.
    // Close se menja dok se sveća formira (na svaki tick), što bi izazvalo
    // lažne detekcije "nove sveće" i duple LLM pozive.
    if (state.lastAnalyzedCandleKey === currentCandleKey) {
      // ⚡ Throttle: emituj "same candle" log max jednom u 60 sekundi
      const skipLogKey = `skip_candle:${key}`;
      const lastSkipLog = this.lastBrokenLogged.get(skipLogKey) || 0;
      if (Date.now() - lastSkipLog > 30000) {
        this.lastBrokenLogged.set(skipLogKey, Date.now());
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase3',
          status: 'skipped_same_candle',
          pair: config.pair,
          timeframe: config.timeframe,
          message: `[Auto] ⏭️ ${config.pair}: Same candle as last analysis - skipping LLM`,
          timestamp: Date.now(),
        });
      }
      return;
    }
    // ============================================
    // KRAJ CANDLE CHANGE CHECK
    // ============================================
    // (Napomena: otvorene pozicije se proveravaju RANO, na početku checkSetup-a,
    // pre fetch-ova sveća/zona — vidi "HARD LIMIT (RANO)" blok iznad.)

    // ============================================
    // NODE FUNNEL (Opcija B) — node prvo obrađuje hard filtere i bira smer.
    // LLM se poziva SAMO u sivoj zoni (filter, nikada donosilac odluke).
    // ============================================
    const nodeEntryPrice = (matchedZone.min + matchedZone.max) / 2;
    const nodeAtr = marketCtx?.candles?.length > 1
      ? calculateATRFromCandles(marketCtx.candles, 14)
      : nodeEntryPrice * 0.001;

    // Pending checklist stavke prisiljavaju gray zone da ih LLM proveri —
    // node ih ne ume deterministički oproveriti (semantičke su).
    const pendingChecklist = await this.getPendingChecklistCount(config);

    // Previous closed candle (for the confirmation-candle gate). Nalazimo sveću
    // POZICIJSKI (vidi `findPreviousCandle`) — ranija provera po ceni je mogla da
    // vrati ISTU sveću kao `lastCandle`, pa gate nikad ne bi prošao.
    const ctxCandles = marketCtx?.candles || [];
    const prevCandle = findPreviousCandle(ctxCandles, lastCandle);

    // Korisnikov prag pouzdanosti — node ga koristi da ACCEPT ne tvrdi "čist
    // slučaj" za setup koji gate odbija. Čita se PRE funnel-a (a koristi se i
    // kasnije u confidence gate-u, pa se ne čita dvaput).
    const minConfidence = await resolveUserMinConfidence(this.strapi, config.userId);

    const nodeFunnel = nodeDecisionFunnel({
      direction: matchedZone.direction as 'BUY' | 'SELL',
      entryPrice: nodeEntryPrice,
      atr: nodeAtr,
      // Jačina zone iz ŠIRINE u ×ATR — isti algoritam kao PriceEngine
      // (`assessZoneStrength`) da bi oba engine-a ocenila isti setup identično.
      // AutoTrader zone nose 'moderate'/'weak' (nikad 'strong'), pa je ovde ranije
      // maksimalna node confidence bila 67 i korisnikov prag od 80 nedostižan.
      zoneStrength: assessZoneStrengthFromWidth(
        Math.abs(matchedZone.max - matchedZone.min),
        nodeAtr
      ),
      primaryTrend: marketCtx?.trend,
      higherTrend: marketCtx?.higherTimeframeTrend?.trend,
      targetRR: config.riskRewardRatio || 2.0,
      lastCandle,
      tradingStyle: config.style,
      marketCtx: marketCtx || undefined,
      pendingChecklistCount: pendingChecklist,
      // Per-strategy trade-quality gates (opt-in)
      enforceTargetRR: config.enforceTargetRR === true,
      trendMode: config.trendMode,
      trendFollowingOnly: config.trendFollowingOnly === true,
      requireConfirmationCandle: config.requireConfirmationCandle === true,
      avoidRangingMarket: config.avoidRangingMarket === true,
      minConfidence,
      prevCandle,
      // Scalping filteri: stop bar min×spread, trošak (spread/R) ispod maxCostR.
      spread: Number.isFinite(Number(liveSpread)) && Number(liveSpread) > 0 ? Number(liveSpread) : undefined,
    });

    this.strapi.log.info(
      `[AutoTrader] 🧭 Node funnel for ${config.pair} ${matchedZone.direction}: ` +
      `classification=${nodeFunnel.classification}${pendingChecklist > 0 ? ` | pendingChecklist=${pendingChecklist}` : ''} | ${nodeFunnel.reason}`
    );

    // Emituj node decision događaj frontendu — trejder vidi kako node klasifikuje setup
    // (reject / gray_zone / accept) pre nego što se bilo šta dalje desi.
    this.emitSocketEvent('price-engine:log', {
      userId: config.userId,
      phase: 'phase3',
      status:
        nodeFunnel.classification === 'reject' ? 'node_rejected' :
        nodeFunnel.classification === 'accept' ? 'node_accepted' : 'node_gray_zone',
      // Dijagnostika: mašinski čitljiva kategorija (dnevni rezime u UI)
      rejectCategory: nodeFunnel.rejectCategory,
      rejectSource: nodeFunnel.classification === 'reject' ? 'node' : null,
      // Dijagnostika: smer zone, stil i izvor zone — da se u logu vidi
      // OD KOJE zone i KOG smera dolazi odbijanje (npr. "SELL supply_demand vs bullish").
      direction: matchedZone.direction,
      style: config.style,
      zoneSource: (matchedZone as any).source,
      pair: config.pair,
      timeframe: config.timeframe,
      message: `[Auto] Node ${nodeFunnel.classification === 'reject' ? 'rejected' : nodeFunnel.classification === 'accept' ? 'accepted' : 'gray zone'} \
${config.pair} ${matchedZone.direction}: ${nodeFunnel.reason}`,
      timestamp: Date.now(),
    });

    // --- Node HARD REJECT (bez LLM-a) ---
    if (nodeFunnel.classification === 'reject') {
      state.lastAnalyzedCandleKey = currentCandleKey;
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase3',
        status: 'llm_rejected',
        rejectStage: 'node_setup_invalid',
        rejectCategory: nodeFunnel.rejectCategory,
        rejectSource: 'node',
        direction: matchedZone.direction,
        style: config.style,
        zoneSource: (matchedZone as any).source,
        pair: config.pair,
        timeframe: config.timeframe,
        message: `[Auto] Node rejected ${config.pair} ${matchedZone.direction}: ${nodeFunnel.reason}`,
        timestamp: Date.now(),
      });
      this.emitSocketEvent('price-engine:ai-reasoning', {
        userId: config.userId,
        phase: 'phase3',
        type: 'llm_rejected',
        pair: config.pair,
        timeframe: config.timeframe,
        strategyName: config.strategyName,
        direction: matchedZone.direction,
        confidence: 0,
        reasoning: `[Node decision] ${nodeFunnel.reason}`,
        rejectCategory: nodeFunnel.rejectCategory,
        rejectSource: 'node',
        timestamp: Date.now(),
      });
      return;
    }

    // --- Node je doneo odluku, bez LLM-a — smer bira node, sve cene node ---
    // Kada je classification 'accept', node prihvata setup odmah, bez LLM poziva.
    // Kada je 'gray_zone', LLM se poziva kao filter (a node će posle ponovo proveriti).
    let llmResult: { setupValid: boolean; direction: string | null; confidence: number; reasoning: string };
    let llmCalled = false;

    if (nodeFunnel.classification === 'accept') {
      // Node čist slučaj — preskačemo LLM i odmah idemo na izvršenje.
      llmResult = {
        setupValid: true,
        direction: matchedZone.direction,
        confidence: nodeFunnel.confidence,
        reasoning: `[Node accept — no LLM] ${nodeFunnel.reason}`,
      };
      this.strapi.log.info(
        `[AutoTrader] ✅ Node ACCEPTED ${config.pair} ${matchedZone.direction} without LLM ` +
        `(RR 1:${nodeFunnel.actualRR.toFixed(2)}, confidence ${nodeFunnel.confidence}%)`
      );
    } else {
      // Gray zone — emituj LLM calling događaj i pozovi LLM kao filter.
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase3',
        status: 'llm_calling',
        pair: config.pair,
        timeframe: config.timeframe,
        message: `[Auto] Asking AI to confirm ${matchedZone.direction} setup for ${config.pair} (gray zone)...`,
        timestamp: Date.now(),
      });

      // Sveže dohvati sveće za LLM kontekst
      state.lastLLMCheck = Date.now();

      llmResult = await this.callLLMForConfirmation(config, lastCandle, zones, marketCtx, state);
      llmCalled = true;

      // NEMA node re-check-a posle LLM-a (uklonjen namerno).
      //
      // Node funnel se izvršava JEDNOM, PRE LLM-a, i tada su provereni SVI hard filteri
      // (SL cap, RR, trend, confirmation candle, ranging). Posle LLM-a se ulazi ne
      // menjaju (LLM se poziva unutar istog candle-a), pa je deterministički re-check
      // davao isti rezultat — samo je pravio zabunu i ``node_override_reject`` šum.
      // SL/TP i sizing se ionako ponovo izračunavaju u executeTrade(), a pre ordera i
      // dalje stoje dnevni limit, otvorena pozicija, spread breaker, market hours i balans.

      // Sve što je node odlučio (smer, cene) NIKAD ne dolazi od LLM-a:
      // smer uvek preuzimamo od matchedZone (LLM ga ne bira), a SL/TP node
      // ponovo izračunava u executeTrade.
      if (llmResult.setupValid) {
        llmResult.direction = matchedZone.direction;
      }
    }

    // Upamti koji candle smo analizirali (i za rejected i za confirmed)
    state.lastAnalyzedCandleKey = currentCandleKey;
    if (!llmResult.setupValid) {
      // Emituj engine log: LLM rejected (samo kada je LLM zaista pozvan)
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase3',
        status: 'llm_rejected',
        // Dijagnostika: KOJI je stage odbio (vidi `AutoRejectStage`). Bez ovoga
        // "odbijeno" u UI-ju ne razlikuje LLM od confidence gate-a, loss-memory,
        // korisničkog pravila, SL cap-a ili daily limita.
        rejectStage: llmCalled ? 'llm_setup_invalid' : 'node_setup_invalid',
        rejectSource: 'llm',
        rejectCategory: 'llm_rejected',
        pair: config.pair,
        timeframe: config.timeframe,
        message: `[Auto] AI rejected ${config.pair}: ${llmResult.reasoning}${llmCalled ? '' : ' (node)'}`,
        timestamp: Date.now(),
      });

      // Emituj AI reasoning event za frontend
      this.emitSocketEvent('price-engine:ai-reasoning', {
        userId: config.userId,
        phase: 'phase3',
        type: 'llm_rejected',
        pair: config.pair,
        timeframe: config.timeframe,
        strategyName: config.strategyName,
        direction: llmResult.direction,
        confidence: llmResult.confidence,
        reasoning: llmResult.reasoning,
        // Dijagnostika: LLM je bio poslednji filter (kategorija 'llm')
        rejectSource: 'llm',
        rejectCategory: 'llm_rejected',
        timestamp: Date.now(),
      });
      return;
    }

    // ================================================
    // CONFIDENCE GATE — nijedan trejd ispod korisnikovog praga
    // ================================================
    // Do sada `confidence` NIJE nigde blokirao ulaz: `setupValid` je bio jedini
    // uslov, pa je LLM mogao reći "valid" sa confidence 12 i trejd je išao na
    // broker. Prag je per-user (`ai_trader_min_confidence`, default 75) i čita se
    // LIVE — vrednost u `config`-u bi bila zastarela posle promene u podešavanjima.
    //
    // Primenjuje se na OBA puta: LLM approve i node-accept bez LLM-a. Node-accept
    // koji ne dosegne prag se PRESKAČE (ne degradira u LLM poziv): node je već
    // izmerio pouzdanost, a ponovni LLM poziv bi samo trošio tokene na setup koji
    // je deterministički ocenjen kao nedovoljan.
    // Prag je već pročitan IZNAD (pre node funnel-a) da bi ACCEPT mogao da ga
    // poštuje — ne čitamo ga ponovo.
    const confidenceVerdict = evaluateConfidence({
      confidence: llmResult.confidence,
      minConfidence,
      source: llmCalled ? 'llm' : 'node',
    });
    if (!confidenceVerdict.pass) {
      this.strapi.log.info(
        `[AutoTrader] 🔒 Confidence gate SKIP ${config.pair} ${matchedZone.direction}: ` +
        `${confidenceVerdict.reason}`
      );
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase3',
        status: 'confidence_below_min',
        rejectStage: 'confidence_below_min',
        rejectSource: 'confidence',
        rejectCategory: 'confidence_below_min',
        pair: config.pair,
        timeframe: config.timeframe,
        direction: matchedZone.direction,
        confidence: confidenceVerdict.confidence ?? undefined,
        minConfidence: confidenceVerdict.minConfidence,
        strategyName: config.strategyName,
        message:
          `[Auto] 🔒 Skipped ${config.pair}: ${confidenceVerdict.reason}`,
        timestamp: Date.now(),
      });
      this.emitSocketEvent('price-engine:ai-reasoning', {
        userId: config.userId,
        phase: 'phase3',
        type: 'llm_rejected',
        pair: config.pair,
        timeframe: config.timeframe,
        strategyName: config.strategyName,
        direction: matchedZone.direction,
        confidence: confidenceVerdict.confidence ?? undefined,
        reasoning: confidenceVerdict.reason,
        rejectSource: 'confidence',
        rejectCategory: 'confidence_below_min',
        timestamp: Date.now(),
      });
      return;
    }

    // Node je (i LLM u sivoj zoni) već prihvatio setup. Ako je visoko-imaktan
    // ekonomski događaj blizu ulaza, ne ulazimo u trejd.
    let newsBlocked = false;
    let newsReason = '';
    try {
      // News Guard — proveri high-impact news oko entry-a. Automatski preskače
      // kada korisnik nije uključio News Guard ili nema Finnhub ključ.
      const { getNewsGuardVerdict } = await import('./news-filter.js');
      const verdict = await getNewsGuardVerdict(this.strapi, config.userId, config.pair);
      if (verdict.hasHighImpact) {
        const events = verdict.blockingEvents.map((e: any) => `${e.country} ${e.event}`).join(', ');
        newsBlocked = true;
        newsReason = `High-impact news near entry: ${events}`;
        this.strapi.log.warn(`[AutoTrader] 🗞️ News Guard: ${newsReason}`);
      }
    } catch {
      // news-filter nije dostupan — nastavi bez news-guard-a (soft-degrade).
    }

    // News Guard — high-impact news near entry → do not enter.
    if (newsBlocked) {
      this.strapi.log.warn(`[AutoTrader] 🗞️ News Guard block ${config.pair}: ${newsReason}`);
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase3',
        status: 'news_blocked',
        rejectStage: 'news_guard',
        rejectSource: 'news',
        rejectCategory: 'news_guard',
        pair: config.pair,
        timeframe: config.timeframe,
        message: `[Auto] 🗞️ Blocked: ${newsReason}`,
        timestamp: Date.now(),
      });
      state.lastAnalyzedCandleKey = currentCandleKey;
      return;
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
    let liveSigRef: any = null;
    try {
      const { checkLostTradeMemory } = await import('./learning-engine.js');
      const { buildSetupSignature, signatureKey } = await import('./setup-signature.js');

      // Build a live entry signature from the already-fetched market context.
      const liveCtx = marketCtx?.candles || [];
      const liveSig = buildSetupSignature(liveCtx, {
        strategy: config.strategyName,
        pair: config.pair,
        timeframe: config.timeframe,
        direction: (matchedZone.direction as 'BUY' | 'SELL') || 'BUY',
        entry: 0,
        stopLoss: 0,
        fallbackRR: 0,
      });
      // Reused by the user-rules check below.
      liveSigRef = liveSig;

      const lost = await checkLostTradeMemory(this.strapi, config.userId, liveSig);

      if (lost.matched && lost.exact) {
        // Identical setup already lost before → skip this entry.
        lostBlocked = true;
        const reason = `Trade rejected: an identical setup was lost before — avoiding a repeat loss.`;
        this.strapi.log.warn(`[AutoTrader] 🛑 ${config.pair}: ${reason} (matched "${lost.title}")`);
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase3',
          status: 'loss_history_blocked',
          rejectStage: 'lost_setup_memory',
          rejectSource: 'learning',
          rejectCategory: 'lost_setup_memory',
          pair: config.pair,
          timeframe: config.timeframe,
          message: `[Auto] 🛑 ${reason}`,
          signatureKey: signatureKey(liveSig),
          timestamp: Date.now(),
        });
        // AI REASONING polje mora prikazati ODBIJANJE, a ne "approved" — jer je
        // Node tiho odbio trejd zbog istorije gubitka.
        this.emitSocketEvent('price-engine:ai-reasoning', {
          userId: config.userId,
          phase: 'phase3',
          type: 'llm_rejected',
          pair: config.pair,
          timeframe: config.timeframe,
          strategyName: config.strategyName,
          direction: matchedZone.direction,
          confidence: 0,
          reasoning: reason,
          timestamp: Date.now(),
        });
      } else if (lost.matched) {
        // Similar (not identical) past loss → keep the trade but size conservatively.
        const original = llmResult.confidence || 0;
        llmResult.confidence = Math.max(0, original - 10);
        this.strapi.log.warn(
          `[AutoTrader] ⚠️ Similar to a past loss "${lost.title}": confidence ${original}% -> ${llmResult.confidence}%. Not blocking — sizing conservatively.`
        );
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase3',
          status: 'loss_history_similar',
          pair: config.pair,
          timeframe: config.timeframe,
          message: `[Auto] ⚠️ Similar to a past losing setup — confidence reduced. Not blocking.`,
          timestamp: Date.now(),
        });
      }

      if (lostBlocked) {
        state.lastAnalyzedCandleKey = currentCandleKey;
        return;
      }
    } catch (sigErr: any) {
      // Loss-history check must never break normal operation — soft-degrade.
      this.strapi.log.warn(`[AutoTrader] ⚠️ Loss-history check skipped: ${sigErr.message}`);
    }

    // ============================================
    // USER TRADE RULES — authoritative, user-authored
    // --------------------------------------------
    // The user's own rules (Discipline page) outrank the AI-derived loss memory.
    // A 'block' rule stops the entry outright; a 'warning' just annotates it.
    // Runs AFTER the loss gate so a user rule is what the user sees as the reason.
    // ============================================
    try {
      const { checkTradeRules, recordRuleTrigger } = await import('./rules-engine.js');

      const ruleHit = await checkTradeRules(this.strapi, config.userId, {
        pair: config.pair,
        direction: (matchedZone.direction as 'BUY' | 'SELL') || 'BUY',
        strategy: config.strategyName,
        signature: liveSigRef,
      });

      if (ruleHit.matched) {
        if (ruleHit.severity === 'block') {
          const reason = `Trade blocked by your rule: ${ruleHit.reason}.`;
          this.strapi.log.warn(
            `[AutoTrader] 🚫 ${config.pair}: ${reason} (rule "${ruleHit.title}")`
          );
          this.emitSocketEvent('price-engine:log', {
            userId: config.userId,
            phase: 'phase3',
            status: 'user_rule_blocked',
            rejectStage: 'user_rule',
            rejectSource: 'user_rule',
            rejectCategory: 'user_rule',
            pair: config.pair,
            timeframe: config.timeframe,
            message: `[Auto] 🚫 ${reason}`,
            ruleTitle: ruleHit.title,
            timestamp: Date.now(),
          });
          // The AI reasoning panel must show the REJECTION, not "approved".
          this.emitSocketEvent('price-engine:ai-reasoning', {
            userId: config.userId,
            phase: 'phase3',
            type: 'llm_rejected',
            pair: config.pair,
            timeframe: config.timeframe,
            strategyName: config.strategyName,
            direction: matchedZone.direction,
            confidence: 0,
            reasoning: reason,
            timestamp: Date.now(),
          });
          if (ruleHit.ruleId !== undefined) recordRuleTrigger(this.strapi, ruleHit.ruleId);
          state.lastAnalyzedCandleKey = currentCandleKey;
          return;
        }

        // Warning rule: keep the trade, annotate it.
        this.strapi.log.info(
          `[AutoTrader] ⚠️ Rule warning for ${config.pair}: ${ruleHit.reason} (rule "${ruleHit.title}")`
        );
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase3',
          status: 'user_rule_warning',
          pair: config.pair,
          timeframe: config.timeframe,
          message: `[Auto] ⚠️ Your rule applies: ${ruleHit.reason}. Proceeding.`,
          ruleTitle: ruleHit.title,
          timestamp: Date.now(),
        });
        if (ruleHit.ruleId !== undefined) recordRuleTrigger(this.strapi, ruleHit.ruleId);
      }
    } catch (ruleErr: any) {
      // Rules must never break trading — soft-degrade.
      this.strapi.log.warn(`[AutoTrader] ⚠️ Trade-rules check skipped: ${ruleErr.message}`);
    }

    // Emituj engine log: LLM confirmed (ili Node accepted bez LLM-a) — TEK SADA,
    // NAKON što su prošli svi tihi odbijački filteri (news guard + loss-history),
    // da front-end nikad ne prikaže "approved" za trejd koji je zapravo odbijen.
    this.emitSocketEvent('price-engine:log', {
      userId: config.userId,
      phase: 'phase3',
      status: 'llm_confirmed',
      pair: config.pair,
      timeframe: config.timeframe,
      message: `[Auto] ${llmCalled ? 'AI confirmed' : 'Node accepted'} ${llmResult.direction} ${config.pair} (${llmResult.confidence}% confidence)`,
      timestamp: Date.now(),
    });

    // Emituj AI reasoning event za frontend
    this.emitSocketEvent('price-engine:ai-reasoning', {
      userId: config.userId,
      phase: 'phase3',
      type: 'llm_confirmed',
      pair: config.pair,
      timeframe: config.timeframe,
      strategyName: config.strategyName,
      direction: llmResult.direction,
      confidence: llmResult.confidence,
      reasoning: llmResult.reasoning,
      entryZoneMin: matchedZone.min,
      entryZoneMax: matchedZone.max,
      timestamp: Date.now(),
    });

    // Proveri daily limit PRE izvršenja trejda (dodatna sigurnosna provera).
    // Po korisniku (svi parovi), identično price-engine-u.
    if (Number.isFinite(config.maxDailyTrades)) {
      const todayTradesUser = await this.getUserTodayTradeCount(config.userId);
      if (todayTradesUser >= (config.maxDailyTrades as number)) {
        this.strapi.log.warn(
          `[AutoTrader] ⏭️ SKIPPING trade execution for ${config.pair}: ` +
          `daily limit reached (${todayTradesUser}/${config.maxDailyTrades}) across all pairs`
        );
        // VIDLJIVO odbijanje: ranije je ovo bio tihi `return`, pa je UI izgledao
        // kao da engine ne radi ništa iako je setup prošao sve filtere.
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase4',
          status: 'daily_limit_reached',
          rejectStage: 'daily_limit',
          rejectSource: 'limit',
          rejectCategory: 'daily_limit',
          pair: config.pair,
          timeframe: config.timeframe,
          direction: llmResult.direction,
          confidence: llmResult.confidence,
          tradesToday: todayTradesUser,
          maxDailyTrades: config.maxDailyTrades,
          message:
            `[Auto] ⏭️ ${config.pair}: daily trade limit reached ` +
            `(${todayTradesUser}/${config.maxDailyTrades}) — no entry today.`,
          timestamp: Date.now(),
        });
        return;
      }
    }

    // Izvrši trade
    await this.executeTrade(config, llmResult, matchedZone, marketCtx, liveSpread);
    state.lastTradeAt = Date.now();
    state.todayTradeCount++;
    // Invalidiramo dnevni brojač keša odmah da sledeći tick (bilo koji par)
    // vidi svež broj i ne prekorači limit zbog race condition-a.
    this.dailyTradeCountCache.delete(`${config.userId}`);
  }

  // ================================================
  // ZONE CALCULATION (koristi trading style za broj sveća)
  // ================================================

  /**
   * Izračunaj zone iz već dohvaćenog market context-a.
   * NE dohvata ponovo podatke — prima getMarketContext() rezultat.
   *
   * Broj sveća (kontekst) zavisi od trading style-a strategije — definisan je
   * CENTRALNO u STYLE_CANDLE_COUNT (sl-tp-calculator.ts), koji koriste I node
   * zone I LLM, pa su konzistentni:
   *   scalping → 20 sveća
   *   day_trading → 50 sveća
   *   swing → 100 sveća
   *   position → 150 sveća
   *   long_term → 200 sveća
   *
   * (Nekada je ovde stajalo 96/168 — mešao se broj dohvaćenih sveća sa brojem
   * sveća za LLM/zone. Sada je to ujednačeno na stil-okvir iz tabele iznad.)
   */
  private calculateZonesFromContext(
    config: AutoTradeConfig,
    marketCtx: MarketContext,
    currentPrice: number
  ): ExtendedZone[] {
    const zones: ExtendedZone[] = [];
    const candles = marketCtx.candles;

    if (!candles || candles.length < 2) return zones;

    // Style iz strategije koju je korisnik selektovao (ne hardkodovano)
    // Određuje koliko sveća se koristi za fallback zone kalkulaciju
    const userStyle = (config.style || 'day_trading').toLowerCase();
    const candleCount = STYLE_ZONE_LOOKBACK[userStyle] || DEFAULT_ZONE_LOOKBACK;
    const relevantCandles = candles.slice(-Math.min(candleCount, candles.length));

    // ================================================
    // TREND-AWARE SMER ZONE
    // ================================================
    // Strukturne zone imaju PRIRODAN smer nezavisan od trenda (supply/resistance
    // → SELL, demand/support → BUY). U trend-following režimu (`trendMode` !== 'off')
    // takva counter-trend zona nikada ne može da prođe node funnel — `primary_trend_against`
    // odbija je na SVAKOM tick-u, dok bot istovremeno nema nijednu zonu u smeru trenda
    // (jer se zaustavio na supply/resistance grani). Rezultat: „bot čeka SELL u uptrendu“.
    //
    // Zato counter-trend zone PRESKAČEMO pre nego što uopšte uđu u funnel. Time se
    // oslobađa fallback lanac (EMA20 → high/low) koji gradi zonu U SMERU trenda.
    // `trendMode: 'off'` (ili legacy `trendFollowingOnly: false`) zadržava staro
    // ponašanje — counter-trend zone se dozvoljavaju (break & retest / mean-reversion).
    const trendMode: TrendMode =
      config.trendMode === 'strict' || config.trendMode === 'soft' || config.trendMode === 'off'
        ? config.trendMode
        : config.trendFollowingOnly === false
          ? 'off'
          : 'soft';
    const trendFollowOnly = trendMode !== 'off';
    const primaryTrend = marketCtx.trend;
    // Da li je zona counter-trend obzirom na primarni trend?
    // 'neutral'/'unknown' NISU protiv (isto kao node-decision.isTrendAgainst) — prolaze.
    const isCounterTrend = (direction: 'BUY' | 'SELL'): boolean => {
      const t = (primaryTrend || '').toLowerCase();
      if (t === 'unknown' || t === 'neutral' || t === '') return false;
      if (direction === 'BUY') return t === 'bearish';
      return t === 'bullish';
    };
    const allowDirection = (direction: 'BUY' | 'SELL'): boolean =>
      !trendFollowOnly || !isCounterTrend(direction);

    const skippedCounterTrend: string[] = [];

    // 1. Supply/Demand zone iz market context-a
    if (marketCtx.supplyZones && marketCtx.supplyZones.length > 0) {
      for (const sz of marketCtx.supplyZones) {
        const zoneMin = Math.min(sz.min, sz.max);
        const zoneMax = Math.max(sz.min, sz.max);
        const priceRange = currentPrice * 0.01;
        if (Math.abs(currentPrice - zoneMin) < priceRange || Math.abs(currentPrice - zoneMax) < priceRange) {
          if (!allowDirection('SELL')) {
            skippedCounterTrend.push(`supply ${zoneMin.toFixed(4)}-${zoneMax.toFixed(4)} (SELL vs ${primaryTrend})`);
            continue;
          }
          zones.push({
            min: zoneMin,
            max: zoneMax,
            direction: 'SELL',
            strength: sz.strength || 'moderate',
            candleCount: 1,
            avgVolumeRatio: sz.strength === 'strong' ? 3.0 : 2.5,
            source: 'supply_demand',
          });
        }
      }
    }

    if (marketCtx.demandZones && marketCtx.demandZones.length > 0) {
      for (const dz of marketCtx.demandZones) {
        const zoneMin = Math.min(dz.min, dz.max);
        const zoneMax = Math.max(dz.min, dz.max);
        const priceRange = currentPrice * 0.01;
        if (Math.abs(currentPrice - zoneMin) < priceRange || Math.abs(currentPrice - zoneMax) < priceRange) {
          if (!allowDirection('BUY')) {
            skippedCounterTrend.push(`demand ${zoneMin.toFixed(4)}-${zoneMax.toFixed(4)} (BUY vs ${primaryTrend})`);
            continue;
          }
          zones.push({
            min: zoneMin,
            max: zoneMax,
            direction: 'BUY',
            strength: dz.strength || 'moderate',
            candleCount: 1,
            avgVolumeRatio: dz.strength === 'strong' ? 3.0 : 2.5,
            source: 'supply_demand',
          });
        }
      }
    }

    if (skippedCounterTrend.length > 0) {
      this.strapi.log.info(
        `[AutoTrader] 🧭 Skipped ${skippedCounterTrend.length} counter-trend zone(s) for ` +
        `${config.pair} (trendMode=${trendMode}): ${skippedCounterTrend.join('; ')}`
      );
    }

    // 2. Support/Resistance nivoi
    if (zones.length === 0) {
      if (marketCtx.supportLevels && marketCtx.supportLevels.length > 0) {
        const nearestSupport = marketCtx.supportLevels[marketCtx.supportLevels.length - 1];
        const priceRange = currentPrice * 0.005;
        if (Math.abs(currentPrice - nearestSupport) < priceRange && allowDirection('BUY')) {
          zones.push({
            min: nearestSupport,
            max: nearestSupport + priceRange,
            direction: 'BUY',
            strength: 'moderate',
            candleCount: 1,
            avgVolumeRatio: 1.0,
            source: 'support_resistance',
          });
        }
      }
      if (marketCtx.resistanceLevels && marketCtx.resistanceLevels.length > 0) {
        const nearestResistance = marketCtx.resistanceLevels[0];
        const priceRange = currentPrice * 0.005;
        if (Math.abs(currentPrice - nearestResistance) < priceRange && allowDirection('SELL')) {
          zones.push({
            min: nearestResistance - priceRange,
            max: nearestResistance,
            direction: 'SELL',
            strength: 'moderate',
            candleCount: 1,
            avgVolumeRatio: 1.0,
            source: 'support_resistance',
          });
        }
      }
    }

    // 3. EMA-20 zona (sa prilagođenim brojem sveća za kalkulaciju) — već je trend-aware
    if (zones.length === 0 && marketCtx.ema20) {
      const emaRange = marketCtx.ema20 * 0.002;
      if (marketCtx.trend === 'bullish') {
        zones.push({
          min: marketCtx.ema20 - emaRange,
          max: marketCtx.ema20 + emaRange,
          direction: 'BUY',
          strength: 'weak',
          candleCount: 1,
          avgVolumeRatio: 1.0,
          source: 'ema20',
        });
      } else if (marketCtx.trend === 'bearish') {
        zones.push({
          min: marketCtx.ema20 - emaRange,
          max: marketCtx.ema20 + emaRange,
          direction: 'SELL',
          strength: 'weak',
          candleCount: 1,
          avgVolumeRatio: 1.0,
          source: 'ema20',
        });
      }
    }

    // 4. Krajnji fallback: recent high/low iz relevantnog broja sveća
    if (zones.length === 0 && relevantCandles.length > 10) {
      const support = Math.min(...relevantCandles.map((c: any) => c.low));
      const resistance = Math.max(...relevantCandles.map((c: any) => c.high));
      const range = resistance - support;

      if (currentPrice - support < range * 0.2 && allowDirection('BUY')) {
        zones.push({
          min: support,
          max: support + range * 0.1,
          direction: 'BUY',
          strength: 'weak',
          candleCount: 1,
          avgVolumeRatio: 1.0,
          source: 'high_low',
        });
      }
      if (resistance - currentPrice < range * 0.2 && allowDirection('SELL')) {
        zones.push({
          min: resistance - range * 0.1,
          max: resistance,
          direction: 'SELL',
          strength: 'weak',
          candleCount: 1,
          avgVolumeRatio: 1.0,
          source: 'high_low',
        });
      }
    }

    return zones;
  }
  // ================================================

  private async callLLMForConfirmation(
    config: AutoTradeConfig,
    lastCandle: any,
    zones: ExtendedZone[],
    marketCtx?: MarketContext | null,
    state?: AutoTradeState
  ): Promise<{ setupValid: boolean; direction: string | null; confidence: number; reasoning: string }> {
    const { getUserAiConfig, callLLM } = await import('../api/agent/services/agent.js');

    const aiConfig = await getUserAiConfig(this.strapi, config.userId);
    if (!aiConfig?.apiKey) {
      return { setupValid: false, direction: null, confidence: 0, reasoning: 'No AI API key' };
    }

    // Dohvati market context za LLM
    let marketContextStr = '';
    let entryPrice = 0;
    let sltpPreviewStr = '';
    try {
      const ctx = marketCtx || await getMarketContextSafe(this.strapi, config);
      if (ctx) {
        marketContextStr = `Trend: ${ctx.trend}
EMA20: ${ctx.ema20?.toFixed(4) || 'N/A'}
EMA50: ${ctx.ema50?.toFixed(4) || 'N/A'}
RSI: ${ctx.rsi14?.toFixed(1) || 'N/A'}
Support: ${ctx.supportLevels?.map((s: number) => s.toFixed(4)).join(', ') || 'N/A'}
Resistance: ${ctx.resistanceLevels?.map((r: number) => r.toFixed(4)).join(', ') || 'N/A'}
${ctx.higherTimeframeTrend ? `Higher TF (${ctx.higherTimeframeTrend.timeframe}): ${ctx.higherTimeframeTrend.trend} | EMA20: ${ctx.higherTimeframeTrend.ema20?.toFixed(4) || 'N/A'} EMA50: ${ctx.higherTimeframeTrend.ema50?.toFixed(4) || 'N/A'} | Supply: ${ctx.higherTimeframeTrend.supplyZones?.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join(', ') || 'N/A'} | Demand: ${ctx.higherTimeframeTrend.demandZones?.map((z: any) => `${z.min.toFixed(4)}-${z.max.toFixed(4)} (${z.strength})`).join(', ') || 'N/A'}` : ''}`;

        // Izračunaj grubi SL/TP preview da LLM vidi risk:reward
        // Ovo je ISTI kalkulator koji će se koristiti u executeTrade
        if (zones.length > 0) {
          const firstZone = zones[0];
          entryPrice = (firstZone.min + firstZone.max) / 2;
          const atr = ctx.candles?.length > 1 ? calculateATRFromCandles(ctx.candles, 14) : entryPrice * 0.001;
          
          if (atr > 0) {
            // Odredi RR istom logikom kao Price Engine:
            //   1. Manual (iz strategije)
            //   2. Dinamički (confidence + wick + ATR)
            // Ne koristimo LLM suggested RR u preview-u jer ga još nemamo
            let rr = config.riskRewardRatio || 0;
            if (rr <= 0) {
              // Izračunaj dinamički RR (ista logika kao PriceEngine)
              const lastCandleForRR = ctx.candles?.[ctx.candles.length - 1] || null;
              rr = calculateDynamicRR(
                50, // Neutral confidence za preview (još ne znamo LLM confidence)
                lastCandleForRR,
                firstZone.direction as 'BUY' | 'SELL',
                entryPrice,
                atr,
                firstZone.max - firstZone.min, // zone width
                config.style // bazni RR iz STYLE_PROFILES (scalping = niži)
              );
            }

            const sltpPreview = calculateSLTP({
              direction: firstZone.direction as 'BUY' | 'SELL',
              entryPrice,
              atr,
              marketCtx: ctx,
              riskRewardRatio: rr,
              tradingStyle: config.style, // Stil iz strategije — upravlja SL cap (× ATR)
              instrumentName: config.pair, // Crypto-aware cap (kripto ima veći ATR)
            });

            // Ako je SL/TP "rastegnut" za dati stil — ne predlažemo setup LLM-u,
            // jasno naznačimo da setup ne pristaje timeframu.
            if (sltpPreview.rejected || !sltpPreview.stopLoss || !sltpPreview.takeProfit) {
              sltpPreviewStr = `
## PROJECTED RISK:REWARD (auto-calculated)
⚠️ SETUP REJECTED by SL/TP rules — Stop Loss would be too far for "${config.style || 'default'}" style:
  ${sltpPreview.rejectReason || 'No valid SL/TP within style bounds.'}
Do NOT recommend or confirm this setup; wait for a tighter/different zone.
`;
            } else {
              const riskAmount = Math.abs(entryPrice - sltpPreview.stopLoss);
              const rewardAmount = Math.abs(sltpPreview.takeProfit - entryPrice);
              const rrRatio = rewardAmount > 0 && riskAmount > 0 ? (rewardAmount / riskAmount).toFixed(2) : 'N/A';

            sltpPreviewStr = `
## PROJECTED RISK:REWARD (auto-calculated)
If entry at ~${entryPrice.toFixed(4)}:
  Stop Loss: ${sltpPreview.stopLoss.toFixed(4)} (risk: ${riskAmount.toFixed(4)})
  Take Profit: ${sltpPreview.takeProfit.toFixed(4)} (reward: ${rewardAmount.toFixed(4)})
  Risk:Reward Ratio: 1:${rrRatio}
  Target RR: 1:${rr.toFixed(1)}
  SL method: ${sltpPreview.slMethod}

IMPORTANT: Reject this setup if:
  - TP is too close relative to SL (TP gain < 1.5× SL loss)
  - The calculated Stop Loss is too wide for the expected move`;
            }
          }
        }
      }
    } catch { /* non-critical */ }

    // Dohvati pre-trade checklist za LLM (samo unchecked items)
    // ⚡ Keširano: DB poziv samo jednom u 5 minuta umesto na svaki tick.
    // Keš cuva i pendingCount/pendingItems da ih node koristi kao hard filter
    // (pending stavke prisiljavaju gray zone da LLM proveri semantičke stavke).
    let checklistStr = '';
    const checklistCacheKey = `${config.userId}`;
    const cached = this.checklistCache.get(checklistCacheKey);
    if (cached && Date.now() - cached.timestamp < this.CHECKLIST_CACHE_TTL_MS) {
      checklistStr = cached.checklistStr;
    } else {
      const fresh = await this.fetchChecklistData(config.userId);
      if (fresh) {
        checklistStr = fresh.checklistStr;
        this.checklistCache.set(checklistCacheKey, {
          ...fresh,
          timestamp: Date.now(),
        });
      }
    }

    const zonesStr = zones.map((z, i) => {
      const retestInfo = state?.zoneRetestTracker.get(`${config.pair}:${z.min.toFixed(5)}-${z.max.toFixed(5)}:${z.direction}`);
      const retestStr = retestInfo ? `, retested ${retestInfo.retestCount}x` : ', fresh zone (0 retests)';
      return `Zone ${i + 1}: ${z.min} - ${z.max} (${z.direction}, ${z.strength}${retestStr})`;
    }).join('\n');

    const systemPrompt = `You are a precise professional trader. You analyze candle close data to confirm trade setups.
You ONLY respond with JSON. No markdown, no explanation.

## ABSOLUTE RULES (must pass before checking strategy)
These are HARD requirements — reject the setup if any of these fail. You are a FILTER ONLY.

IMPORTANT — YOUR ROLE:
- The system (not you) has ALREADY chosen the trade DIRECTION (BUY or SELL), the entry price, SL, and TP.
- You do NOT set prices, you do NOT set SL/TP, and you do NOT pick direction.
- You ONLY decide: APPROVE or REJECT this setup. Your "approve" is the system's permission, never a final decision.

1. ✅ / ❌ TREND — RESOLVED BY THE SYSTEM, NOT BY YOU
   - The trend for the trading timeframe has ALREADY been validated. You must not re-evaluate it.
   - Do NOT reject a setup for trend reasons (see the TREND section below for the given values).
   - The higher timeframe trend is context for zone placement only and must never block an entry.

2. ✅ / ❌ RISK:REWARD — HARD REQUIREMENT
   - Reject if projected RR < 1:1

## TRADER'S STRATEGY & CHECKLIST
After passing the absolute rules above, evaluate the trader's strategy and checklist below.

Strategy: "${config.strategyName}"
${config.strategyDescription ? `Strategy description: ${config.strategyDescription}` : ''}
Trading style: ${config.style || 'Not specified'}
Target Risk:Reward Ratio: 1:${config.riskRewardRatio || 2.0} ${config.riskRewardRatio ? '(from strategy)' : '(default 1:2)'}

## HARD REJECTION FILTER — STRATEGY DESCRIPTION & CHECKLIST
The strategy description above AND the pre-trade checklist in the setup data are HARD REJECTION CRITERIA, not suggestions.
- Go through EVERY requirement in the strategy description and EVERY checklist item.
- If the setup fails even ONE listed requirement (e.g. wrong candle pattern, missing confirmation candle, RR below the stated minimum, wrong trend context), you MUST set setupValid=false.
- Do NOT approve a setup that fails a listed rule just because the zone or trend looks good. One failed item = REJECT.
- In "reasoning", explicitly name which requirements PASSED and which FAILED.
- ⚠️ USE ONLY THE ITEMS YOU WERE GIVEN. Do NOT invent, infer or extrapolate additional rules from the
  strategy description (for example, do NOT add a "do not trade against the trend" rule). If a
  requirement is not literally written in the strategy description or the checklist items, it does
  not exist and must not be used to reject.

## TREND — DECIDED BY THE SYSTEM (DO NOT RE-EVALUATE, DO NOT REJECT ON TREND)
The system has ALREADY resolved the trend for the TRADING timeframe (${config.timeframe}):
- Trading timeframe trend: ${(marketCtx?.trend || 'unknown').toUpperCase()}   ← the ONLY trend that matters
- Higher timeframe trend (${marketCtx?.higherTimeframeTrend?.timeframe || 'n/a'}): ${(marketCtx?.higherTimeframeTrend?.trend || 'n/a').toUpperCase()}   ← zone/context information ONLY
You must NOT recompute the trend, must NOT reinterpret it from EMA numbers, and must NOT reject a
setup because of trend direction. The higher timeframe trend must NEVER override the trading
timeframe — it exists only so you can judge WHERE zones live.
${config.avoidRangingMarket ? `
## MARKET REGIME — AVOID RANGING/CHOPPY (this strategy's rule)
This strategy is set to AVOID ranging/choppy markets. If the price action looks
ranging (flat, oscillating between levels, no directional structure) or choppy
(frequent reversals/whipsaws, no follow-through), you MUST set setupValid=false
regardless of how good the zone looks.` : ''}

Respond with this EXACT JSON structure:
{
  "setupValid": true/false,
  "confidence": 0-100,
  "reasoning": "State the trend you were GIVEN (do not re-evaluate it), then RR assessment, then checklist evaluation. Do NOT propose a direction or prices. Example: 'Trend (given): 15m bullish → OK. RR 1:2.0 within strategy target 1:2 → OK. Trader checklist: PA candle pending → rejected.'"
}`;

    let userPrompt = `## MARKET DATA
${marketContextStr || 'Market data unavailable'}

## CALCULATED ENTRY ZONES
${zonesStr}

## LAST CLOSED CANDLE
Open: ${lastCandle.open}
High: ${lastCandle.high}
Low: ${lastCandle.low}
Close: ${lastCandle.close}
Volume: ${lastCandle.volume || 'N/A'}
${sltpPreviewStr}
## STRATEGY
Title: ${config.strategyName}
${config.strategyDescription ? `Description: ${config.strategyDescription}` : ''}
Style: ${config.style || 'Not specified'}
Timeframe: ${config.timeframe}
Pair: ${config.pair}
Target Risk:Reward Ratio: 1:${config.riskRewardRatio || 2.0}
${checklistStr}
`;

    try {
      // Pre-LLM loss-memory hint: if this setup resembles a PAST LOSS, hand the
      // recorded `mistakes` to the LLM so it can weigh avoiding the same error.
      let memoryHint = '';
      try {
        const { checkLostTradeMemory } = await import('./learning-engine.js');
        const { buildSetupSignature } = await import('./setup-signature.js');
        const liveCtx = marketCtx?.candles?.length
          ? marketCtx.candles
          : (lastCandle ? [lastCandle] : []);
        const liveSig = buildSetupSignature(liveCtx, {
          strategy: config.strategyName,
          pair: config.pair,
          timeframe: config.timeframe,
          direction: (zones?.[0]?.direction as 'BUY' | 'SELL') || 'BUY',
          entry: 0,
          stopLoss: 0,
          fallbackRR: 0,
        });
        const lost = await checkLostTradeMemory(this.strapi, config.userId, liveSig);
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

      const rawResponse = await callLLM(aiConfig, systemPrompt, userPrompt);
      const cleaned = rawResponse.replace(/```json\n?/gi, '').replace(/```\n?/g, '').trim();
      const parsed = JSON.parse(cleaned);

      return {
        setupValid: parsed.setupValid === true,
        direction: parsed.direction === 'BUY' ? 'BUY' : parsed.direction === 'SELL' ? 'SELL' : null,
        confidence: typeof parsed.confidence === 'number' ? Math.min(100, Math.max(0, parsed.confidence)) : 0,
        reasoning: parsed.reasoning || 'No reasoning provided',
      };
    } catch (err: any) {
      this.strapi.log.warn(`[AutoTrader] LLM error: ${err.message}${err.response?.status ? ` (HTTP ${err.response.status})` : ''}`);
      return { setupValid: false, direction: null, confidence: 0, reasoning: `LLM error: ${err.message}` };
    }
  }

  // ================================================
  // CHECKLISTA — node/LLM sharing
  // ================================================
  // Checklistu obrađuje node gde može, a LLM samo u sivoj zoni.
  // Pending (neoznačene) stavke — često semantičke (npr. "čekaj pinbar") —
  // node ne ume deterministički da oproveri, pa prisiljavaju gray_zone da bi
  // ih LLM uvek video (nikada se ne preskaču).

  /**
   * Dohvati checklist podatke (str za LLM + pending broj/stavke za node).
   * DB poziv ide u keš (5 min). Vraća null ako nema checkliste ili pri grešci.
   */
  private async fetchChecklistData(userId: number): Promise<{
    checklistStr: string;
    pendingCount: number;
    pendingItems: string[];
  } | null> {
    try {
      const user = await this.strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: userId },
      });
      if (!user?.trading_plan?.checklistItems?.length) {
        return null;
      }
      const pendingItems = user.trading_plan.checklistItems
        .filter((item: any) => !item.checked)
        .map((item: any) => String(item.text || '').trim());
      const checkedItems = user.trading_plan.checklistItems.filter((item: any) => item.checked);

      let checklistStr = '';
      if (pendingItems.length > 0 || checkedItems.length > 0) {
        checklistStr = '\n## PRE-TRADE CHECKLIST\n';
        checklistStr += 'NOTE: Items marked "[✓ done]" are already satisfied — IGNORE them. ';
        checklistStr += 'Only consider items marked "[ ] pending" as rules the trader must still follow.\n';
        user.trading_plan.checklistItems.forEach((item: any, i: number) => {
          const status = item.checked ? '[✓ done]' : '[ ] pending';
          checklistStr += `  ${i + 1}. "${item.text}" ${status}\n`;
        });
      }

      return { checklistStr, pendingCount: pendingItems.length, pendingItems };
    } catch {
      // non-critical — nastavi bez checkliste
      return null;
    }
  }

  /**
   * Broj pending checklist stavki za node funnel (koristi keš, bez DB na svaki tick).
   * Ako nema cachiranih podataka, dohvati iz baze (jednom u 5 min).
   */
  private async getPendingChecklistCount(config: AutoTradeConfig): Promise<number> {
    const checklistCacheKey = `${config.userId}`;
    const cached = this.checklistCache.get(checklistCacheKey);
    if (cached && Date.now() - cached.timestamp < this.CHECKLIST_CACHE_TTL_MS) {
      return cached.pendingCount || 0;
    }
    // Ne-keširano — dohvati sveže i keširaj.
    const fresh = await this.fetchChecklistData(config.userId);
    if (fresh) {
      this.checklistCache.set(checklistCacheKey, {
        ...fresh,
        timestamp: Date.now(),
      });
      return fresh.pendingCount;
    }
    return 0;
  }

  // ================================================
  // TRADE EXECUTION
  // ================================================

  private async executeTrade(
    config: AutoTradeConfig,
    llmResult: any,
    zone: { min: number; max: number; direction: string },
    marketCtx?: MarketContext | null,
    /**
     * Live spread (ask − bid) iz tick-a koji je pokrenuo setup. Prosleđuje se
     * SL width policy-ju kao spread floor (`minSlSpreadMult × spread`) — stop
     * bliži od spread-a bi bio pojeo računicu na prvom tick-u.
     */
    liveSpread?: number
  ): Promise<void> {
    // ================================================
    // HARD LIMIT: Ponovo proveri otvorene pozicije pre egzekucije
    // ================================================
    // Ovo je druga linija odbrane - iako checkSetup već proverava,
    // pozicija se mogla otvoriti u međuvremenu (dok je LLM analizirao).
    try {
      // force=true: ovo je POSLEDNJA provera pre egzekucije — keširana lista bi mogla
      // biti stara 5s i propustiti poziciju otvorenu u međuvremenu → dupli trejd.
      const openPositions = await this.getOpenPositionsCached(config.userId, config.environment, true);
      
      if (openPositions.length > 0) {
        const epicLower = config.epic?.toLowerCase();
        const pairNormalized = config.pair?.toLowerCase().replace('/', '');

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
              const cfgEpicNorm = normalizeEpic(config.epic || '');
              if (cfgEpicNorm === posEpic) return true;
              if (cfgEpicNorm.includes(posEpic) || posEpic.includes(cfgEpicNorm)) return true;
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
          this.strapi.log.warn(
            `[AutoTrader] ⏭️ ABORTING trade execution for ${config.pair}: ` +
            `open position detected during LLM analysis (${positionOnThisPair.direction} ${positionOnThisPair.size})`
          );

          this.emitSocketEvent('price-engine:log', {
            userId: config.userId,
            phase: 'phase4',
            status: 'aborted_position_open',
            pair: config.pair,
            timeframe: config.timeframe,
            message: `[Auto] ⏭️ Aborted ${config.pair}: position opened during analysis`,
            timestamp: Date.now(),
          });
          return;
        }
      }
    } catch {
      // Ignoruj grešku - ako ne možemo proveriti, nastavi
    }
    // ================================================
    // KRAJ HARD LIMIT
    // ================================================

    // Dodatna provera pre izvršenja - market mora biti otvoren
    try {
      const { getMarketStatus } = await import('../api/agent/services/market-hours.js');
      const marketStatus = getMarketStatus(config.pair);
      if (!marketStatus.open) {
        this.strapi.log.warn(`[AutoTrader] ⏭️ SKIPPING trade execution for ${config.pair}: Markets closed (${marketStatus.reason || 'unknown'})`);
        return;
      }
    } catch {
      // market-hours not available, assume open
    }

    // ================================================
    // SPREAD CIRCUIT BREAKER — treća linija odbrane (pre egzekucije)
    // ================================================
    // Iako smo već proverili u processTick i checkSetup,
    // spread se može promeniti u trenutku između LLM poziva i egzekucije.
    // Ovo je poslednja šansa da sprečimo trade po abnormalnom spread-u.
    if (this.circuitBreaker && this.circuitBreaker.isCircuitBroken(config.epic)) {
      this.strapi.log.warn(
        `[AutoTrader] ⏭️ SKIPPING trade execution for ${config.pair}: SpreadBreaker ACTIVE (spread widened during LLM analysis)`
      );
      return;
    }
    // ================================================
    // KRAJ SPREAD CIRCUIT BREAKER
    // ================================================

    this.strapi.log.info(
      `[AutoTrader] ⚡ Executing auto-trade: ${config.pair} ${llmResult.direction} | Confidence: ${llmResult.confidence}%`
    );

    const { getAccountInfo } = await import('../api/ai-trader/services/ai-trader.js');

    // Dobavi account balance
    let accountBalance: number;
    try {
      const accountInfo = await getAccountInfo(this.strapi, config.userId, config.environment);
      accountBalance = accountInfo?.balance || 0;
      if (accountBalance <= 0) {
        // A zero balance is only a HARD stop when it is CONFIRMED depleted.
        // Capital.com's /accounts intermittently returns a bogus all-lost
        // snapshot for a funded account; getAccountInfo() re-reads and tells us
        // whether the zero is real. When it could NOT be confirmed we treat it as
        // a transient blip: skip THIS tick (the next tick re-checks) instead of
        // emitting a hard "fund the account" block that stops trading until the
        // user intervenes.
        const confirmed = accountInfo?.depletedConfirmed === true;
        if (!confirmed) {
          this.strapi.log.warn(
            `[AutoTrader] ⏳ Skipping ${config.pair}: could not confirm a $0 balance ` +
            `(deposit ${accountInfo?.deposit ?? 0}) — treating as transient, will retry next tick.`
          );
          this.emitSocketEvent('price-engine:log', {
            userId: config.userId,
            phase: 'phase4',
            status: 'balance_transient',
            pair: config.pair,
            timeframe: config.timeframe,
            message:
              `[Auto] ⏳ ${config.pair}: balance read came back $0.00 (deposit ${accountInfo?.deposit ?? 0}) ` +
              `but could not be confirmed — skipping this tick and retrying. No action needed.`,
            timestamp: Date.now(),
          });
          return;
        }

        this.strapi.log.error(`[AutoTrader] ❌ Cannot trade: balance is 0 for user ${config.userId}`);
        // Surface it in the UI log stream too. Previously this only hit the server
        // log, so the user saw "trade approved" with nothing placed and no reason.
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase4',
          status: 'balance_blocked',
          pair: config.pair,
          timeframe: config.timeframe,
          message:
            `[Auto] ⛔ Trade NOT placed for ${config.pair}: account balance is $0.00 ` +
            `(deposit ${accountInfo?.deposit ?? 0}). Fund the ${config.environment} account to resume trading.`,
          timestamp: Date.now(),
        });
        return;
      }
    } catch (err: any) {
      // A read FAILURE is transient, not "depleted" — skip the tick and retry,
      // never emit a hard balance-block for a request that simply errored.
      this.strapi.log.warn(`[AutoTrader] ⏳ Cannot trade: failed to get balance: ${err.message}`);
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase4',
        status: 'balance_transient',
        pair: config.pair,
        timeframe: config.timeframe,
        message:
          `[Auto] ⏳ Trade deferred for ${config.pair}: could not read the account balance ` +
          `(${err.message}). Retrying next tick.`,
        timestamp: Date.now(),
      });
      return;
    }

    // ================================================
    // Izračunaj SL/TP koristeći strukturalni SL-TP kalkulator
    // ================================================
    const entryPrice = (zone.min + zone.max) / 2;

    // Koristimo već dohvaćeni market context iz checkSetup (ako postoji)
    let atr = 0;
    let marketCtxForSL: any = null;

    if (marketCtx?.candles?.length > 1) {
      atr = calculateATRFromCandles(marketCtx.candles, 14);
      marketCtxForSL = marketCtx;
    } else {
      try {
        const { getMarketContext } = await import('../api/agent/services/market-data.js');
        const ctx = await getMarketContext(
          this.strapi,
          config.userId,
          config.pair,
          config.timeframe as any,
          config.environment,
          undefined,
          this.getStyleCandleCount(config.style)
        );
        if (ctx?.candles?.length > 1) {
          atr = calculateATRFromCandles(ctx.candles, 14);
          marketCtxForSL = ctx;
        }
      } catch {
        // Fallback
      }
    }

    if (atr <= 0) {
      atr = entryPrice * 0.001;
    }

    // ================================================
    // SL WIDTH POLICY — balans/rizik/dealing rules PRE izračuna stopa
    // ================================================
    // A small account (< $1000) needs a stop WIDER than 1.5×ATR, otherwise ordinary
    // noise stops it out (incident: crude oil $50–60, entry 100.693 / SL 100.5 → 0.19,
    // narrower than a single 15m candle's range). The floor depends on balance, risk %
    // and the broker's minDealSize, so ALL THREE must be resolved BEFORE the stop.
    //
    // Risk % — resolved LIVE from Trading Settings, not from the value baked into
    // `config` by loadConfigs(). Configs are only rebuilt on start()/refresh() (plan
    // save, "run while logged out" toggle), so a user who changed the risk % kept
    // being traded at the OLD (usually higher) percentage until a restart.
    // See services/risk-settings.ts.
    const configRiskPercent = normalizeRiskPercent(config.riskPercent) ?? DEFAULT_RISK_PERCENT;
    const riskPercent = await resolveUserRiskPercent(this.strapi, config.userId, configRiskPercent);
    if (riskPercent !== configRiskPercent) {
      this.strapi.log.info(
        `[AutoTrader] ⚖️ Risk % refreshed from Trading Settings: using ${riskPercent}% ` +
        `instead of ${configRiskPercent}% cached in config for ${config.pair} (strategy "${config.strategyName}")`
      );
    }

    // Account balance already resolved above (with its transient/depleted guards),
    // BEFORE the SL calculation — the SL width policy needs it.
    const riskAmount = accountBalance * (riskPercent / 100);

    // Dealing rules (minDealSize / increment / minStopDistance) — used by the SL width
    // policy's feasibility guard AND by the sizing below, so fetch once here.
    let preDealingRules: { minDealSize: number; increment: number; minStopDistance: number } | null = null;
    let preEpic = config.epic;
    try {
      const { getDealingRules } = await import('../api/ai-trader/services/ai-trader.js');
      const { resolveEpic: resolveEpicForRules } = await import('../api/agent/services/market-data.js');
      if (!preEpic) {
        preEpic = await resolveEpicForRules(this.strapi, config.userId, config.pair);
      }
      if (preEpic) {
        const rules = await getDealingRules(this.strapi, config.userId, config.environment, preEpic);
        preDealingRules = {
          minDealSize: rules?.minDealSize || 0,
          increment: rules?.increment || 0,
          minStopDistance: rules?.minStopDistance || 0,
        };
      }
    } catch (err: any) {
      this.strapi.log.warn(
        `[AutoTrader] Could not read dealing rules for ${config.pair}: ${err?.message} ` +
        `— SL width policy runs without the minDealSize guard; sizing validates later.`
      );
    }

    // Per-user opt-out from the small-account stop widening.
    const { resolveUserSmallAccountSl } = await import('./risk-settings.js');
    const smallAccountSl = await resolveUserSmallAccountSl(this.strapi, config.userId, true);

    // ================================================
    // Odredi RR (ista logika kao PriceEngine.determineRiskRewardRatio):
    //   1. MANUAL: config.riskRewardRatio (iz strategije)
    //   2. AI_DYNAMIC: confidence + wick + ATR (calculateDynamicRR)
    // ================================================
    let rrMultiplier: number;
    let rrSource: string;

    if (config.riskRewardRatio && config.riskRewardRatio > 0) {
      rrMultiplier = config.riskRewardRatio;
      rrSource = 'manual';
      this.strapi.log.info(`[AutoTrader] 📐 Using MANUAL RR: 1:${rrMultiplier}`);
    } else {
      const lastCandleForRR = marketCtx?.candles?.[marketCtx.candles.length - 1] || null;
      rrMultiplier = calculateDynamicRR(
        llmResult.confidence || 0,
        lastCandleForRR,
        llmResult.direction as 'BUY' | 'SELL',
        entryPrice,
        atr,
        zone.max - zone.min,
        config.style // bazni RR iz STYLE_PROFILES (scalping = niži)
      );
      rrSource = 'ai_dynamic_calculated';
      this.strapi.log.info(`[AutoTrader] 📐 Using AI-dynamic RR: 1:${rrMultiplier} (confidence: ${llmResult.confidence}%)`);
    }

    // Per-strategy target as a HARD FLOOR on the executed RR (not just opt-in).
    //
    // WIN-RATE MATEMATIKA: RR 1:2 → break-even 33.3%; RR 1:1.5 → 40%. Dinamički RR
    // je ranije mogao tiho pasti ispod strategijinog cilja (confidence < 50 je
    // oduzimao 0.5), pa je trejd tražio VIŠI win rate od planiranog.
    //
    // SCALPING IZUZETAK (popravljeno): floor je ranije važio BEZ obzira na
    // `enforceTargetRR`, pa je scalping strategija sa RR 1:2 dobijala TP na 1:2
    // iako 5m realno daje ~1.2-1.4 R. Takav TP se ne dosegne — trejd je izgledao
    // kao ulaz, a bio je izgubljen na spread/time-stop. Zato floor važi SAMO kada
    // ga strategija eksplicitno traži (`enforceTargetRR`) ili stil nije scalping.
    const styleBaseRR = getStyleProfile(config.style).baseRR;
    const isScalpStyle = normalizeStyle(config.style) === 'scalping';
    {
      const minRR = config.riskRewardRatio && config.riskRewardRatio > 0
        ? config.riskRewardRatio
        : styleBaseRR;
      const floorApplies = config.enforceTargetRR === true || !isScalpStyle;
      if (rrMultiplier < minRR) {
        if (floorApplies) {
          this.strapi.log.info(
            `[AutoTrader] 📐 RR raised to strategy target 1:${minRR.toFixed(2)} ` +
            `(computed 1:${rrMultiplier.toFixed(2)})`
          );
          rrMultiplier = minRR;
        } else {
          this.strapi.log.info(
            `[AutoTrader] 📐 Keeping computed RR 1:${rrMultiplier.toFixed(2)} ` +
            `(scalping: the 1:${minRR.toFixed(2)} target is aspirational, ` +
            `a 5m TP that far is not reachable; enforce-target-RR is OFF)`
          );
        }
      }
      this.strapi.log.info(
        `[AutoTrader] 📊 Trade economics: ${describeRrEconomics(rrMultiplier)}`
      );
    }

    // SL WIDTH POLICY: live spread iz tick-a je spread floor (`minSlSpreadMult ×
    // spread`) — bez njega bi policy mogla da postavi stop BLIŽE od spread-a.
    const slPolicySpread =
      Number.isFinite(Number(liveSpread)) && Number(liveSpread) > 0
        ? Number(liveSpread)
        : undefined;

    const sltpResult = calculateSLTP({
      direction: llmResult.direction,
      entryPrice,
      atr,
      marketCtx: marketCtxForSL || undefined,
      riskRewardRatio: rrMultiplier,
      tradingStyle: config.style, // Stil iz strategije — upravlja SL cap (× ATR)
      instrumentName: config.pair, // Crypto-aware cap (kripto ima veći ATR)
      spread: slPolicySpread,
      // SL WIDTH POLICY: mali nalozi (< $1000) dobijaju širi stop skaliran po
      // balansu, uz feasibility guard da pozicija ne padne ispod brokerovog
      // minimuma. Bez ovoga je stop ostajao na 1.5× ATR (= 0.19 na crude oilu)
      // i normalan retracement je izbacivao trejd.
      ...(accountBalance > 0
        ? {
            accountBalance,
            riskAmount,
            minDealSize: preDealingRules?.minDealSize,
            minStopDistance: preDealingRules?.minStopDistance,
            smallAccountSl,
          }
        : {}),
    });

    // 🔴 REJECT Ako je SL/TP "rastegnut" (ne pristaje timeframu/stilu) —
    // ne ulazimo u trejd koji bi trajao danima, nego sačekamo bolji setup.
    // Nema hardkodovanog risk % — sistem poštuje korisnički risk %, samo
    // ne ulazi u trejdove čiji SL nema razuman okvir za dati stil.
    if (sltpResult.rejected) {
      this.strapi.log.warn(
        `[AutoTrader] 🔴 REJECTED ${config.pair} ${llmResult.direction} (${config.style || 'default'}): ` +
        sltpResult.rejectReason
      );
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase4',
        status: 'llm_rejected',
        rejectStage: 'sl_not_within_style',
        rejectSource: 'sltp',
        rejectCategory: 'sl_out_of_bounds',
        pair: config.pair,
        timeframe: config.timeframe,
        direction: llmResult.direction,
        confidence: llmResult.confidence,
        style: config.style,
        rejectReason: sltpResult.rejectReason,
        message: `🔴 Auto-Trader skipped: SL too far for ${config.style || 'default'} style — zone not within timeframe. Waiting for a better setup. (${sltpResult.rejectReason || 'no reason given'})`,
        timestamp: Date.now(),
      });
      return;
    }

    if (!sltpResult.stopLoss || !sltpResult.takeProfit) {
      this.strapi.log.warn(`[AutoTrader] 🔴 Missing SL/TP for ${config.pair} — skipping (unexpected).`);
      return;
    }

    // NOTE: `stopLoss` / `takeProfit` are declared as `let` further down (the broker
    // minimum stop distance can widen them before sizing — see the block below).
    const { priceRisk, slMethod, tpMethod } = sltpResult;

    // ================================================
    // BROKER MINIMUM STOP DISTANCE — proširi SL PRE sizinga
    // ================================================
    // `executeTradeOnCapital()` proširi SL koji je bliži od `minStopDistance` (inače
    // broker odbije ceo nalog sa `error.invalid.stoploss.minvalue`). Ali ako se to uradi
    // POSLE izračuna veličine, `size × plannedRisk` je prevelik: stvarni rizik u dolarima
    // raste, a veličina ostaje ista → trejd rizikuje više od podešenog risk %.
    //
    // Zato proširimo SL/TP ovde, pre sizinga, pa se veličina računa na STVARNU distancu
    // stopa. (TP se skalira istim faktorom, pa R:R ostaje isti.)
    let stopLoss = sltpResult.stopLoss;
    let takeProfit = sltpResult.takeProfit;
    let priceRiskEffective = priceRisk;
    try {
      const { getDealingRules, adjustSltpForMinStopDistance } = await import(
        '../api/ai-trader/services/ai-trader.js'
      );
      const preEpic = config.epic || (await resolveEpicDynamic(this.strapi, config.userId, config.pair, config.environment));
      if (preEpic) {
        const preRules = await getDealingRules(this.strapi, config.userId, config.environment, preEpic);
        if (preRules.minStopDistance > 0) {
          const widened = adjustSltpForMinStopDistance({
            direction: llmResult.direction as 'BUY' | 'SELL',
            entryPrice,
            stopLoss,
            takeProfit,
            minStopDistance: preRules.minStopDistance,
          });
          if (widened.adjusted && widened.stopLoss !== undefined) {
            this.strapi.log.warn(
              `[AutoTrader] 🛡️ SL widened ${stopLoss.toFixed(5)}→${widened.stopLoss} (TP ` +
              `${takeProfit.toFixed(5)}→${(widened.takeProfit ?? takeProfit).toFixed(5)}, same R:R) ` +
              `because the broker minimum stop distance is ${preRules.minStopDistance}. ` +
              `Sizing against the REAL risk ${Math.abs(entryPrice - widened.stopLoss).toFixed(5)} ` +
              `instead of ${priceRisk.toFixed(5)} — otherwise the position would risk more than the configured %.`
            );
            stopLoss = widened.stopLoss;
            if (widened.takeProfit !== undefined) takeProfit = widened.takeProfit;
            priceRiskEffective = Math.abs(entryPrice - stopLoss);
          }
        }
      }
    } catch (err: any) {
      // Ne blokiraj trejd zbog ovoga — `executeTradeOnCapital` i dalje ima svoju
      // pre-send korekciju i runtime guard (C2) koji drži rizik.
      this.strapi.log.warn(
        `[AutoTrader] Could not pre-widen SL to broker minimum for ${config.pair}: ${err?.message}`
      );
    }

    // ================================================
    // SIZING GATE — može li ovaj trejd da stane u risk %?
    // ================================================
    // Do sada je ovaj korak postojao SAMO kao tvrd `belowMinimum` skip POSLE
    // sizinga, sa porukom koja je savetovala "a tighter stop" — iako je broker taj
    // isti stop već proširio na `minStopDistance`. Zato je svaki node-odobren
    // trejd padao na istoj poruci, na svakom paru sa velikim `minDealSize`.
    //
    // Sada: JEDNA deterministična korekcija (bez loop-a), pre sizinga:
    //   1. stop se već uklapa → ništa se ne menja,
    //   2. stop je preširok, ali se sužavanjem (uz brokerov floor) uklapa →
    //      sužavamo SL na `maxAffordableSl`, a TP skaliramo ISTIM R:R-om
    //      (`scaleTakeProfitForStopChange`) — 1:2, 1:3 ili dinamički RR ostaje isti,
    //   3. ni najuži dozvoljeni stop ne staje → `physicallyImpossible`, skip sa
    //      tačnim razlogom (vidi sizing-gate.ts).
    //
    // Invarijanta ostaje: `size × priceRiskEffective ≤ riskAmount`. Korekcija samo
    // sužava stop; rizik nikad ne raste.
    const sizingGateInput = {
      riskAmount,
      priceRisk: priceRiskEffective,
      minDealSize: preDealingRules?.minDealSize || 0,
      minStopDistance: preDealingRules?.minStopDistance || 0,
      accountBalance,
    };
    const preliminaryGate = assessSizeFeasibility(sizingGateInput);
    const affordableRisk = preliminaryGate.feasible
      ? null
      : affordableStopDistance(sizingGateInput);

    if (affordableRisk !== null) {
      const oldStopLoss = stopLoss;
      const oldTakeProfit = takeProfit;
      const trimmedStop =
        llmResult.direction === 'BUY' ? entryPrice - affordableRisk : entryPrice + affordableRisk;
      const stopTrimmed = scaleTakeProfitForStopChange({
        direction: llmResult.direction as 'BUY' | 'SELL',
        entryPrice,
        oldStopLoss,
        newStopLoss: trimmedStop,
        oldTakeProfit,
        rrMultiplier,
      });
      stopLoss = trimmedStop;
      takeProfit = stopTrimmed.takeProfit;
      priceRiskEffective = affordableRisk;

      const trimMsg =
        `🛡️ ${config.pair} ${llmResult.direction}: stop trimmed ` +
        `${Math.abs(entryPrice - oldStopLoss).toFixed(5)}→${affordableRisk.toFixed(5)} so the ` +
        `broker minimum (${preDealingRules?.minDealSize}) fits your ${riskPercent}% risk — never ` +
        `tighter than the broker requires (${preliminaryGate.minAllowedSl.toFixed(5)}); same ` +
        `R:R 1:${rrMultiplier.toFixed(2)} kept (TP ${oldTakeProfit.toFixed(5)}→${takeProfit.toFixed(5)})`;
      this.strapi.log.info(`[AutoTrader] ${trimMsg}`);
      this.emitSocketEvent('price-engine:log', {
        userId: config.userId,
        phase: 'phase4',
        status: 'sl_sizing',
        pair: config.pair,
        timeframe: config.timeframe,
        direction: llmResult.direction,
        confidence: llmResult.confidence,
        strategyName: config.strategyName,
        message: `[Auto] ${trimMsg}`,
        timestamp: Date.now(),
      });
    } else if (!preliminaryGate.feasible) {
      // Nema rešenja sužavanjem — ovo je jedini slučaj u kome trejd zaista ne
      // može da postoji. Poruka se emituje kasnije (sa punim kontekstom i
      // rate-limitom), ovde je samo server log.
      this.strapi.log.warn(`[AutoTrader] 🔴 ${config.pair}: ${preliminaryGate.detail}`);
    }

    this.strapi.log.info(
      `[AutoTrader] 📐 SL/TP: ${llmResult.direction} ${config.pair} | ` +
      `Entry: ${entryPrice.toFixed(5)} SL: ${stopLoss.toFixed(5)} TP: ${takeProfit.toFixed(5)} | ` +
      `ATR: ${atr.toFixed(5)} SL:${slMethod} TP:${tpMethod} RR:1:${rrMultiplier}(${rrSource}) | ` +
      `Risk: ${priceRiskEffective.toFixed(5)}${priceRiskEffective !== priceRisk ? ` (widened from ${priceRisk.toFixed(5)})` : ''}`
    );

    // ---- USER-FACING LOG: SL width decision (small accounts) ------------------
    // The user explicitly asked to see WHAT happened to the stop and WHY, so the
    // widening (or the fact that the account cannot afford a wider stop) is shown
    // in the live engine log, not only in the server log.
    {
      const pol = sltpResult.slWidthPolicy;
      if (pol && pol.smallAccount) {
        // Naslov mora da odražava STVARNI razlog proširenja. Ranije je uvek pisalo
        // "stop widened … so noise cannot stop it out", čak i kada je floor došao
        // od brokerovog `minStopDistance` (tada širina nije bila odluka o šumu).
        const floorReason =
          pol.floorSource === 'broker_min'
            ? `because the broker requires a minimum stop distance`
            : pol.floorSource === 'spread'
              ? `because a tighter stop would be inside the spread`
              : `so normal noise cannot stop it out`;

        let note =
          `🛡️ Small account $${accountBalance.toFixed(2)} (< $${SMALL_ACCOUNT_THRESHOLD}): ` +
          `stop ${pol.effectiveAtrMultiplier.toFixed(2)}× ATR (SL distance ${priceRiskEffective.toFixed(5)}` +
          `${sltpResult.slFloorApplied ? `, floor: ${sltpResult.slFloorApplied}` : ''}) — ${floorReason}`;
        if (pol.limitedByDealSize) {
          note +=
            ` — ⚠️ limited to ${pol.maxFeasibleSL.toFixed(5)} because a wider stop would ` +
            `size the position below the broker minimum (${preDealingRules?.minDealSize})`;
        }
        this.strapi.log.info(`[AutoTrader] ${note} (mid ${entryPrice.toFixed(5)})`);
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase4',
          status: 'sl_sizing',
          pair: config.pair,
          timeframe: config.timeframe,
          direction: llmResult.direction,
          confidence: llmResult.confidence,
          strategyName: config.strategyName,
          message: `[Auto] ${note}`,
          timestamp: Date.now(),
        });
      }
    }

    // Risk % / riskAmount resolved above (before the SL, for the width policy).
    // ================================================
    // Izračunaj tačan lot size koristeći pip value sa Capital.com
    // ================================================
    // 1. Dohvati dealing rules i pip value za instrument
    // 2. Izračunaj SL distancu u pipovima
    // 3. Izračunaj koliko lotova = željeni rizik
    // 4. Prilagodi dealing rules (minDealSize, increment)
    let finalSize: number;
    // Captured for the setup snapshot (post-trade review context). Hoisted so the
    // values computed inside the dealing-rules try are visible after it.
    let dealingRulesForSnapshot: any = null;
    let sizeMathSnapshot: any = null;
    try {
      const { resolveEpic } = await import('../api/agent/services/market-data.js');
      const epic = config.epic || await resolveEpic(this.strapi, config.userId, config.pair);

      // Dealing rules već dohvaćene IZNAD (pre sizinga), jer ih SL width policy
      // koristi za feasibility guard. Fallback na svež poziv ako je prethodni pao.
      const { getDealingRules } = await import('../api/ai-trader/services/ai-trader.js');
      const rules = preDealingRules && preDealingRules.minDealSize > 0
        ? preDealingRules
        : await getDealingRules(this.strapi, config.userId, config.environment, epic);
      const pipValueForLog = typeof (rules as any).pipValue === 'number' ? (rules as any).pipValue : 0;
      
      // ⚠️ NAPOMENA (fix): Lot size se računa DIREKTNO iz priceRisk u dolarima,
      // identično price-engine.ts — a NE preko pip konverzije.
      //
      // Ranije: priceRisk → pips (÷ pip) → pa nazad u USD (× pipValue) je
      // uvodilo pogrešan faktor za commodities (XAU/USD gde je pipValue=10,
      // 1 pip=0.01), pa je riskPerLot eksplodirao (npr. $8,000) i lot padao
      // na minimum (0.01) iako je direktna formula davala 0.78+ lotova.
      //
      // priceRisk je VEĆ razlika u dolarima (entry − SL). Nemoj ga dvaput
      // pretvarati kroz pip/pipValue — to je bio uzrok premalog lota.
      //
      // Ulogu pipValue-a ovde držimo samo luksuzno u logu (informativno);
      // stvarni izračun koristi direktno priceRisk, kao price-engine.
      //
      // Verifikovano na realnim izvršenim trejdovima (EUR/USD, XAU/USD,
      // OIL_CRUDE, US500): Capital.com `size` je u jedinicama instrumenta, pa je
      // money = size × priceRisk sa faktorom TAČNO 1.0 → direktna formula je ispravna.
      const calculatedSize =
        riskAmount > 0 && priceRiskEffective > 0 ? riskAmount / priceRiskEffective : 0;

      // Guard against a pathologically tight SL producing an absurd notional
      // size (tight SL → huge risk-based size). Parity with Price Engine:
      // cap so `size × price ≤ balance × MAX_POSITION_LEVERAGE`.
      const { size: cappedSize, capped } = capSizeByNotional(calculatedSize, entryPrice, accountBalance);
      if (capped) {
        this.strapi.log.warn(
          `[AutoTrader] ⚠️ Size capped by notional ceiling (${MAX_POSITION_LEVERAGE}× balance): ` +
          `${calculatedSize.toFixed(4)} → ${cappedSize.toFixed(4)} (${config.pair} @ ${entryPrice})`
        );
      }

      // Prilagodi dealing rules (minDealSize, increment) — zaokružuje NADOLE,
      // nikad nagore, da rizik ne pređe korisnikov podešeni risk %.
      const { adjustedSize, belowMinimum } = adjustSizeForDealingRules(cappedSize, rules.minDealSize, rules.increment);

      // 🔴 Ako je rizikom-definisana veličina ispod minimuma brokera, PRESKOČI trejd.
      // Upsizing na minDealSize bi riskirao VIŠE od korisnikovog risk %.
      //
      // Do ovde bi trebalo da stigne samo `physicallyImpossible` slučaj (najuži
      // brokerov-legalan stop ne staje u risk %) — sve ostalo je rešeno
      // determinističnim sužavanjem stopa iznad, pre sizinga. Ako ipak stigne
      // ovde (npr. `capSizeByNotional` je dodatno smanjio size), poruka mora da
      // kaže ISTINU: koji je uzrok i šta zaista pomera stvar.
      if (belowMinimum) {
        const gate = assessSizeFeasibility({
          riskAmount,
          priceRisk: priceRiskEffective,
          minDealSize: rules.minDealSize,
          minStopDistance: rules.minStopDistance,
          accountBalance,
        });
        const riskAtMin = rules.minDealSize * priceRiskEffective;
        const pctAtMin = accountBalance > 0 ? (riskAtMin / accountBalance) * 100 : 0;
        // Rizik % koji bi trebao da broker minimum stane u budžet (rešivo bez
        // novog balansa) — ili "manji instrument" kada je stop već na flooru.
        const neededRiskPct =
          accountBalance > 0 ? (riskAtMin / accountBalance) * 100 : 0;

        this.strapi.log.warn(
          `[AutoTrader] 🔴 Skipping ${config.pair}: risk-based size ${calculatedSize.toFixed(4)} ` +
          `is below minDealSize ${rules.minDealSize} (risk=${riskPercent}%). ${gate.detail}`
        );

        this.emitSizingSkipOnce({
          userId: config.userId,
          timeframe: config.timeframe,
          direction: llmResult.direction,
          confidence: llmResult.confidence,
          pair: config.pair,
          gate,
          payload: {
            message: this.buildSizingSkipMessage({
              pair: config.pair,
              gate,
              minDealSize: rules.minDealSize,
              riskPercent,
              accountBalance,
              riskAtMin,
              pctAtMin,
              neededRiskPct,
            }),
          },
        });
        return;
      }

      finalSize = adjustedSize;

      // Capture spec + size math for the setup snapshot.
      dealingRulesForSnapshot = rules;
      sizeMathSnapshot = {
        riskAmount: Math.round(riskAmount * 100) / 100,
        priceRisk: Number(priceRiskEffective.toFixed(6)),
        calculatedSize: Number(calculatedSize.toFixed(6)),
        cappedSize,
        finalSize,
      };
      
      this.strapi.log.info(
        `[AutoTrader] 📐 Position size: balance=$${accountBalance.toFixed(2)}, ` +
        `risk=${riskPercent}% ($${riskAmount.toFixed(2)}), ` +
        `SL=$${priceRiskEffective.toFixed(5)} (direct risk/priceRisk), ` +
        `dealSize=${calculatedSize.toFixed(4)} → size=${finalSize.toFixed(4)} lots ` +
        `(min=${rules.minDealSize}, inc=${rules.increment}, pipValue=$${pipValueForLog.toFixed(2)})`
      );
    } catch (err: any) {
      // Fallback ako ne možemo dohvatiti dealing rules
      this.strapi.log.warn(`[AutoTrader] ⚠️ Could not fetch dealing rules, using safe fallback: ${err.message}`);
      // Risk-based fallback (floor — NEVER upsize): finalSize must not risk more
      // than riskAmount. Without dealing rules we don't know the increment, so we
      // just floor to 2dp and clamp by the notional ceiling. (The old fallback
      // divided by 10000 AND forced a 0.01 minimum, both of which broke risk.)
      const safeRaw = riskAmount > 0 && priceRiskEffective > 0 ? riskAmount / priceRiskEffective : 0;
      finalSize = capSizeByNotional(Math.floor(safeRaw * 100) / 100, entryPrice, accountBalance).size;
    }

    // Kreiraj alert u bazi
    let alertId: number | null = null;
    try {
      const alertData = {
        user: config.userId,
        pair: config.pair,
        direction: llmResult.direction,
        entryZone: `${zone.min.toFixed(5)} - ${zone.max.toFixed(5)}`,
        stopLoss: stopLoss.toFixed(5),
        takeProfit: takeProfit.toFixed(5),
        confidence: llmResult.confidence,
        reasoning: `[AUTO-TRADE] Strategy: ${config.strategyName}\n${llmResult.reasoning}`,
        type: 'price_engine',
        timeframe: config.timeframe,
        status: 'pending_review',
        suggestedSize: finalSize,
        riskAmount: Math.round(riskAmount * 100) / 100,
        accountBalance,
        riskPercent: riskPercent,
        isAutoExecuted: true,
        publishedAt: new Date(),
      };

      const created = await this.strapi.db.query('api::ai-monitor.ai-monitor').create({ data: alertData });
      alertId = created.id;
      this.strapi.log.info(`[AutoTrader] ✅ Alert #${alertId} created for ${config.pair} ${llmResult.direction}`);
    } catch (err: any) {
      this.strapi.log.warn(`[AutoTrader] Could not create alert: ${err.message}`);
    }

    // Izvrši trade koristeći ai-trader service (sa dealing rules, size adjustment, itd.)
    if (alertId) {
      // ============================================
      // ZADNJA LINIJA ODBRANE: proveri plan u BAZI pre slanja naloga
      // ============================================
      // `config` je napunjen u loadConfigs() (start/refresh). Ako je korisnik ugašio
      // strategiju (ili auto-trade) dok je LLM analiza trajala, config je ZASTAREO i
      // trade bi prošao. Zato ovde čitamo plan iz baze — najmanji prozor za trku.
      const planState = await this.isStrategyStillTradable(config);
      if (!planState.ok) {
        this.strapi.log.warn(
          `[AutoTrader] ⛔ SKIPPING execution for ${config.pair} / "${config.strategyName}": ${planState.reason}.`
        );
        await this.markAlertSkipped(alertId, planState.reason || 'strategy inactive');
        return;
      }

      try {
        const result = await executeTradeOnCapital(
          this.strapi,
          config.userId,
          config.environment,
          {
            pair: config.pair,
            direction: llmResult.direction,
            size: finalSize,
            stopLoss: stopLoss > 0 ? stopLoss : undefined,
            takeProfit: takeProfit > 0 ? takeProfit : undefined,
            // Lets the executor re-anchor SL/TP to the ACTUAL fill so the realized
            // risk and R:R match the plan even when the broker fills elsewhere.
            expectedEntryPrice: entryPrice,
            // Hard ceiling for the POST-FILL risk check: everything above is sized from
            // the planned entry, but the broker can fill far from it — which silently
            // increases the money at risk. The executor reports back what actually exists.
            maxRiskAmount: riskAmount,
          }
        );

        // Guard: only treat the trade as executed when the broker ACCEPTED it.
        // A REJECTED result (e.g. `error.invalid.stoploss.minvalue` that even the
        // retry could not fix) must NOT be logged/surfaced as EXECUTED, and the
        // alert must not be marked 'executed' — otherwise the journal shows a trade
        // that never opened.
        if (result.status !== 'ACCEPTED') {
          this.strapi.log.warn(
            `[AutoTrader] ❌ Trade REJECTED for ${config.pair}: ${result.reason || 'unknown reason'} — ` +
            `alert #${alertId} left pending (not marked executed).`
          );
          this.emitSocketEvent('price-engine:log', {
            userId: config.userId,
            phase: 'phase4',
            status: 'execution_failed',
            pair: config.pair,
            timeframe: config.timeframe,
            strategyName: config.strategyName,
            message: `[Auto] ❌ ${llmResult.direction} ${config.pair} rejected by broker: ${result.reason || 'unknown reason'}`,
            timestamp: Date.now(),
          });
          return;
        }

        // Ažuriraj alert na "executed"
        await this.strapi.db.query('api::ai-monitor.ai-monitor').update({
          where: { id: alertId },
          data: { status: 'executed', executedAt: new Date() },
        });

        this.strapi.log.info(
          `[AutoTrader] ✅ Trade EXECUTED: ${llmResult.direction} ${result.actualSize || finalSize} ${config.pair} @ ${entryPrice} (dealRef: ${result.dealReference})`
        );

        // Nova pozicija postoji — keš bi inače prikazivao "nema pozicije" do 5s i
        // dozvolio ponovni ulaz. Invalidiraj odmah.
        this.openPositionsCache.delete(`${config.userId}:${config.environment}`);

        // POST-FILL RISK CHECK — nikad tiho. Ako stvarni fill + stop rizikuju više od
        // podešenog risk %, to mora biti vidljivo i u logu i u UI (inаče izgleda kao da
        // je sve u redu, a pozicija rizikuje više nego što je korisnik dozvolio).
        if (result.riskCheck?.exceeded) {
          this.strapi.log.error(
            `[AutoTrader] 🚨 RISK OVERSHOOT on ${config.pair} ${llmResult.direction}: ` +
            `$${result.riskCheck.riskAmount.toFixed(2)} at risk vs allowed ` +
            `$${result.riskCheck.maxRiskAmount.toFixed(2)} (risk=${riskPercent}%). ` +
            `The broker filled away from the planned entry — check position ` +
            `${result.positionId || 'n/a'}.`
          );
          this.emitSocketEvent('price-engine:log', {
            userId: config.userId,
            phase: 'phase4',
            status: 'risk_overshoot',
            pair: config.pair,
            timeframe: config.timeframe,
            strategyName: config.strategyName,
            direction: llmResult.direction,
            message:
              `🚨 ${config.pair} ${llmResult.direction}: actual risk $${result.riskCheck.riskAmount.toFixed(2)} ` +
              `exceeds your ${riskPercent}% limit ($${result.riskCheck.maxRiskAmount.toFixed(2)}). ` +
              `Fill drifted from the planned entry — review this position.`,
            timestamp: Date.now(),
          });
        }

        // Emituj engine log: trade executed (uključuje Strategy / RR / SL / TP)
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase4',
          status: 'trade_executed',
          pair: config.pair,
          timeframe: config.timeframe,
          strategyName: config.strategyName,
          riskReward: rrMultiplier,
          stopLoss,
          takeProfit,
          message:
            `[Auto] ✅ ${llmResult.direction} ${result.actualSize || finalSize} ${config.pair} @ ${entryPrice.toFixed(5)} | ` +
            `Strategy: ${config.strategyName || 'n/a'} | RR 1:${rrMultiplier} | SL ${stopLoss} | TP ${takeProfit}`,
          timestamp: Date.now(),
        });

        // Emituj trade:executed događaj (isto kao PriceEngine — za notifikacije)
        this.emitSocketEvent('trade:executed', {
          type: 'executed',
          alertId,
          userId: config.userId,
          pair: config.pair,
          direction: llmResult.direction,
          size: result.actualSize || finalSize,
          entryPrice,
          stopLoss,
          takeProfit,
          strategyName: config.strategyName,
          confidence: llmResult.confidence,
          timestamp: Date.now(),
        });

        // ================================================
        // TRADE MANAGER — prati poziciju za partial TP + SL→BE
        // ================================================
        // Registrujemo poziciju sa partialTpEnabled iz strategije kako bi
        // Trade Manager (preko WebSocket-a) zatvorio 50% na 1R i pomerio
        // SL na breakeven. Najbolji pokušaj dok je WebSocket povezan.
        if (result.status === 'ACCEPTED' && result.positionId) {
          try {
            const { trackPosition } = await import('./trade-manager-monitor.js');
            // Track the REAL fill (and the SL/TP actually live on the broker), not
            // the pre-fill estimate — a wrong baseline makes the 1R / breakeven /
            // trailing levels land on the losing side of the real entry.
            const trackedEntry = result.fillPrice ?? entryPrice;
            const trackedSl = result.stopLoss ?? stopLoss;
            const trackedTp = result.takeProfit ?? takeProfit;
            // Capture the entry signature from the live candle window so C4 can
            // ingest a rich, comparable signature for this outcome at close.
            let entrySignature: any = null;
            try {
              const { buildSetupSignature } = await import('./setup-signature.js');
              const liveCtx = marketCtx?.candles || [];
              entrySignature = buildSetupSignature(liveCtx, {
                strategy: config.strategyName,
                pair: config.pair,
                timeframe: config.timeframe,
                direction: (llmResult.direction as 'BUY' | 'SELL') || 'BUY',
                entry: entryPrice,
                stopLoss,
                takeProfit,
                fallbackRR: config.riskRewardRatio,
              });
            } catch {
              entrySignature = null;
            }
            trackPosition({
              userId: config.userId,
              environment: config.environment,
              epic: config.epic,
              positionId: result.positionId,
              // Stil + timeframe vode izlaznu politiku (scalping: 100% na 1R,
              // 0.5×ATR trail, time-stop) — vidi resolveExitPolicy.
              style: config.style,
              timeframeMs: timeframeMs(config.timeframe),
              direction: llmResult.direction as 'BUY' | 'SELL',
              entryLevel: trackedEntry,
              stopLoss: trackedSl,
              takeProfit: trackedTp,
              partialTpEnabled: config.partialTpEnabled,
              // Prosleđujemo da li je korisnik EKSPLICITNO izabrao partial TP;
              // bez toga TradeManager uzima default iz profila stila.
              partialTpExplicit: config.partialTpExplicit === true,
              size: result.actualSize || finalSize,
              partialDone: false,
              // ATR(14) at entry — drives the volatility-aware trailing stop.
              atr: atr > 0 ? atr : undefined,
              setupSnapshot: buildSetupSnapshot({
                source: 'auto-trader',
                approvalPath: 'trade_manager',
                tradeOrigin: 'engine',
                reasoning: llmResult.reasoning,
                confidence: llmResult.confidence,
                strategyName: config.strategyName,
                strategyDescription: config.strategyDescription,
                entryPrice: trackedEntry,
                stopLoss: trackedSl,
                takeProfit: trackedTp,
                riskRewardRatio: config.riskRewardRatio,
                size: result.actualSize || finalSize,
                riskPercent,
                riskAmount: Math.round(riskAmount * 100) / 100,
                accountBalance,
                pair: config.pair,
                timeframe: config.timeframe,
                direction: llmResult.direction,
                decisionTrigger: `Auto-Trader: node accepted ${config.pair} (${config.timeframe}); LLM confirmed ${llmResult.confidence}%`,
                signature: entrySignature,
                entryCandles: buildEntryCandles(
                  (marketCtx?.candles && marketCtx.candles.length > 0) ? marketCtx.candles : [],
                  config.timeframe,
                  undefined,
                  40,
                  Math.abs(entryPrice) >= 100 ? 2 : 5
                ),
                contractSpec: {
                  minDealSize: dealingRulesForSnapshot?.minDealSize ?? null,
                  increment: dealingRulesForSnapshot?.increment ?? null,
                  pip: dealingRulesForSnapshot?.pip ?? null,
                  pipValue: dealingRulesForSnapshot?.pipValue ?? null,
                },
                sizeMath: {
                  riskAmount: Math.round(riskAmount * 100) / 100,
                  priceRisk: Number(priceRiskEffective.toFixed(6)),
                  ...(sizeMathSnapshot || {}),
                  submittedSize: result.actualSize || finalSize,
                },
                spreadAtEntry: typeof (marketCtx as any)?.price?.spread === 'number'
                  ? (marketCtx as any).price.spread
                  : undefined,
              }),
            });
            this.strapi.log.info(
              `[AutoTrader] 🎯 Tracked position ${result.positionId} for partial TP + BE (partialTpEnabled=${config.partialTpEnabled !== false})`
            );
          } catch (trackErr: any) {
            this.strapi.log.warn(`[AutoTrader] ⚠️ Could not track position for partial TP: ${trackErr.message}`);
          }
        } else if (result.status === 'ACCEPTED') {
          // The order is live but we have no positionId → the Trade Manager cannot
          // manage it (no partial TP / breakeven). Never fail silently here.
          this.strapi.log.warn(
            `[AutoTrader] ⚠️ Trade executed but no positionId was resolved for ${config.pair} ` +
            `(dealRef ${result.dealReference || 'n/a'}) — partial TP + BE will NOT track it.`
          );
        }
      } catch (err: any) {
        this.strapi.log.error(`[AutoTrader] ❌ Execution failed: ${err.message}`);

        // Emituj engine log: execution failed
        this.emitSocketEvent('price-engine:log', {
          userId: config.userId,
          phase: 'phase4',
          status: 'execution_failed',
          pair: config.pair,
          timeframe: config.timeframe,
          message: `[Auto] ❌ Execution failed for ${config.pair}: ${err.message}`,
          timestamp: Date.now(),
        });

        if (alertId) {
          await this.strapi.db.query('api::ai-monitor.ai-monitor').update({
            where: { id: alertId },
            data: { status: 'failed', reasoning: `[AUTO-TRADE] Execution error: ${err.message}` },
          });
        }
      }
    }
  }

  // ================================================
  // INTERNAL: Load configs, subscribe to streams
  // ================================================

  /**
   * Da li je ova strategija JOŠ dozvoljena za trgovanje — prema TRENUTNOM planu u bazi?
   *
   * AutoTradeConfig se puni u `loadConfigs()` (na startu i na refresh). Ako korisnik
   * ugasi strategiju dok LLM analiza traje, config ostaje zastareo. Ova provera čita
   * bazu tik pre naloga; fail-CLOSED (nepoznato = ne trguj).
   */
  private async isStrategyStillTradable(config: AutoTradeConfig): Promise<{ ok: boolean; reason?: string }> {
    try {
      const user = await this.strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: config.userId },
        select: ['id', 'ai_monitor_enabled', 'trading_plan'],
      });
      if (!user) return { ok: false, reason: 'user not found' };
      if (!user.ai_monitor_enabled) return { ok: false, reason: 'monitoring disabled' };

      const strategies: any[] = Array.isArray(user.trading_plan?.strategies)
        ? user.trading_plan.strategies
        : [];
      const strategy = strategies.find((s: any) => String(s?.id) === String(config.strategyId));
      if (!strategy) return { ok: false, reason: 'strategy no longer exists' };
      if (strategy.active === false) return { ok: false, reason: 'strategy is OFF' };
      if (strategy.autoTradeEnabled !== true) return { ok: false, reason: 'auto-trade is OFF for this strategy' };

      // Par mora da ostane u strategiji (izmena u međuvremenu).
      const pairs: string[] = Array.isArray(strategy.pairs) ? strategy.pairs : [];
      if (pairs.length > 0) {
        const norm = (p: string) => String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!pairs.some((p) => norm(p) === norm(config.pair))) {
          return { ok: false, reason: 'pair was removed from the strategy' };
        }
      }
      return { ok: true };
    } catch (err: any) {
      return { ok: false, reason: `plan check failed (${err?.message || 'unknown error'})` };
    }
  }

  /** Označi alert kao preskočen umesto izvršen. */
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
      this.strapi.log.warn(`[AutoTrader] Could not mark alert #${alertId} as skipped: ${err.message}`);
    }
  }

  /**
   * Učitaj sve strategije sa autoTradeEnabled: true iz baze.
   */
  private async loadConfigs(): Promise<void> {
    const users = await this.strapi.db.query('plugin::users-permissions.user').findMany({
      where: { ai_monitor_enabled: true },
    });

    const newConfigs = new Map<string, AutoTradeConfig>();

    for (const user of users) {
      try {
        const tradingPlan = user.trading_plan;
        if (!tradingPlan?.strategies) continue;

        // Pronađi prvu strategiju sa autoTradeEnabled: true (samo jedna po korisniku)
        const activeStrategy = tradingPlan.strategies.find(
          (s: any) => s.autoTradeEnabled === true && s.active !== false && s.title
        );

        if (!activeStrategy) continue;

        // Odredi parove — SAMO iz strategije, NE iz ai_monitor_pairs
        let pairs: string[] = [];
        if (activeStrategy.pairs && activeStrategy.pairs.length > 0) {
          pairs = activeStrategy.pairs;
        }
        if (pairs.length === 0) {
          this.strapi.log.info(`[AutoTrader] ⏭️ Skipping strategy "${activeStrategy.title}" for user ${user.id}: no pairs defined in strategy`);
          continue;
        }

        // Trading Settings demo/real switch — the ONLY account we may trade on.
        // (`account_type` is the history filter, not the trading account.)
        const tradeEnv = resolveTradingEnvironment(user);

        // Kreiraj poseban config za SVAKI par iz strategije
        for (const pair of pairs) {
          // Dinamički resolveEpic iz market-data.ts — koristi Capital.com API
          // sa runtime cache-om. Podržava bilo koji par (XAU/USD → GOLD, itd.)
          const epic = await resolveEpicDynamic(this.strapi, user.id, pair, tradeEnv);
          if (!epic) {
            this.strapi.log.warn(`[AutoTrader] ⚠️ Could not resolve EPIC for pair "${pair}", skipping`);
            continue;
          }

          const timeframe = activeStrategy.timeframe || user.ai_monitor_timeframe || '15m';

          // Uzmi risk percent i daily limit iz Trading Settings
          const riskPercent = typeof user.ai_trader_risk_percent === 'number' ? user.ai_trader_risk_percent : 1.0;
          const maxDailyTrades = typeof user.ai_trader_max_daily_trades === 'number' ? user.ai_trader_max_daily_trades : 0;
          // Da li auto-trader sme da radi i kada je korisnik izlogovan (nema aktivnu sesiju)
          const runsWhenLoggedOut = user.auto_trade_runs_logged_out !== false;

          const key = `${user.id}:${activeStrategy.id}:${pair}`;
          const config: AutoTradeConfig = {
            userId: user.id,
            strategyId: activeStrategy.id,
            strategyName: activeStrategy.title,
            strategyDescription: activeStrategy.description || undefined,
            style: activeStrategy.style || undefined,
            pair,
            epic,
            timeframe,
            environment: tradeEnv,
            riskPercent,
            maxDailyTrades: maxDailyTrades > 0 ? maxDailyTrades : Infinity,
            riskRewardRatio: activeStrategy.riskRewardRatio || undefined,
            partialTpEnabled: activeStrategy.partialTpEnabled !== false, // default true
            // Samo eksplicitna postavka u strategiji nadjačava profil stila.
            partialTpExplicit: (activeStrategy as any).partialTpExplicit === true,
            enforceTargetRR: activeStrategy.enforceTargetRR === true,
            trendMode: activeStrategy.trendMode,
            trendFollowingOnly: activeStrategy.trendFollowingOnly === true,
            requireConfirmationCandle: activeStrategy.requireConfirmationCandle === true,
            avoidRangingMarket: activeStrategy.avoidRangingMarket === true,
            inactiveSessions: activeStrategy.inactiveSessions,
            runsWhenLoggedOut,
          };

          newConfigs.set(key, config);

          // Inicijalizuj state ako ne postoji
          if (!this.states.has(key)) {
            this.states.set(key, {
              active: true,
              lastLLMCheck: 0,
              lastTradeAt: 0,
              todayTradeCount: 0,
              lastCandle: null,
              lastZoneCheck: 0,
              lastZoneCount: 0,
              lastInZone: false,
              lastAnalyzedCandleKey: null,
              zoneRetestTracker: new Map(),
              sizingSkipLogAt: new Map(),
            });
          }
        }
      } catch (err: any) {
        this.strapi.log.warn(`[AutoTrader] Error loading user ${user.id}: ${err.message}`);
      }
    }

    // Ukloni konfiguracije koje više nisu aktivne
    for (const key of this.configs.keys()) {
      if (!newConfigs.has(key)) {
        this.states.delete(key);
      }
    }

    this.configs = newConfigs;
  }

  /**
   * Subscribe na WebSocket stream za sve EPIC-ove koje pratimo
   * i registruj se za tickove preko addOnTickListener.
   */
  private async subscribeToStreams(): Promise<void> {
    const { getCapitalStreams } = await import('./capital-stream.js');
    const streams: any[] = getCapitalStreams();
    if (!streams || streams.length === 0) {
      this.strapi.log.warn('[AutoTrader] CapitalStream not available - will not receive real-time ticks');
      return;
    }

    // Ukloni prethodne tick listener-e (jedan po stream-u) ako postoje.
    for (const rm of this.removeTickListeners) {
      try { rm(); } catch { /* ignore */ }
    }
    this.removeTickListeners = [];

    // Registruj se kao extra tick listener na SVAKOM stream-u (demo + real), tako da
    // Auto-Trader dobija realtime tickove za oba naloga — ne samo za jedan env.
    for (const stream of streams) {
      const rm = stream.addOnTickListener(async (tick: any) => {
        await this.processTick(tick);
      });
      this.removeTickListeners.push(rm);
    }

    // Subscribe na sve EPIC-ove na stream-u koji odgovara NJIHOVOM environment-u.
    // VAŽNO: ovo se poziva i iz watchdog-a (recovery posle prekida tickova), pa se
    // subscribe radi BEZUSLOVNO — nikad se ne preskače. Ref-count u stream-u je
    // idempotentan i bezopasan za ponovni subscribe; raniji `has()` latch je blokirao
    // watchdog recovery (misli da je pretplaćen, a stream je u međuvremenu zamenjen/
    // resetovan) i ostavljao Auto-Trader trajno bez tickova.
    for (const config of this.configs.values()) {
      const stream = streams.find((s) => s.getEnvironment?.() === config.environment) || streams[0];
      const alreadyTracked = this.autoSubscribedEpics.has(config.epic);
      stream.subscribe(config.epic);
      if (!alreadyTracked) {
        this.autoSubscribedEpics.add(config.epic);
        this.strapi.log.info(`[AutoTrader] 📡 Subscribed to ${config.epic} on ${stream.getEnvironment?.() || '?'} for auto-trade`);
      } else {
        this.strapi.log.debug(`[AutoTrader] ♻️ Re-subscribed to ${config.epic} on ${stream.getEnvironment?.() || '?'} (recovery)`);
      }
    }
  }

  /**
   * Subscribe na jedan EPIC (koristi se nakon refresh-a).
   */
  private async subscribeEpic(epic: string): Promise<void> {
    const { getCapitalStreams } = await import('./capital-stream.js');
    const streams: any[] = getCapitalStreams();
    if (streams && streams.length > 0) {
      if (this.autoSubscribedEpics.has(epic)) return;
      // Route to the stream whose environment matches this EPIC's config.
      const cfg = Array.from(this.configs.values()).find((c) => c.epic === epic);
      const stream = streams.find((s) => s.getEnvironment?.() === cfg?.environment) || streams[0];
      stream.subscribe(epic);
      this.autoSubscribedEpics.add(epic);
      this.strapi.log.info(`[AutoTrader] 📡 Subscribed to ${epic} on ${stream.getEnvironment?.() || '?'}`);
    }
  }

  /**
   * Unsubscribe sa jednog EPIC-a (koristi se nakon refresh-a kad se promeni par).
   */
  private async unsubscribeEpic(epic: string): Promise<void> {
    const { getCapitalStreams } = await import('./capital-stream.js');
    const streams: any[] = getCapitalStreams();
    if (streams && streams.length > 0 && this.autoSubscribedEpics.has(epic)) {
      // Only release the reference WE took, on EVERY stream (the EPIC may be
      // subscribed on more than one if configs changed env). Shared ref-count keeps
      // it alive for the Price Engine / Trade Manager if they still need it.
      for (const stream of streams) {
        try { stream.unsubscribe(epic); } catch { /* ignore */ }
      }
      this.autoSubscribedEpics.delete(epic);
      this.strapi.log.info(`[AutoTrader] 📡 Unsubscribed from ${epic}`);
    }
  }

  /**
   * Unsubscribe sa svih EPIC-ova i ukloni tick listener (koristi se u stop()).
   */
  private async unsubscribeAllFromStreams(): Promise<void> {
    const { getCapitalStreams } = await import('./capital-stream.js');
    const streams: any[] = getCapitalStreams();
    for (const stream of streams) {
      for (const epic of Array.from(this.autoSubscribedEpics)) {
        try { stream.unsubscribe(epic); } catch { /* ignore */ }
      }
    }
    if (streams && streams.length > 0) {
      this.autoSubscribedEpics.clear();
      this.strapi.log.info(`[AutoTrader] 📡 Unsubscribed from all EPICs it held`);
    }
  }

  // ================================================
  // UTILITY
  // ================================================

  /**
   * Emituj Socket.io event prema frontendu.
   * Radi identično kao PriceEngine.emitSocketEvent.
   */
  private emitSocketEvent(eventName: string, data: any): void {
    try {
      // Persist server-side FIRST (best-effort) so the log history survives even
      // when nobody is connected to receive the socket event.
      // Uses the top-level import — `require()` here ran on EVERY emit (this method is
      // called from ~38 sites per tick), adding avoidable work to the hot path.
      if (eventName === 'price-engine:ai-reasoning') {
        recordReasoning(data?.userId, data);
      } else if (eventName === 'price-engine:log') {
        // Heartbeats reach live viewers but are never persisted: at one per cooldown
        // per instrument they would flush every decision out of the bounded history.
        recordEngineLog(data?.userId, data, data?.phase !== 'heartbeat');
      }

      const io = (this.strapi as any).io;
      if (!io) return;

      // Dodaj source='auto-trader' da frontend može da razlikuje
      const enriched = { ...data, source: 'auto-trader' };

      if (data.userId && data.userId > 0) {
        io.to(`user:${data.userId}`).emit(eventName, enriched);
      } else {
        io.emit(eventName, enriched);
      }
    } catch {
      // Socket.io nije dostupan
    }
  }

  /**
   * Sastavi korisničku poruku za sizing skip.
   *
   * WHY: gate odbija trejd na SVAKOM zatvorenom candle-u, pa je korisnik dobijao
   * identično "broker minimum … would risk …%" posle svakog node odobrenja.
   * Rate-limit se primenjuje u pozivaocu (`emitSizingSkipOnce`) — ovde je samo
   * tekst, pa je funkcija proverljiva testovima.
   *
   * Poruka NIKAD ne predlaže "tighter stop": kada broker ima `minStopDistance`,
   * stop je već na flooru i uži stop broker odbija.
   */
  private buildSizingSkipMessage(params: {
    pair: string;
    gate: ReturnType<typeof assessSizeFeasibility>;
    minDealSize: number;
    riskPercent: number;
    accountBalance: number;
    riskAtMin: number;
    pctAtMin: number;
    neededRiskPct: number;
  }): string {
    const { pair, gate, minDealSize, riskPercent, accountBalance, pctAtMin, neededRiskPct } = params;
    const pctAtMinStr = pctAtMin.toFixed(2);
    const balanceStr = `$${accountBalance.toFixed(2)}`;

    let message: string;
    if (gate.physicallyImpossible) {
      // Najuži brokerov-legalan stop ne staje u risk %. Sužavanje je nemoguće.
      message =
        `🔴 Auto-Trader skipped ${pair}: on ${balanceStr} at ${riskPercent}% risk the widest ` +
        `stop you can carry is ${gate.maxAffordableSl.toFixed(5)}, but the broker requires at least ` +
        `${gate.minAllowedSl.toFixed(5)} (minDealSize ${minDealSize}). No legal stop fits — the ` +
        `smallest position (${minDealSize}) on that stop risks ${pctAtMinStr}% ($${params.riskAtMin.toFixed(2)}). ` +
        `Raise the risk % to ≥ ${neededRiskPct.toFixed(2)}%, grow the balance, or trade an ` +
        `instrument with a smaller minimum size.`;
    } else {
      // Stop je legalan, ali broker minimum na njemu rizikuje više od limita.
      message =
        `🔴 Auto-Trader skipped ${pair}: the broker minimum (${minDealSize}) at this stop would risk ` +
        `${pctAtMinStr}% of ${balanceStr} (your limit ${riskPercent}%; stop can carry at most ` +
        `${gate.maxAffordableSl.toFixed(5)}). ` +
        (gate.minAllowedSl > 0
          ? `The broker already enforces a ${gate.minAllowedSl.toFixed(5)} minimum stop, so the stop ` +
            `cannot be tightened further.`
          : `Needs a stop ≤ ${gate.maxAffordableSl.toFixed(5)} or a higher risk %.`);
    }

    return message;
  }

  /**
   * Emituj sizing-skip događaj najviše JEDNOM u `SIZING_SKIP_LOG_COOLDOWN_MS`
   * po uzroku (pair + reason). Server log beleži svaki pokušaj.
   */
  private emitSizingSkipOnce(params: {
    userId: number;
    timeframe: string;
    direction: string;
    confidence?: number;
    pair: string;
    gate: ReturnType<typeof assessSizeFeasibility>;
    payload: { message: string };
  }): void {
    const stateKey = this.findStateKeyForUserPair(params.pair);
    const reasonKey = `${params.pair}:${params.gate.reason}`;
    const now = Date.now();

    if (stateKey) {
      const state = this.states.get(stateKey);
      if (state?.sizingSkipLogAt) {
        const last = state.sizingSkipLogAt.get(reasonKey) || 0;
        if (last > 0 && now - last < SIZING_SKIP_LOG_COOLDOWN_MS) {
          return; // isti uzrok je već prijavljen — ne spamuj log
        }
        state.sizingSkipLogAt.set(reasonKey, now);
      }
    }

    this.emitSocketEvent('price-engine:log', {
      userId: params.userId,
      phase: 'phase4',
      status: 'llm_rejected',
      pair: params.pair,
      timeframe: params.timeframe,
      direction: params.direction,
      confidence: params.confidence,
      message: params.payload.message,
      timestamp: now,
    });
  }

  /**
   * Nađi state ključ (`${userId}:${strategyId}`) za dati par.
   *
   * `buildSizingSkipMessage` ne dobija config, pa ključ tražimo preko para; ako
   * ga nema (npr. state je u međuvremenu obrisan) rate-limit se preskače — bolje
   * prikazati poruku nego je izgubiti.
   */
  private findStateKeyForUserPair(pair: string): string | null {
    for (const [key, cfg] of this.configs.entries()) {
      if (cfg.pair === pair) return key;
    }
    return null;
  }

  /**
   * Broj izvršenih auto-trejdova danas za korisnika (SVI parovi zajedno).
   *
   * IDENTIČNO price-engine-u (hasReachedDailyTradeLimit): brojimo sve
   * isAutoExecuted trejdove od ponoći sa statusom `executed` ili `pending_review`.
   * Ovo znači da i AKTIVNI (otvoreni) trejd — koji je izvršen ali još nije zatvoren —
   * ulazi u broj dnevno izvršenih trejdova i "troši slot" ka daily limitu.
   *
   * Keširan po korisniku (5s) da se ne zove DB na svaki tick za svaki config.
   */
  private async getUserTodayTradeCount(userId: number): Promise<number> {
    const cacheKey = `${userId}`;
    const cached = this.dailyTradeCountCache.get(cacheKey);
    if (cached) {
      // Ako je poslednji upit bio u backoff (failed), koristimo duži TTL —
      // inače koristimo regularni 5s TTL.
      const ttl = cached.failed ? this.DAILY_TRADE_COUNT_FAILURE_BACKOFF_MS : this.DAILY_TRADE_COUNT_CACHE_TTL_MS;
      if (Date.now() - cached.timestamp < ttl) {
        return cached.count;
      }
    }
    try {
      const now = new Date();
      const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const count = await this.strapi.db.query('api::ai-monitor.ai-monitor').count({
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
      this.dailyTradeCountCache.set(cacheKey, { count, timestamp: Date.now(), failed: false });
      return count;
    } catch (err: any) {
      this.strapi.log.warn(`[AutoTrader] Failed to count today's trades for user ${userId}: ${err.message}`);
      // NEGATIVNI KEŠ (backoff): kad DB query ne uspe, NE pokušavamo ponovo na
      // svakom sledećem tick-u. Keširamo "failed" marker sa dužim TTL-om da se
      // baza poštedi spam-a dok connection pool nije dostupan — inače svaki tick
      // puca na DB → "Unable to acquire a connection" u petlji → iscrpljenje pool-a.
      this.dailyTradeCountCache.set(cacheKey, { count: 0, timestamp: Date.now(), failed: true });
      return 0; // fail-safe — ne blokiramo na grešci
    }
  }

  /**
   * Read a user's LIVE session-gate context (timezone + per-strategy inactive
   * sessions), with a short TTL cache. Keeps the tick loop from hitting the DB on
   * every tick while still reflecting plan edits within the TTL.
   */
  private async getSessionGateContext(
    userId: number
  ): Promise<{ timeZone: string | null; byStrategyId: Map<string, string[]> }> {
    const now = Date.now();
    const cached = this.sessionGateCache.get(userId);
    if (cached && now - cached.at < this.SESSION_GATE_CACHE_TTL_MS) {
      return { timeZone: cached.timeZone, byStrategyId: cached.byStrategyId };
    }
    const ctx = await resolveSessionGateContext(this.strapi, userId);
    this.sessionGateCache.set(userId, { ...ctx, at: now });
    return ctx;
  }

  /**
   * Emit a throttled, visible reason why a strategy is paused by the session gate —
   * the UI shows this as a red banner. Keyed per strategy, at most once per 5 min.
   */
  /**
   * Emit + log the "paused by trading session" state for one strategy.
   *
   * Two distinct causes, both must reach the UI the same way:
   *  - `inactive`      the user ticked this session OFF on the strategy (inactiveSessions)
   *  - `style_window`  the trading STYLE only trades certain sessions (scalping →
   *                    London + New York). This used to `continue` silently, so the
   *                    Auto-Trader page showed nothing and looked idle.
   */
  private emitSessionPaused(
    config: AutoTradeConfig,
    inactiveSessions: string[],
    timeZone: string | null,
    cause: 'inactive' | 'style_window' = 'inactive'
  ): void {
    const key = `session_paused:${config.userId}:${config.strategyId}:${cause}`;
    const last = this.sessionPausedLogAt.get(key) || 0;
    if (Date.now() - last < 300_000) return;

    // Which sessions pause it, and when trading returns.
    let ids: string[] = [];
    if (cause === 'style_window') {
      const allowed = getStyleProfile(config.style).sessions;
      ids = sessionsBlockedByStyle(allowed);
    } else {
      ids = inactiveSessions;
    }
    if (ids.length === 0) return;
    this.sessionPausedLogAt.set(key, Date.now());

    // Only list the session(s) ACTUALLY running now (not every blocked one), so the
    // banner reads "Asia session active" instead of naming sessions that ended.
    //
    // ⚠️ The gate is evaluated in UTC (sessions are global market hours). If `activeNow`
    // is empty while we are pausing, the gate and the clock disagree — say so instead of
    // claiming a session is active. That mismatch is exactly what made this look like a
    // wrong pause ("Australia session active" at 19:00 UTC, two hours before it opens).
    const activeNow = sessionsActiveNow(ids);
    const shown = activeNow.length > 0 ? activeNow : ids;

    const names = shown.map((id) => getTradingSession(id)?.label || id).join(', ');
    let resume = '';
    let resumeUtc = '';
    for (const id of shown) {
      const win = sessionLocalWindow(id, timeZone);
      if (win) resume = win.toLabel;
      const utcWin = getTradingSession(id);
      if (utcWin) resumeUtc = utcWin.toLabel;
      if (win || utcWin) break;
    }

    const reason =
      cause === 'style_window'
        ? `the "${normalizeStyle(config.style)}" style trades only ${
            getStyleProfile(config.style).sessions
              .map((id) => getTradingSession(id)?.label || id)
              .join(' + ')
          }`
        : activeNow.length > 0
          ? `${names} session active`
          : // Defensive: the gate is pausing but no window is open per the UTC clock.
            // Never present this as a normal session pause.
            `inactive-session rule matched (${names}) but no session window is open in UTC right now`;

    this.strapi.log.info(
      `[AutoTrader] ⏸️ Paused — ${reason} — ${config.pair} / ${config.strategyName}` +
        `${resume ? `, resumes ${resume}${timeZone ? ' local' : ' UTC'}` : ''}`
    );

    this.emitSocketEvent('price-engine:log', {
      userId: config.userId,
      phase: 'session_gate',
      status: 'paused',
      pair: config.pair,
      timeframe: config.timeframe,
      strategyName: config.strategyName,
      source: 'auto-trader',
      gateCause: cause,
      sessionNames: names,
      resumeAtLocal: resume,
      resumeAtUtc: resumeUtc,
      timeZone,
      message:
        `⏸️ Paused — ${reason}` +
        `${resume ? ` (resumes ${resume} local${resumeUtc ? ` / ${resumeUtc} UTC` : ''})` : ''}. ` +
        `Strategy "${config.strategyName}" is not trading.`,
      timestamp: Date.now(),
    });
  }

  private resetDailyCounterIfNeeded(state: AutoTradeState): void {
    const now = new Date();
    const lastTradeDate = new Date(state.lastTradeAt);
    if (now.getDate() !== lastTradeDate.getDate() ||
        now.getMonth() !== lastTradeDate.getMonth() ||
        now.getFullYear() !== lastTradeDate.getFullYear()) {
      state.todayTradeCount = 0;
    }
  }

}

// ================================================
// SINGLETON INSTANCA
// ================================================

let instance: AutoTrader | null = null;

/**
 * Inicijalizuj Auto-Trader (poziva se iz index.ts bootstrap).
 */
export async function initializeAutoTrader(strapi: any): Promise<AutoTrader> {
  if (instance) {
    strapi.log.warn('[AutoTrader] Already initialized, stopping old instance...');
    await instance.stop();
  }

  instance = new AutoTrader(strapi);
  await instance.start();

  // Sačuvaj instancu u strapi za pristup iz drugih servisa
  (strapi as any).autoTrader = instance;

  return instance;
}

/**
 * Dobavi instancu Auto-Trader-a.
 */
export function getAutoTrader(): AutoTrader | null {
  return instance;
}

/**
 * Odredi pip size (minimalni pokret cene) na osnovu instrumenta.
 * 
 * Za forex sa 4 decimale (EUR/USD): 0.0001
 * Za JPY parove sa 3 decimale (USD/JPY): 0.001
 * Za XAU/USD (Gold): 0.01
 * Za XAG/USD (Silver): 0.001
 * Za indekse: 1.0
 */
/** Number of decimal places in a step value (handles exponent notation like 1e-5). */
function countDecimals(value: number): number {
  const s = String(value);
  const eIndex = s.toLowerCase().indexOf('e');
  if (eIndex >= 0) {
    const base = s.slice(0, eIndex);
    const exp = parseInt(s.slice(eIndex + 1), 10) || 0;
    const frac = (base.split('.')[1] || '').length;
    return Math.max(0, frac - exp);
  }
  return (s.split('.')[1] || '').length;
}

/**
 * Prilagodi veličinu trejda dealing rules-ima (isto kao u ai-trader.ts).
 *
 * Zaokružuje NADOLE na validan increment — nikad nagore — da stvarni rizik
 * nikada ne pređe korisnikov podešeni risk %. Ako je zaokružena veličina ispod
 * `minDealSize`, vraća `belowMinimum: true` i pozivalac treba da PRESKOČI trejd
 * (upsizing na broker minimum bi riskirao VIŠE od podešenog %).
 */
function adjustSizeForDealingRules(
  requestedSize: number,
  minDealSize: number,
  increment: number
): { adjustedSize: number; wasAdjusted: boolean; belowMinimum: boolean } {
  const step = increment > 0 ? increment : 0.01;

  // Zaokruži NADOLE; epsilon štiti od floating-point ostatka (0.33 / 0.01 = 32.999...).
  const steps = Math.floor(requestedSize / step + 1e-9);
  let adjustedSize = steps * step;

  // Ukloni floating-point šum (npr. 0.30000000000000004).
  adjustedSize = Number(adjustedSize.toFixed(Math.min(countDecimals(step), 10)));

  const belowMinimum = adjustedSize < minDealSize;
  const wasAdjusted = Math.abs(adjustedSize - requestedSize) > 0.0000001;
  return { adjustedSize, wasAdjusted, belowMinimum };
}

/**
 * Safe helper za dohvatanje market context-a.
 * Vraća null ako dohvatanje ne uspe (umesto da baca grešku).
 */
async function getMarketContextSafe(strapi: any, config: AutoTradeConfig): Promise<any | null> {
  try {
    const { getMarketContext } = await import('../api/agent/services/market-data.js');
    return await getMarketContext(
      strapi,
      config.userId,
      config.pair,
      config.timeframe as any,
      config.environment,
      undefined,
      (config as any).style ? STYLE_ZONE_LOOKBACK[((config as any).style || '').toLowerCase()] || DEFAULT_ZONE_LOOKBACK : undefined
    );
  } catch {
    return null;
  }
}
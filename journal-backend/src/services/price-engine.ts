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
import { getBaseUrl, getAuthenticatedClient, createClient, refreshAuth } from '../api/agent/services/capital-auth';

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
export interface LLMConfirmation {
  setupValid: boolean;
  direction: 'BUY' | 'SELL' | null;
  reasoning: string;
  confidence: number; // 0-100
  /**
   * Opcioni: LLM može predložiti R:R multiplikator na osnovu candle strukture.
   * Npr.: 2.5 = 1:2.5, 3.0 = 1:3
   * Ako je null ili 0 → PE će sam izračunati dinamički RR.
   */
  suggestedRR?: number;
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

  /** Zadnje poznate cene po epic-u */
  private lastPrices: Map<string, PriceTick> = new Map();

  /**
   * Memorija za "poslednji LLM poziv" po (userId+strategyId) da izbegnemo
   * duple LLM pozive za istu zonu u roku od 15 minuta.
   * Key: `${userId}:${strategyId}`, Value: timestamp (ms)
   */
  private lastLLMCheck: Map<string, number> = new Map();
  private readonly LLM_COOLDOWN_MS = 15 * 60 * 1000; // 15 minuta

  /** Da li je poll ciklus trenutno u toku — sprečava preklapanje */
  private isPollingInProgress: boolean = false;

  /** Timer ID za polling */
  private pollTimer: NodeJS.Timeout | null = null;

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

      // Initialize CapitalStream WebSocket for real-time price feeds
      try {
        const { initializeCapitalStream } = require('./capital-stream');
        const stream = await initializeCapitalStream(this.strapi, async (tick: PriceTick) => {
          // WebSocket tick → PriceEngine processing
          this.lastPrices.set(tick.epic, tick);
          await this.processTick(tick);
        });

        if (stream) {
          this.wsStream = stream; // sačuvaj referencu za provere u pollingu
          this.strapi.log.info('[PriceEngine] ✅ WebSocket connection established');
          // Subscribe to all tracked EPICs
          const epics = Array.from(this.activeZones.keys());
          if (epics.length > 0) {
            stream.subscribeMany(epics);
            this.strapi.log.info(`[PriceEngine] 🔔 Subscribed to ${epics.length} EPICs on WebSocket`);
          }
        } else {
          this.strapi.log.warn('[PriceEngine] ⚠️ WebSocket not available — falling back to REST polling');
          this.startPolling();
        }
      } catch (err: any) {
        this.strapi.log.warn(`[PriceEngine] ⚠️ WebSocket init failed (${err.message}) — falling back to REST polling`);
        this.startPolling();
      }

      this.isActive = true;

      this.strapi.log.info(`[PriceEngine] ✅ Initialized: ${this.countTotalZones()} active zones for ${this.countUsers()} users`);
      this.strapi.log.info(`[PriceEngine] 📊 Tracked EPICs: ${Array.from(this.activeZones.keys()).join(', ')}`);
    } catch (err: any) {
      this.strapi.log.error(`[PriceEngine] ❌ Initialization failed: ${err.message}`);
      throw err;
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

        const accountType = (user as any).account_type || 'demo';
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
      } catch (err: any) {
        this.strapi.log.warn(`[PriceEngine] Failed to load zones for user ${(user as any).id}: ${err.message}`);
      }
    }

    this.strapi.log.info(`[PriceEngine] Loaded ${this.countTotalZones()} zones from ${users.length} users`);
  }

  /**
   * Osveži zone za jednog korisnika (poziva se nakon save trading plan-a).
   */
  async refreshUserZones(strapi: any, userId: number): Promise<void> {
    // Ukloni sve zone ovog korisnika
    this.removeUserZones(userId);

    // Učitaj korisnika i njegove zone
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    if (!user) return;

    // Samo ako je monitoring omogućen
    if (!user.ai_monitor_enabled) {
      this.strapi.log.info(`[PriceEngine] User ${userId} has monitoring disabled, skipping zone load`);
      return;
    }

    const accountType = user.account_type || 'demo';
    const result = parseTradingPlan(user, user.trading_plan, accountType as 'demo' | 'real');

    for (const zone of result.zones) {
      this.addZone(zone);
    }

    this.strapi.log.info(`[PriceEngine] Refreshed zones for user ${userId}: ${result.zones.length} zones loaded`);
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
    const epic = zone.epic;
    if (!this.activeZones.has(epic)) {
      this.activeZones.set(epic, []);

      // Subscribe to this EPIC on the WebSocket stream
      try {
        const { getCapitalStream } = require('./capital-stream');
        const stream = getCapitalStream();
        if (stream) {
          stream.subscribe(epic);
        }
      } catch {
        // WebSocket not available
      }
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
   * Ukloni sve zone jednog korisnika.
   */
  private   removeUserZones(userId: number): void {
    Array.from(this.activeZones.entries()).forEach(([epic, zones]) => {
      const filtered = zones.filter(z => z.userId !== userId);
      if (filtered.length === 0) {
        this.activeZones.delete(epic);

        // Unsubscribe from this EPIC — no more zones for it
        try {
          const { getCapitalStream } = require('./capital-stream');
          const stream = getCapitalStream();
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
    return this.activeZones.get(epic) || [];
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

      // Jedan klijent po ciklusu — jedan DB upit za auth
      let client = await getAuthenticatedClient(this.strapi, ownerId, 'demo');
      let retried = false;

      for (const epic of epics) {
        try {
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

          // Ako je WebSocket aktivan, REST polling samo čuva cene ali ne procesuira tick
          // (WS već radi processTick preko onTick callback-a — izbegavamo duple logove)
          if (!this.wsStream) {
            await this.processTick(tick);
          }
        } catch (err: any) {
          if (err.response?.status === 401 && !retried) {
            // Sesija istekla — refresuj token i ponovi sve epic-e
            retried = true;
            this.strapi.log.warn('[PriceEngine] 401 detected — refreshing Capital.com session...');
            const auth = await refreshAuth(this.strapi, ownerId, 'demo');
            client = createClient(auth, 'demo');
            // Ponovi trenutni epic sa novim klijentom
            try {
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
                if (!this.wsStream) {
                  await this.processTick(tick);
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

    // Pronađi zone koje odgovaraju ovom epic-u
    const zones = this.activeZones.get(tick.epic);
    if (!zones || zones.length === 0) return;

    // ============================================
    // FAZA 1: Da li je cena u aktivnoj zoni?
    // ============================================
    for (const zone of zones) {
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
      const candleEvent = this.candleManager.processTick(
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
        continue; // Sveća se nije zatvorila — čekamo sledeći tick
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
      if (Date.now() - lastCheck < this.LLM_COOLDOWN_MS) {
        const remainingSec = Math.round((this.LLM_COOLDOWN_MS - (Date.now() - lastCheck)) / 1000);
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

      const llmResult = await this.callLLMForConfirmation(
        zone, candleEvent
      );

      this.stats.llmCalls++;

      if (!llmResult.setupValid) {
        this.strapi.log.info(
          `[PriceEngine] ❌ LLM rejected setup for ${zone.pair}: ${llmResult.reasoning?.substring(0, 100)}`
        );
        // Emituj LLM Rejected događaj frontendu
        if (zone.userId) {
          this.emitSocketEvent('price-engine:log', {
            userId: zone.userId,
            phase: 'phase3',
            status: 'llm_rejected',
            pair: zone.pair,
            timeframe: zone.timeframe,
            direction: null,
            confidence: 0,
            reasoning: llmResult.reasoning?.substring(0, 200) || '',
            message: `❌ LLM rejected setup for ${zone.pair}: ${llmResult.reasoning?.substring(0, 100)}`,
            timestamp: Date.now(),
          });
        }
        continue; // LLM nije potvrdio — preskoči
      }

      this.stats.phase3Passed++;

      // ============================================
      // FAZA 4: Backend računa SL/TP/Size i izvršava trade
      // ============================================
      this.strapi.log.info(
        `[PriceEngine] ✅ LLM CONFIRMED setup for ${zone.pair} ${llmResult.direction} | ` +
        `Confidence: ${llmResult.confidence}% | Reasoning: ${llmResult.reasoning?.substring(0, 200)}`
      );

      // Emituj LLM Confirmed događaj frontendu
      if (zone.userId) {
        this.emitSocketEvent('price-engine:log', {
          userId: zone.userId,
          phase: 'phase3',
          status: 'llm_confirmed',
          pair: zone.pair,
          timeframe: zone.timeframe,
          direction: llmResult.direction,
          confidence: llmResult.confidence,
          reasoning: llmResult.reasoning?.substring(0, 200) || '',
          message: `✅ LLM CONFIRMED ${zone.pair} ${llmResult.direction} (${llmResult.confidence}% confidence)`,
          timestamp: Date.now(),
        });
      }

      try {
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
            message: `🚀 Phase 4: Trade EXECUTED for ${zone.pair} ${llmResult.direction}`,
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
   * FAZA 3: Pozovi LLM da potvrdi price action retest.
   *
   * Šaljemo LLM-u:
   *   - Informacije o zoni (cenovni opseg, par, timeframe)
   *   - Podatke o zatvorenoj sveći (open, high, low, close)
   *   - Kratak opis price action-a na zatvaranju
   *
   * LLM vraća: { setupValid, direction, reasoning, confidence }
   */
  private async callLLMForConfirmation(
    zone: ActiveZone,
    candleEvent: CandleCloseEvent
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

      // Proveri da li je korisnik već postavio manualni RR u strategiji
      // Ako jeste — ne pitamo LLM za suggestedRR (ušteda tokena)
      const hasManualRR = !!zone.riskRewardRatio && zone.riskRewardRatio > 0;

      const systemPrompt = `You are a professional price action analyst.
You analyze candle close data to confirm trade setups.
You ONLY respond with JSON. No markdown, no explanation.

Your job: Given a candle that closed inside an entry zone, determine if:
1. The candle shows a valid retest of the zone (e.g., rejection wick, strong close)
2. The direction is BUY or SELL based on the candle structure
3. The confidence level (0-100) of the setup${!hasManualRR ? `
4. Optionally suggest a Risk:Reward ratio (suggestedRR) based on the candle structure:
   - Strong rejection wick (>50% of candle) + good close → higher RR (e.g., 2.5-3.0)
   - Moderate wick + close inside zone → moderate RR (e.g., 1.5-2.0)
   - Weak close, barely inside zone → lower RR (e.g., 1.0-1.5)
   - Leave null if unsure. Values should be between 1.0 and 5.0.` : ''}

Respond with this EXACT JSON structure:
{
  "setupValid": true/false,
  "direction": "BUY" or "SELL" or null,
  "reasoning": "brief explanation of price action",
  "confidence": 0-100${!hasManualRR ? `,
  "suggestedRR": 2.5 or null (optional, based on candle strength)` : ''}
}`;

      const userPrompt = `## ENTRY ZONE
Pair: ${pair}
Entry Zone: ${zone.entryZoneMin} - ${zone.entryZoneMax}
Timeframe: ${zone.timeframe}

## CLOSED CANDLE DATA
Open: ${candle.open}
High: ${candle.high}
Low: ${candle.low}
Close: ${candle.close}
Body: ${candleBody}
Upper Wick: ${candleWick}
Lower Tail: ${candleTail}
Volume: ${candle.volume} ticks
Candle Type: ${isBullishCandle ? 'BULLISH (close > open)' : 'BEARISH (close < open)'}

## PRICE ACTION ANALYSIS
- Close is ${candle.close >= zone.entryZoneMin && candle.close <= zone.entryZoneMax ? 'INSIDE' : 'OUTSIDE'} the entry zone
- The candle ${candle.high >= zone.entryZoneMax ? 'TOUCHED' : 'did NOT touch'} the upper zone boundary
- The candle ${candle.low <= zone.entryZoneMin ? 'TOUCHED' : 'did NOT touch'} the lower zone boundary
- Upper wick ratio: ${candleWick > 0 ? ((candleWick / (candle.high - candle.low)) * 100).toFixed(1) : '0'}%
- Lower tail ratio: ${candleTail > 0 ? ((candleTail / (candle.high - candle.low)) * 100).toFixed(1) : '0'}%

## QUESTION
Does this candle close inside the entry zone represent a valid price action retest?
If YES, what is the direction (BUY for bullish, SELL for bearish)?
If NO, why not?`;

      const rawResponse = await callLLM(aiConfig, systemPrompt, userPrompt);
      return this.parseLLMConfirmation(rawResponse);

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

      return {
        setupValid: parsed.setupValid === true,
        direction: parsed.direction === 'BUY' ? 'BUY' : parsed.direction === 'SELL' ? 'SELL' : null,
        reasoning: parsed.reasoning || 'No reasoning provided',
        confidence: typeof parsed.confidence === 'number' ? Math.min(100, Math.max(0, parsed.confidence)) : 50,
        // Extrahuj suggestedRR ako ga je LLM vratio (opciono)
        suggestedRR: parsed.suggestedRR && typeof parsed.suggestedRR === 'number' && parsed.suggestedRR > 0
          ? Math.min(Math.max(parsed.suggestedRR, 1.0), 5.0)
          : undefined,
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
   * 3. Ako je autoExecute=true, sačekaj 60s pa izvrši preko Capital.com API-ja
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
    const atr = this.calculateSimpleATR(zone.epic);

    // Izračunaj Stop Loss — strukturalni (iza candle) ili ATR-based
    const stopLoss = this.calculateStopLoss(direction, entryPrice, atr, candleEvent);

    // Odredi Risk:Reward ratio — dinamički, na osnovu prioriteta:
    //   1. zone.riskRewardRatio (manual, user-set)
    //   2. llmResult.suggestedRR (LLM suggested)
    //   3. calculateDynamicRR() (PE calculated from confidence + wick + ATR)
    //   4. Fallback 1:2
    const { ratio: rrMultiplier, source: rrSource } = this.determineRiskRewardRatio(
      zone, llmResult, candleEvent, atr, entryPrice
    );

    // Izračunaj Take Profit sa dinamičkim RR umesto fiksnog 1:2
    const takeProfit = this.calculateTakeProfit(direction, entryPrice, stopLoss, rrMultiplier);
    const priceRisk = Math.abs(entryPrice - stopLoss);

    this.strapi.log.info(
      `[PriceEngine] 📐 RR decision: 1:${rrMultiplier} (source: ${rrSource}) | ` +
      `Entry: ${entryPrice} SL: ${stopLoss} TP: ${takeProfit} | Risk: ${priceRisk.toFixed(5)} pips`
    );

    // Dobavi stvarni account balance sa Capital.com API-ja
    let accountBalance: number;
    try {
      const { getAccountInfo } = await import('../api/ai-trader/services/ai-trader.js');
      const accountInfo = await getAccountInfo(this.strapi, zone.userId, zone.environment);
      if (accountInfo && accountInfo.balance > 0) {
        accountBalance = accountInfo.balance;
      } else {
        this.strapi.log.error(`[PriceEngine] ❌ Cannot proceed: account balance is 0 or unavailable for user ${zone.userId} on ${zone.environment}`);
        return; // Prekini izvršenje — ne trejdaj sa $0
      }
    } catch (err: any) {
      this.strapi.log.error(`[PriceEngine] ❌ Cannot proceed: failed to fetch account balance for user ${zone.userId} on ${zone.environment}: ${err.message}`);
      return; // Prekini izvršenje — ne trejdaj bez balansa
    }

    const riskPercent = zone.riskPercent || 1.0;
    const riskAmount = accountBalance * (riskPercent / 100);
    const suggestedSize = priceRisk > 0
      ? Math.round((riskAmount / priceRisk) * 100) / 100
      : 0;
    const finalSize = Math.min(suggestedSize, 10); // Cap na 10 lotova
    const actualRiskAmount = finalSize * priceRisk;

    // ============================================
    // 2. Kreiraj "pending review" alert u bazi
    // ============================================
    const alertData: any = {
      user: zone.userId,
      pair: zone.pair,
      direction: direction,
      entryZone: `${(entryPrice * 0.999).toFixed(5)} - ${entryPrice.toFixed(5)}`,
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
      entryZone: `${(entryPrice * 0.999).toFixed(5)} - ${entryPrice.toFixed(5)}`,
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
    // 3. Ako je autoExecute=true, sačekaj 60s pa izvrši
    // ============================================
    if (zone.autoExecute && alertId) {
      this.strapi.log.info(
        `[PriceEngine] ⏳ Auto-execute enabled for ${zone.pair}. Waiting 60s before execution...`
      );

      // Emituj Socket.io događaj da frontend dobije "pending" notifikaciju
      this.emitSocketEvent('trade:alert', {
        type: 'pending',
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
        message: `${direction} signal detected on ${zone.pair} (${zone.timeframe}). Auto-executing in 60s unless cancelled.`,
        reasoning: llmResult.reasoning,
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

      // Sačekaj 60 sekundi da korisnik može da otkaže
      await this.delay(60000);

      // Proveri da li je alert još uvek "pending_review" (nije dismiss-ovan)
      try {
        const currentAlert = await this.strapi.db.query('api::ai-monitor.ai-monitor').findOne({
          where: { id: alertId },
        });

        if (!currentAlert || currentAlert.status !== 'pending_review') {
          this.strapi.log.info(
            `[PriceEngine] ⏭️ Alert #${alertId} was ${currentAlert?.status || 'deleted'}. Skipping auto-execute.`
          );
          return;
        }

        // Izvrši trade preko Capital.com API-ja — koristimo korisnikove kredencijale
        await this.executeMarketOrder(
          zone.userId,
          zone.environment,
          zone.epic,
          direction,
          finalSize,
          stopLoss,
          takeProfit,
          zone.strategyName
        );

        // Ažuriraj alert status na "executed"
        await this.strapi.db.query('api::ai-monitor.ai-monitor').update({
          where: { id: alertId },
          data: {
            status: 'executed',
            executedAt: new Date(),
          },
        });

        this.strapi.log.info(
          `[PriceEngine] ✅ Trade EXECUTED: ${direction} ${finalSize} ${zone.pair} @ ${entryPrice} | SL: ${stopLoss} TP: ${takeProfit}`
        );

        // Emituj Socket.io događaj da je trade izvršen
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
          timestamp: Date.now(),
        });

      } catch (err: any) {
        this.strapi.log.error(`[PriceEngine] ❌ Auto-execute failed: ${err.message}`);
      }
    } else if (alertId) {
      // Samo emit event — korisnik će ručno odlučiti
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
   */
  private calculateSimpleATR(epic: string): number {
    // Vraća konzervativnu vrednost (0.1% cene) ako nemamo podatke
    const lastPrice = this.lastPrices.get(epic);
    if (!lastPrice) return 0.001; // ~10 pips za EUR/USD

    return lastPrice.mid * 0.001; // 0.1% ATR default
  }

  /**
   * Izračunaj Stop Loss na osnovu smera, cene, ATR-a i opcionog sugerisanog SL nivoa.
   *
   * Prioritet SL određivanja:
   *   1. Strukturalni SL — iza candle low (BUY) ili candle high (SELL) close event-a
   *   2. ATR-based — 1.5× ATR distance (trenutni default)
   */
  private calculateStopLoss(
    direction: 'BUY' | 'SELL',
    entryPrice: number,
    atr: number,
    candle?: CandleCloseEvent
  ): number {
    if (candle) {
      if (direction === 'BUY') {
        // SL just below the candle low (structural)
        const structuralSL = candle.candle.low - (candle.candle.low * 0.0001); // 0.01% buffer
        return Math.round(structuralSL * 10000) / 10000;
      } else {
        // SL just above the candle high (structural)
        const structuralSL = candle.candle.high + (candle.candle.high * 0.0001);
        return Math.round(structuralSL * 10000) / 10000;
      }
    }

    // Fallback: ATR-based SL (konzervativni pristup)
    const slDistance = Math.max(atr, entryPrice * 0.001); // Minimum 0.1%

    if (direction === 'BUY') {
      return Math.round((entryPrice - slDistance * 1.5) * 10000) / 10000;
    } else {
      return Math.round((entryPrice + slDistance * 1.5) * 10000) / 10000;
    }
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
      this.strapi.log.info(
        `[PriceEngine] 📐 Using MANUAL RR: 1:${zone.riskRewardRatio} for strategy "${zone.strategyName}"`
      );
      return { ratio: zone.riskRewardRatio, source: 'manual' };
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
    const dynamicRR = this.calculateDynamicRR(llmResult, candleEvent, atr, entryPrice);
    this.strapi.log.info(
      `[PriceEngine] 📐 Using AI-dynamic RR: 1:${dynamicRR} (confidence: ${llmResult.confidence}%, wick: ${this.getWickRatio(candleEvent)}%)`
    );
    return { ratio: dynamicRR, source: 'ai_dynamic_calculated' };

    // NIVO 4: DEFAULT (1:2) — ovo se nikad ne bi trebalo desiti jer calculateDynamicRR uvek vraća >= 1.0
  }

  /**
   * Izračunaj RR na osnovu LLM confidence-a, wick rejection-a i ATR-a.
   * Ovo je čista matematika — nema LLM poziva.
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
    entryPrice: number
  ): number {
    let rr = 2.0; // Start from 1:2 default

    // ---- Faktor 1: Confidence (0-100) ----
    if (llmResult.confidence >= 85) {
      rr += 0.8; // Very high confidence → 1:2.8
    } else if (llmResult.confidence >= 70) {
      rr += 0.5; // High confidence → 1:2.5
    } else if (llmResult.confidence >= 60) {
      rr += 0.2; // Moderate confidence → 1:2.2
    } else if (llmResult.confidence < 50) {
      rr -= 0.5; // Low confidence → 1:1.5
    }

    // ---- Faktor 2: Wick rejection strength ----
    const candle = candleEvent.candle;
    const candleRange = candle.high - candle.low;
    const entryZoneWidth = candleEvent.zoneMax - candleEvent.zoneMin;

    if (candleRange > 0) {
      let rejectionRatio = 0;

      if (llmResult.direction === 'BUY') {
        // For BUY: look at lower tail (rejection below)
        const lowerTail = Math.min(candle.open, candle.close) - candle.low;
        rejectionRatio = lowerTail / candleRange;
      } else if (llmResult.direction === 'SELL') {
        // For SELL: look at upper wick (rejection above)
        const upperWick = candle.high - Math.max(candle.open, candle.close);
        rejectionRatio = upperWick / candleRange;
      }

      // Strong rejection (wick > 50% of candle) → larger move expected
      if (rejectionRatio > 0.6) {
        rr += 0.5; // Very strong rejection
      } else if (rejectionRatio > 0.4) {
        rr += 0.3; // Strong rejection
      } else if (rejectionRatio > 0.25) {
        rr += 0.1; // Moderate rejection
      }

      // Zone width factor: narrow zone = tighter stop = better RR potential
      const zoneRatio = entryPrice > 0 ? entryZoneWidth / entryPrice : 0;
      if (zoneRatio < 0.001 && zoneRatio > 0) {
        rr += 0.3; // Very narrow zone (e.g., scalp setup)
      }
    }

    // ---- Faktor 3: ATR volatilnost ----
    const atrPercent = entryPrice > 0 ? (atr / entryPrice) * 100 : 0;
    if (atrPercent > 0.5) {
      rr = Math.min(rr + 0.3, 5.0); // Higher RR for volatile pairs, cap at 1:5
    } else if (atrPercent < 0.1) {
      rr = Math.max(rr - 0.3, 1.0); // Lower RR for quiet pairs, min 1:1
    }

    // Round to 1 decimal place and clamp between 1.0 and 5.0
    return Math.min(Math.max(Math.round(rr * 10) / 10, 1.0), 5.0);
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
   *
   * TP = entryPrice ± (|entryPrice - stopLoss| * riskRewardMultiplier)
   *
   * @param direction — BUY ili SELL
   * @param entryPrice — cena ulaska
   * @param stopLoss — cena stop loss-a
   * @param rrMultiplier — Risk:Reward multiplikator (npr. 2.0 = 1:2, 3.0 = 1:3)
   */
  private calculateTakeProfit(
    direction: 'BUY' | 'SELL',
    entryPrice: number,
    stopLoss: number,
    rrMultiplier: number
  ): number {
    const priceRisk = Math.abs(entryPrice - stopLoss);

    if (direction === 'BUY') {
      return Math.round((entryPrice + priceRisk * rrMultiplier) * 10000) / 10000;
    } else {
      return Math.round((entryPrice - priceRisk * rrMultiplier) * 10000) / 10000;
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

      const payload: any = {
        epic,
        direction: direction,
        size: String(size),
        orderType: 'MARKET',
        guaranteedStop: false,
        forceOpen: true,
      };

      // Dodaj SL i TP ako su validni — Capital.com API format: stopLevel, profitLevel
      if (stopLoss > 0) {
        payload.stopLevel = stopLoss;
      }
      if (takeProfit > 0) {
        payload.profitLevel = takeProfit;
      }

      const response = await client.post('/positions', payload);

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
   * Emituj Socket.io događaj.
   */
  private emitSocketEvent(eventName: string, data: any): void {
    try {
      const io = (this.strapi as any).io;
      if (!io) return;

      // Emituj korisniku (u room user:{userId})
      if (data.userId) {
        io.to(`user:${data.userId}`).emit(eventName, data);
      }

      // Takođe emituj globalno za sve povezane klijente
      io.emit(eventName, data);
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
  getStats() {
    return {
      ...this.stats,
      activeZones: this.countTotalZones(),
      activeUsers: this.countUsers(),
      trackedEpics: Array.from(this.activeZones.keys()),
      candleBuilders: this.candleManager.getStats(),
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

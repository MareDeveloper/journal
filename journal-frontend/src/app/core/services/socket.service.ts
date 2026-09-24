/**
 * Socket.io Client Service
 *
 * Povezuje se na Strapi backend preko Socket.io i omogućava
 * real-time notifikacije za trade execution, price alerts i monitoring.
 *
 * Kako koristiti:
 *   socketService.onTradeExecuted().subscribe(data => ...)
 *   socketService.onTradeAlert().subscribe(data => ...)
 */

import { Injectable, OnDestroy } from '@angular/core';
import { Observable, Subject, filter } from 'rxjs';
import { io, Socket } from 'socket.io-client';
import { environment } from '../../../environments/environment';
import { AuthService } from './auth.service';

export interface TradeAlertEvent {
  type: 'pending_review' | 'executed' | 'pending';
  alertId: number;
  userId: number;
  pair: string;
  direction: 'BUY' | 'SELL';
  entryPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  suggestedSize?: number;
  riskAmount?: number;
  confidence?: number;
  status: string;
  message: string;
  reasoning?: string;
  strategyName?: string;
  candle?: {
    open: number;
    high: number;
    low: number;
    close: number;
  };
  timestamp: number;
}

export interface PriceEngineLogEvent {
  userId: number;
  phase: 'phase1' | 'phase2' | 'phase3' | 'phase4' | 'session' | 'cooldown' | 'circuit_breaker' | 'heartbeat' | 'daily_limit' | 'market_closed';
  status: string;
  pair: string;
  timeframe?: string;
  price?: number;
  close?: number;
  zoneMin?: number;
  zoneMax?: number;
  zones?: Array<{
    direction: string;
    min: number;
    max: number;
  }>;
  candle?: {
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
  };
  direction?: string | null;
  confidence?: number;
  reasoning?: string;
  /** Strategy that generated this trade (shown for post-trade review). */
  strategyName?: string;
  /** Planned Risk:Reward ratio (e.g. 2 = 1:2). */
  riskReward?: number;
  /** Stop-loss price level used. */
  stopLoss?: number;
  /** Take-profit price level used. */
  takeProfit?: number;
  remainingSec?: number;
  isInZone?: boolean;
  error?: string;
  /**
   * Dijagnostika odbijanja: koji sloj je odbio ('node' = hard filteri pre LLM-a,
   * 'llm' = LLM kao da/ne filter) i mašinski čitljiva kategorija.
   */
  rejectSource?: 'node' | 'llm' | null;
  rejectCategory?: string | null;
  message: string;
  timestamp: number;
}

export interface AiReasoningEvent {
  id: string;
  userId: number;
  phase: 'phase0' | 'phase3';
  type: 'zone_validation' | 'llm_confirmed' | 'llm_rejected';
  pair: string;
  timeframe?: string;
  strategyName?: string;
  direction?: string | null;
  confidence?: number;
  overallScore?: number;
  styleDetected?: string;
  summary?: string;
  zones?: any[];
  reasoning: string;
  thinkingSteps?: ThinkingStep[];
  timestamp: number;
  // Trade data for Suggested Trade card (llm_confirmed only)
  entryZoneMin?: number;
  entryZoneMax?: number;
  stopLoss?: number;
  takeProfit?: number;
  /** Planned Risk:Reward ratio (manual strategy RR, when set). */
  riskReward?: number;
}

export interface ThinkingStep {
  step: string;
  label: string;
  content: string;
  conclusion: string;
}

/**
 * Zone Scout notifikacija: AI je pripremio nacrte za pregled.
 * Shadow režim — ovo samo obaveštava, ništa nije upisano u trading plan.
 */
export interface ZoneScoutReadyEvent {
  userId: number;
  type: 'zone_scout_drafts_ready';
  /** Ukupan broj nacrta (uključujući NO_SETUP) */
  count: number;
  /** Parovi za koje postoji nacrt */
  pairs: string[];
  /** Nacrti koji nose smer (bez NO_SETUP) — oni zahtevaju traderovu pažnju */
  actionableCount: number;
  createdAt: string;
  message: string;
}

@Injectable({
  providedIn: 'root',
})
export class SocketService implements OnDestroy {
  private socket: Socket | null = null;
  private userId: number | null = null;
  private isConnecting: boolean = false;

  /** Subject za trade:alert događaje */
  private tradeAlertSubject = new Subject<TradeAlertEvent>();
  /** Subject za trade:executed događaje */
  private tradeExecutedSubject = new Subject<TradeAlertEvent>();
  /** Subject za price-engine:log događaje */
  private priceEngineLogSubject = new Subject<PriceEngineLogEvent>();
  /** Subject za price-engine:ai-reasoning događaje */
  private aiReasoningSubject = new Subject<AiReasoningEvent>();
  /** Subject za zone_scout_drafts_ready događaje */
  private zoneScoutReadySubject = new Subject<ZoneScoutReadyEvent>();

  /** Heartbeat timer za održavanje aktivne sesije */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private authService: AuthService) {
    this.tryConnect();
  }

  ngOnDestroy(): void {
    this.stopHeartbeat();
    this.disconnect();
    this.tradeAlertSubject.complete();
    this.tradeExecutedSubject.complete();
    this.priceEngineLogSubject.complete();
    this.aiReasoningSubject.complete();
    this.zoneScoutReadySubject.complete();
  }

  /**
   * Pokušaj konekciju — dohvati korisnika pa se poveži.
   */
  private tryConnect(): void {
    if (!this.authService.isLoggedIn()) {
      setTimeout(() => this.tryConnect(), 2000);
      return;
    }

    this.authService.getCurrentUser().subscribe({
      next: (user: any) => {
        const id = user?.id || user?.documentId;
        if (id) {
          this.userId = typeof id === 'number' ? id : parseInt(id, 10);
          this.connect();
        } else {
          setTimeout(() => this.tryConnect(), 3000);
        }
      },
      error: (err: any) => {
        setTimeout(() => this.tryConnect(), 5000);
      },
    });
  }

  /**
   * Poveži se na Socket.io server.
   */
  private connect(): void {
    if (this.socket?.connected || this.isConnecting) return;

    this.isConnecting = true;
    const apiUrl = environment.strapiUrl;

    try {
      this.socket = io(apiUrl, {
        // WebSocket prvo (daleko manje HTTP zahteva od polling-a), pa padamo na
        // polling samo ako WS ne može da se uspostavi (npr. korporativni proxy).
        // Ranije smo forsisali isključivo 'polling', što je generisalo ogroman
        // broj HTTP zahteva (bandwidth na Renderu). Sa 'websocket' na prvom
        // mestu, heartbeat + svi događaji idu preko perzistentne WS konekcije.
        transports: ['websocket', 'polling'],
        withCredentials: true,
        autoConnect: true,
      });

      this.socket.on('connect', () => {
        this.isConnecting = false;

        if (this.userId) {
          this.socket?.emit('join-user', this.userId);
        }

        // Start heartbeat da SessionTracker zna da smo aktivni
        this.startHeartbeat();
      });

      this.socket.on('disconnect', (reason: string) => {
        this.isConnecting = false;
        this.stopHeartbeat();
      });

      this.socket.on('connect_error', (err: any) => {
        this.isConnecting = false;
      });

      this.socket.on('trade:alert', (data: TradeAlertEvent) => {
        this.tradeAlertSubject.next(data);
      });

      this.socket.on('trade:executed', (data: TradeAlertEvent) => {
        this.tradeExecutedSubject.next(data);
      });

      this.socket.on('price-engine:log', (data: PriceEngineLogEvent) => {
        this.priceEngineLogSubject.next(data);
      });

      this.socket.on('price-engine:ai-reasoning', (data: AiReasoningEvent) => {
        this.aiReasoningSubject.next(data);
      });

      this.socket.on('zone_scout_drafts_ready', (data: ZoneScoutReadyEvent) => {
        this.zoneScoutReadySubject.next(data);
      });

    } catch (err: any) {
      this.isConnecting = false;
    }
  }

  /**
   * Prekini konekciju.
   */
  private disconnect(): void {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }

  /**
   * Observable za trade alert događaje (pending_review i executed).
   */
  onTradeAlert(): Observable<TradeAlertEvent> {
    return this.tradeAlertSubject.asObservable();
  }

  /**
   * Observable samo za executed trade događaje.
   */
  onTradeExecuted(): Observable<TradeAlertEvent> {
    return this.tradeExecutedSubject.asObservable();
  }

  /**
   * Observable samo za pending_review događaje.
   */
  onPendingReview(): Observable<TradeAlertEvent> {
    return this.tradeAlertSubject.asObservable().pipe(
      filter(data => data.status === 'pending_review')
    );
  }

  /**
   * Observable za price-engine:log događaje (real-time phase logs).
   * Automatski filtrira samo logove za trenutno ulogovanog korisnika.
   */
  onPriceEngineLog(): Observable<PriceEngineLogEvent> {
    return this.priceEngineLogSubject.asObservable().pipe(
      filter(data => {
        // Globalni događaji (circuit_breaker sa userId: 0) propuštamo svima
        if (data.userId === 0) return true;
        // Inače samo logovi za trenutnog korisnika
        return this.userId === null || data.userId === this.userId;
      })
    );
  }

  /**
   * Observable za price-engine:ai-reasoning događaje (AI thinking/razmišljanje).
   * Automatski filtrira samo za trenutno ulogovanog korisnika.
   */
  onAiReasoning(): Observable<AiReasoningEvent> {
    return this.aiReasoningSubject.asObservable().pipe(
      filter(data => {
        return this.userId === null || data.userId === this.userId;
      })
    );
  }

  /**
   * Observable za zone_scout_drafts_ready događaje (AI Zone Scout nacrti spremni).
   * Automatski filtrira samo za trenutno ulogovanog korisnika.
   */
  onZoneScoutReady(): Observable<ZoneScoutReadyEvent> {
    return this.zoneScoutReadySubject.asObservable().pipe(
      filter(data => {
        return this.userId === null || data.userId === this.userId;
      })
    );
  }

  /**
   * Heartbeat — šalje 'activity' signal svakih 30s da održi sesiju aktivnom.
   */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.socket?.connected) {
        this.socket.emit('activity');
      }
    }, 30_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}


/**
 * Capital.com WebSocket Stream Service
 *
 * Omogućava real-time (tick-by-tick) stream cena sa Capital.com preko WebSocket-a.
 * Ovo je zamena za REST polling u Price Engine-u.
 *
 * Kapitalne izmene u odnosu na prvu verziju:
 *   1. WS URL koristi streaming host: api-streaming-capital.backend-capital.com/connect
 *   2. Koristi JSON poruke preko WebSocket-a (Capital.com ne koristi STOMP)
 *   3. CST + X-SECURITY-TOKEN se šalju u SVAKOJ poruci (destination, cst, securityToken, payload)
 *      Heartbeat koristi marketData.subscribe sa praznim epics[] (ne {type:"ping"} koji daje BAD_REQUEST)
 *   4. openWebSocket() se resolvuje čim se dobije prva poruka (bilo subscription OK ili price update)
 *   5. Reconnect uvek poziva authenticate() pre openWebSocket() jer Capital.com
 *      invalidira tokene kada se WS sesija naglo prekine (code 1006).
 */

import 'dotenv/config';
import WebSocket from 'ws';
import axios from 'axios';
import { CandleBuilderManager } from './candle-builder';
import { PriceTick } from './price-engine';
import { SpreadCircuitBreaker } from './spread-circuit-breaker';

// ================================================
// TIPOVI
// ================================================

export interface CapitalStreamConfig {
  environment: 'demo' | 'real';
  apiKey: string;
  identifier: string;
  password: string;
  /** Strapi instance — needed to reuse the SHARED Capital.com session (see authenticate()). */
  strapi?: any;
  /** Numeric user id whose credentials back this feed — matches the REST auth cache key. */
  userId?: number;
  onTick?: (tick: PriceTick) => Promise<void>;
  onLog?: (level: string, message: string) => void;
}

// ================================================
// PERSISTENTNI TICK LISTENERI
// ================================================

/**
 * Module-level registry of EXTRA tick listeners (Auto-Trader, Trade Manager).
 *
 * WHY THIS EXISTS — incident: switching demo ⇄ real silently killed both engines.
 *
 * `reconfigureCapitalStream()` → `initializeCapitalStream()` disconnects the old
 * stream and constructs a NEW `CapitalStream` instance. Extra tick listeners used to
 * live on the INSTANCE (`extraTickListeners`), so they died with the old object while
 * `removeTickListeners` in the engines kept pointing at cleanup functions bound to a
 * dead stream. No tick ever reached `processTick()`, so there was no price check, no
 * heartbeat and NO LOGS — the engines looked dead until the Auto-Trader watchdog
 * re-subscribed ~3 minutes later (or until any settings change triggered `refresh()`).
 *
 * Listeners now live here, OUTSIDE any stream instance, and every newly constructed
 * stream re-attaches them. `addOnTickListener()` registers in both places; its
 * returned cleanup removes from both.
 */
const persistentTickListeners = new Set<(tick: PriceTick) => Promise<void>>();

/** How many extra listeners are registered (diagnostics / engine health). */
export function getPersistentTickListenerCount(): number {
  return persistentTickListeners.size;
}

// ================================================
// CAPITAL STREAM KLASA
// ================================================

export class CapitalStream {
  private ws: WebSocket | null = null;
  private config: CapitalStreamConfig;

  /** Auth tokeni */
  private cst: string | null = null;
  private securityToken: string | null = null;

  /** EPIC-ovi na koje smo subscribe-ovani */
  private subscribedEpics: Set<string> = new Set();
  /**
   * Reference count per EPIC. The Capital.com WS feed is SHARED by several consumers
   * (Price Engine, Auto-Trader, Trade Manager) and each one may subscribe to the same
   * instrument. Without ref-counting, one consumer's `unsubscribe()` removed the EPIC
   * from the socket and blinded the others — ticking silently stopped until something
   * re-subscribed (e.g. the Auto-Trader watchdog, up to ~3 min later). We only tear
   * the subscription down when the LAST consumer releases it.
   */
  private epicRefCount: Map<string, number> = new Map();
  /** Dodatni tick listeneri (npr. za Auto-Trader) */
  private extraTickListeners: Array<(tick: PriceTick) => Promise<void>> = [];

  /** Timer za heartbeat */
  private heartbeatTimer: NodeJS.Timeout | null = null;

  /** Timer za reconnect */
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts: number = 0;
  private readonly MAX_RECONNECT_ATTEMPTS = 10;
  private readonly RECONNECT_BASE_DELAY_MS = 1000;
  private readonly RECONNECT_MAX_DELAY_MS = 60000;

  /** Da li je stream aktivan */
  public isActive: boolean = false;

  /** Da li je WS auth potvrđen (JSON potvrda od servera) */
  private wsAuthenticated: boolean = false;

  /** Buffer poruka poslatih pre autentikacije */
  private pendingMessages: string[] = [];

  /** Statistika */
  private stats = {
    connected: false,
    totalTicksReceived: 0,
    totalReconnects: 0,
    lastConnectionTime: 0,
    lastTickTime: 0,
  };

  /** Spread Circuit Breaker — detektuje abnormalni spread (news events) */
  private circuitBreaker: SpreadCircuitBreaker | null = null;

  /** Da li je spread breaker upravo aktivirao (za logovanje bez dupliranja) */
  private lastBrokenLogged: Map<string, number> = new Map();

  /** Watchdog: poslednji put kad smo upozorili da nema tickova (rate-limit loga) */
  private lastNoTickWarnAt: number = 0;
  /** Poslednji periodični "proof of life" izveštaj o tickovima (rate-limit info loga) */
  private lastLivenessLogAt: number = 0;
  /** Brojač NE-poznatih WS frame-ova — ako je >0 a nema tickova, protokol se promenio */
  private unknownFrames: Map<string, number> = new Map();

  private candleManager: CandleBuilderManager | null = null;

  constructor(config: CapitalStreamConfig) {
    this.config = config;
  }

  // ================================================
  // PUBLIC API
  // ================================================

  async connect(candleManager?: CandleBuilderManager): Promise<void> {
    if (candleManager) {
      this.candleManager = candleManager;
    }

    this.log('info', 'Connecting to Capital.com WebSocket...');

    try {
      await this.authenticate();
      this.log('info', 'REST authentication successful');
      await this.openWebSocket();
      this.isActive = true;
      this.stats.connected = true;
      this.stats.lastConnectionTime = Date.now();
      this.reconnectAttempts = 0;
      this.log('info', 'Capital.com WebSocket connected successfully');
    } catch (err: any) {
      this.log('error', 'Connection failed: ' + err.message);
      this.isActive = false;
      this.stats.connected = false;
      // Reset pending promise references on failure
      this.pendingResolve = null;
      this.pendingReject = null;
      this.scheduleReconnect();
    }
  }

  disconnect(): void {
    this.log('info', 'Disconnecting Capital.com WebSocket...');
    this.isActive = false;
    this.stats.connected = false;
    this.wsAuthenticated = false;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.subscribedEpics.clear();
    this.epicRefCount.clear();
    this.pendingMessages = [];
  }

  subscribe(epic: string): boolean {
    // Ref-count: a repeat subscribe from a DIFFERENT consumer must not be a no-op
    // (it would let that consumer's later unsubscribe drop the shared subscription).
    const refs = (this.epicRefCount.get(epic) || 0) + 1;

    if (!this.subscribedEpics.has(epic)) {
      // First consumer for this EPIC — enforce the instrument cap and open the feed.
      if (this.subscribedEpics.size >= 40) {
        this.log('warn', 'Cannot subscribe to ' + epic + ': max 40 instruments reached');
        return false;
      }

      this.subscribedEpics.add(epic);
      this.epicRefCount.set(epic, refs);

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        if (this.wsAuthenticated) {
          this.sendSubscriptionMessage(epic);
        } else {
          const msg = this.buildSubscribeFrame(epic);
          this.pendingMessages.push(msg);
        }
      }

      this.log('info', 'Subscribed to ' + epic + ' (total: ' + this.subscribedEpics.size + ')');
      return true;
    }

    // Already subscribed — just bump the ref count (no socket message needed).
    this.epicRefCount.set(epic, refs);
    return true;
  }

  unsubscribe(epic: string): void {
    const refs = (this.epicRefCount.get(epic) || 0) - 1;
    if (refs > 0) {
      // Other consumers still need this EPIC — keep the socket subscription.
      this.epicRefCount.set(epic, refs);
      return;
    }

    this.epicRefCount.delete(epic);
    if (!this.subscribedEpics.has(epic)) return; // never subscribed — nothing to do
    this.subscribedEpics.delete(epic);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendUnsubscriptionMessage(epic);
    }
    this.log('info', 'Unsubscribed from ' + epic + ' (total: ' + this.subscribedEpics.size + ')');
  }

  subscribeMany(epics: string[]): { subscribed: string[]; failed: string[] } {
    const subscribed: string[] = [];
    const failed: string[] = [];
    for (const epic of epics) {
      if (this.subscribe(epic)) subscribed.push(epic);
      else failed.push(epic);
    }
    return { subscribed, failed };
  }

  getSubscribedEpics(): string[] {
    return Array.from(this.subscribedEpics);
  }

  /**
   * The single environment this websocket feed carries (demo | real). Consumers
   * (Price Engine, Auto-Trader) compare it with their zone/config environment to
   * know whether a given instrument receives REALTIME ticks; when it does not, they
   * must process that instrument from REST polling instead (otherwise it goes dark).
   */
  getEnvironment(): 'demo' | 'real' {
    return this.config.environment;
  }

  getStats() {
    return {
      ...this.stats,
      subscribedEpics: this.subscribedEpics.size,
      epics: Array.from(this.subscribedEpics),
      reconnectionAttempts: this.reconnectAttempts,
      wsAuthenticated: this.wsAuthenticated,
    };
  }

  setCandleManager(manager: CandleBuilderManager): void {
    this.candleManager = manager;
  }

  /**
   * Poveži SpreadCircuitBreaker sa stream-om.
   * Ako nije pozvano, breaker se ne primenjuje (fallback behavior).
   */
  setCircuitBreaker(breaker: SpreadCircuitBreaker): void {
    this.circuitBreaker = breaker;
    this.log('info', 'SpreadCircuitBreaker attached to CapitalStream');
  }

  /**
   * Dodaj dodatni tick listener.
   * Koristi se za Auto-Trader koji treba da prima iste tickove kao Price Engine.
   * 
   * Vraća funkciju za uklanjanje listener-a (cleanup).
   */
  addOnTickListener(listener: (tick: PriceTick) => Promise<void>): () => void {
    if (!this.extraTickListeners.includes(listener)) {
      this.extraTickListeners.push(listener);
    }
    // Persist OUTSIDE the instance so a rebuilt stream (env switch) re-attaches it.
    persistentTickListeners.add(listener);
    this.log(
      'info',
      `Extra tick listener added (instance: ${this.extraTickListeners.length}, ` +
      `persistent: ${persistentTickListeners.size})`
    );

    // Vrati funkciju za uklanjanje
    return () => {
      const index = this.extraTickListeners.indexOf(listener);
      if (index !== -1) {
        this.extraTickListeners.splice(index, 1);
      }
      persistentTickListeners.delete(listener);
      this.log(
        'info',
        `Extra tick listener removed (instance: ${this.extraTickListeners.length}, ` +
        `persistent: ${persistentTickListeners.size})`
      );
    };
  }

  /**
   * Re-attach every persisting listener to THIS instance. Called on construction so a
   * stream rebuilt by an environment switch still feeds the Auto-Trader / Trade
   * Manager (see the `persistentTickListeners` note above).
   */
  attachPersistentListeners(): number {
    for (const listener of persistentTickListeners) {
      if (!this.extraTickListeners.includes(listener)) {
        this.extraTickListeners.push(listener);
      }
    }
    return this.extraTickListeners.length;
  }

  // ================================================
  // AUTHENTIKACIJA (REST)
  // ================================================

  private async authenticate(): Promise<void> {
    const { environment, apiKey, identifier, password, strapi, userId } = this.config;

    const baseUrl = environment === 'demo'
      ? 'https://demo-api-capital.backend-capital.com'
      : 'https://api-capital.backend-capital.com';

    this.log('info', 'Authenticating on ' + environment + ' environment...');

    // PREFERRED: reuse the SHARED session (same one REST calls use). Capital.com allows
    // only ONE session per API key, so minting our own here would invalidate the REST
    // session (and vice-versa) — which silently killed the tick feed: the socket stayed
    // open and subscriptions answered "PROCESSED", but no `quote` frames ever arrived.
    if (strapi && typeof userId === 'number') {
      try {
        const { getSessionTokensForStream, refreshSessionForStream } = require('../api/agent/services/capital-auth');
        const useRefresh = (this as any).forceSessionRefresh === true;
        (this as any).forceSessionRefresh = false;
        const tokens = useRefresh
          ? await refreshSessionForStream(strapi, userId, environment)
          : await getSessionTokensForStream(strapi, userId, environment);
        this.cst = tokens.cstToken;
        this.securityToken = tokens.securityToken;
        if (this.cst && this.securityToken) {
          this.log('info', 'Using shared Capital.com session (reused REST tokens)');
          return;
        }
      } catch (sharedErr: any) {
        this.log('warn', 'Shared session unavailable, falling back to own session: ' + sharedErr.message);
      }
    }

    try {
      const response = await axios.post(
        baseUrl + '/api/v1/session',
        { identifier, password },
        {
          headers: {
            'X-CAP-API-KEY': apiKey,
            'Content-Type': 'application/json',
          },
        }
      );

      this.cst = response.headers['cst'] as string;
      this.securityToken = response.headers['x-security-token'] as string;

      if (!this.cst || !this.securityToken) {
        throw new Error('Missing CST or X-SECURITY-TOKEN in response headers');
      }
    } catch (err: any) {
      const errorMsg = err.response?.data?.errorCode || err.message;
      throw new Error('REST authentication failed: ' + errorMsg);
    }
  }

  // ================================================
  // WEBSOCKET (isti host kao REST API)
  // ================================================

  private pendingResolve: (() => void) | null = null;
  private pendingReject: ((err: Error) => void) | null = null;

  private async openWebSocket(): Promise<void> {
    const { environment } = this.config;

    // Capital.com streaming WebSocket endpoint
    // Production: wss://api-streaming-capital.backend-capital.com/connect
    // Demo: also uses the same host (no separate demo streaming subdomain exists)
    const wsUrl = environment === 'demo'
      ? 'wss://api-streaming-capital.backend-capital.com/connect'
      : 'wss://api-streaming-capital.backend-capital.com/connect';

    return new Promise((resolve, reject) => {
      try {
        this.wsAuthenticated = false;
        this.pendingResolve = resolve;
        this.pendingReject = reject;
        this.ws = new WebSocket(wsUrl);

        const timeoutId = setTimeout(() => {
          this.pendingResolve = null;
          this.pendingReject = null;
          reject(new Error('WebSocket connection timeout after 15s'));
          this.ws?.close();
        }, 15000);

        this.ws.on('open', () => {
          clearTimeout(timeoutId);
          this.log('info', 'WebSocket connection opened');

          // Immediately resolve the promise — connection is established.
          // Auth is done via tokens in subscribe messages.
          // Mark as authenticated so subscribe() sends immediately.
          this.wsAuthenticated = true;

          // *** FIX: Start heartbeat immediately on open ***
          this.startHeartbeat();

          if (this.pendingResolve) {
            this.pendingResolve();
            this.pendingResolve = null;
            this.pendingReject = null;
          }

          // Subscribe all pending EPICs
          const epics = Array.from(this.subscribedEpics);
          if (epics.length > 0) {
            for (const epic of epics) {
              this.sendSubscriptionMessage(epic);
            }
            this.log('info', 'Subscribed to ' + epics.length + ' EPICs on open');
          } else {
            this.log('info', 'No EPICs to subscribe yet');
            // *** FIX: Send a session-establishment message to prevent idle disconnect ***
            // Capital.com closes idle connections that don't send any message after opening.
            // Even with no EPICs, we send an empty subscribe to establish the streaming session.
            this.sendSessionEstablishmentMessage();
          }
        });

        this.ws.on('message', (data: WebSocket.Data) => {
          this.handleMessage(data);
        });

        this.ws.on('close', (code: number, reason: Buffer) => {
          this.log('warn', 'WebSocket closed: code=' + code + ' reason=' + (reason?.toString() || 'unknown'));
          this.stats.connected = false;
          this.isActive = false;
          this.wsAuthenticated = false;

          if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
          }

          // If the promise hasn't resolved yet, reject it
          if (this.pendingReject) {
            this.pendingReject(new Error('WebSocket closed before authentication: code=' + code));
            this.pendingResolve = null;
            this.pendingReject = null;
          } else if (!this.reconnectTimer) {
            // Only trigger reconnect if not already waiting for one
            // (prevents duplicate reconnects from error+close or rapid disconnects)
            this.scheduleReconnect();
          }
        });

        this.ws.on('error', (err: Error) => {
          this.log('error', 'WebSocket error: ' + err.message);
          // close event will fire after error
        });

      } catch (err: any) {
        reject(new Error('WebSocket creation failed: ' + err.message));
      }
    });
  }

  // ================================================
  // JSON PROTOKOL (Capital.com WebSocket API)
  // ================================================

  /** Correlation ID counter */
  private correlationId: number = 0;

  /**
   * Pošalji subscribe poruku sa CST i X-SECURITY-TOKEN.
   * Po Capital.com API-ju, cst i securityToken se šalju u SVAKOJ poruci.
   * Ne postoji posebna auth poruka — auth se vrši prvom subscribe porukom.
   */
  private sendConnectFrame(): void {
    // Deprecated — subscription happens on WS open now
  }

  private buildSubscribeFrame(epic: string): string {
    const msg = {
      destination: 'marketData.subscribe',
      correlationId: String(++this.correlationId),
      cst: this.cst,
      securityToken: this.securityToken,
      payload: {
        epics: [epic],
      },
    };
    return JSON.stringify(msg);
  }

  private sendSubscriptionMessage(epic: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(this.buildSubscribeFrame(epic));
  }

  private sendUnsubscriptionMessage(epic: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const msg = JSON.stringify({
      destination: 'marketData.unsubscribe',
      correlationId: String(++this.correlationId),
      cst: this.cst,
      securityToken: this.securityToken,
      payload: {
        epics: [epic],
      },
    });

    this.ws.send(msg);
  }

  /**
   * Send a session establishment message when no EPICs are available yet.
   * Capital.com WS API requires at least one message to be sent after opening
   * the connection, otherwise it will close the connection as idle.
   *
   * We send marketData.subscribe with an empty epics array. Capital.com returns
   * "error.null.epic" which we gracefully ignore in handleMessage().
   * This is preferred over BAD_REQUEST which we got from sending {type:"ping"} with auth tokens.
   */
  private sendSessionEstablishmentMessage(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    
    // Send marketData.subscribe with empty epics array — capital.com will return
    // "error.null.epic" but this establishes the WS session and avoids BAD_REQUEST.
    const msg = JSON.stringify({
      destination: 'marketData.subscribe',
      correlationId: String(++this.correlationId),
      cst: this.cst,
      securityToken: this.securityToken,
      payload: {
        epics: [],
      },
    });
    
    this.ws.send(msg);
    this.log('info', 'Session establishment ping sent');
  }

  /**
   * Heartbeat - šaljemo JSON ping svakih 15 sekundi.
   * Capital.com ima ~20-30 sekundi idle timeout za WebSocket konekcije koje
   * ne primaju aktivne cene (kada nema open positions ili subscribed EPICs).
   * Ako je heartbeat prespor (npr. 60s), server zatvara konekciju sa code 1006
   * (Abnormal Closure) što dovodi do reconnect loop-a.
   * 15s interval osigurava da uvek pošaljemo pre nego što server istekne.
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    // Send every 15 seconds — shorter than Capital.com's idle timeout (~20-30s)
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
      this.checkTickLiveness();
    }, 15 * 1000);
  }

  /**
   * DIAGNOSTIC watchdog: if we are subscribed to EPICs but no tick has arrived in
   * 30s, log a warning with the subscribed set + unhandled-frame tally. This is what
   * turns a silent "no logs at all" into an actionable message (and tells us whether
   * the broker simply stopped emitting, or is emitting frames we do not handle).
   */
  private checkTickLiveness(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const since = this.stats.lastTickTime > 0 ? Date.now() - this.stats.lastTickTime : Infinity;
    const sinceText = Number.isFinite(since) ? Math.round(since / 1000) + 's' : 'never';

    // PERIODIC PROOF-OF-LIFE (info, every ~60s): tells us conclusively whether the feed
    // is delivering, without requiring debug logging. If ticks received keeps climbing,
    // the socket is healthy and any silence is downstream (engines, gating).
    if (Date.now() - this.lastLivenessLogAt >= 60000) {
      this.lastLivenessLogAt = Date.now();
      this.log('info',
        `💓 ${this.config.environment.toUpperCase()} feed: ticks=${this.stats.totalTicksReceived} ` +
        `sinceLastTick=${sinceText} subscribed=${this.subscribedEpics.size} ` +
        `[${Array.from(this.subscribedEpics).join(', ')}] ws=${this.ws.readyState === WebSocket.OPEN ? 'OPEN' : this.ws.readyState}`
      );
    }

    // WARN when subscribed but silent for 30s+ (rate-limited).
    if (this.subscribedEpics.size === 0) return;
    if (since < 30000) return; // ticks are flowing

    // MARKET-CLOSED GUARD.
    // Over the weekend (and outside a session) the broker legitimately sends NO ticks
    // for whole days. Warning about a "dead feed" then is noise, and — worse — the
    // Auto-Trader watchdog treats it as a fault and restarts the stream every 3 min,
    // burning Capital.com sessions. Only warn when at least one subscribed instrument
    // is actually open for trading.
    if (!this.hasOpenMarketSubscription()) {
      if (Date.now() - this.lastNoTickWarnAt < 30 * 60 * 1000) return;
      this.lastNoTickWarnAt = Date.now();
      this.log('info',
        `💤 ${this.config.environment.toUpperCase()} feed idle for ${sinceText} — all ` +
        `${this.subscribedEpics.size} subscribed market(s) are CLOSED (weekend/holiday). ` +
        `No ticks expected; this is not a fault.`
      );
      return;
    }

    if (Date.now() - this.lastNoTickWarnAt < 30000) return;

    this.lastNoTickWarnAt = Date.now();
    const unknown = Array.from(this.unknownFrames.entries())
      .map(([d, n]) => `${d}×${n}`)
      .join(', ') || 'none';
    this.log('warn',
      `⏳ No ticks for ${sinceText} ` +
      `on ${this.config.environment.toUpperCase()} — subscribed=${JSON.stringify(Array.from(this.subscribedEpics))}, ` +
      `unhandled frames=${unknown}, wsOpen=${this.ws.readyState === WebSocket.OPEN}`
    );
  }

  /**
   * True when at least one subscribed EPIC's market is currently open.
   *
   * Maps EPIC → instrument name via the shared market-hours helper when possible; an
   * unknown EPIC is treated as OPEN (fail-safe: we would rather warn than stay silent
   * about a genuinely dead feed). Never throws — a resolver failure means "open".
   */
  hasOpenMarketSubscription(): boolean {
    if (this.subscribedEpics.size === 0) return false;
    let getMarketStatus: ((name?: string) => { open: boolean }) | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      ({ getMarketStatus } = require('../api/agent/services/market-hours'));
    } catch {
      return true; // helper unavailable → assume open, keep the existing behaviour
    }
    for (const epic of this.subscribedEpics) {
      try {
        const status = getMarketStatus?.(epic);
        if (!status || status.open) return true;
      } catch {
        return true; // unknown instrument → assume open
      }
    }
    return false;
  }

  private sendHeartbeat(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    // Skip heartbeat if we're actively receiving price data for subscribed EPICs
    // Capital.com keeps the connection alive when prices are streaming.
    // Only send heartbeat when there are no active subscriptions (idle connection).
    if (this.subscribedEpics.size > 0 && this.stats.lastTickTime > 0) {
      const timeSinceLastTick = Date.now() - this.stats.lastTickTime;
      // If we received a tick in the last 30 seconds, skip heartbeat
      if (timeSinceLastTick < 30000) {
        return;
      }
    }

    try {
      // Capital.com NE podržava { type: 'ping' } poruke — čak ni sa cst/securityToken.
      // To uzrokuje BAD_REQUEST i može dovesti do prekida sesije od strane servera.
      // Umesto toga, šaljemo marketData.subscribe sa praznim epics array-em
      // (ista tehnika koju koristi sendSessionEstablishmentMessage). Capital.com
      // odgovara sa error.null.epic koji ignorišemo, ali sesija ostaje aktivna.
      this.ws.send(JSON.stringify({
        destination: 'marketData.subscribe',
        correlationId: String(++this.correlationId),
        cst: this.cst,
        securityToken: this.securityToken,
        payload: {
          epics: [],
        },
      }));
      this.log('debug', 'Heartbeat sent (marketData.subscribe empty)');
    } catch (err: any) {
      this.log('warn', 'Heartbeat failed: ' + err.message);
    }
  }

  // ================================================
  // OBRADA DOLAZEĆIH JSON PORUKA
  // ================================================

  private handleMessage(data: WebSocket.Data): void {
    try {
      const text = data.toString().trim();
      if (!text) return;

      let msg: any;
      try {
        msg = JSON.parse(text);
      } catch {
        this.log('debug', 'Non-JSON message: ' + text.substring(0, 100));
        return;
      }

      const destination = msg.destination || '';
      const status = msg.status || '';

      this.log('debug', 'WS message: dest=' + destination + ' status=' + status + ' body=' + JSON.stringify(msg).substring(0, 300));

      // Handle subscription confirmation
      if (destination === 'marketData.subscribe' && status === 'OK') {
        this.log('info', 'Subscription response received: ' + JSON.stringify(msg.payload?.subscriptions || {}));
        this.handleSubscriptionConfirmed(msg);
        return;
      }

      // Handle unsubscription confirmation
      if (destination === 'marketData.unsubscribe' && status === 'OK') {
        this.log('info', 'Unsubscription confirmed: ' + JSON.stringify(msg.payload?.subscriptions || {}));
        return;
      }

      // Handle price updates (destination: "quote")
      if (destination === 'quote' && status === 'OK') {
        this.handlePriceUpdateMessage(msg);
        return;
      }

      // Handle OHLC price updates
      if (destination === 'ohlc.event' && status === 'OK') {
        this.handleOhlcUpdate(msg);
        return;
      }

      // Handle errors
      if (status === 'ERROR' || status === 'error' || msg.error) {
        // Ignore benign errors that are responses to our own protocol messages:
        // - "error.null.epic": response to marketData.subscribe with empty epics array
        //   (sent to establish session or as heartbeat)
        // - "BAD_REQUEST": Capital.com may return this for invalid message format;
        //   our heartbeat (marketData.subscribe empty) should not cause this,
        //   but if it does, it's non-critical.
        const errorCode = msg.error || msg.payload?.errorCode || '';
        if (errorCode === 'error.null.epic' || errorCode === 'error.null.client.token' || errorCode === 'BAD_REQUEST') {
          this.log('debug', 'Ignored benign error: ' + errorCode);
          return;
        }
        // error.invalid.session.token je očekivan kada Capital.com token istekne
        // (otprilike svakih 24h). Ovo nije kritično jer reconnect logika
        // automatski refresuje tokene.
        //
        // Kada primimo ovaj error, ZATVARAMO WebSocket da bi reconnect logika
        // odmah pokrenula autentikaciju sa svežim tokenima. Ako ne zatvorimo WS,
        // Capital.com nastavlja da odbacuje svaku poruku (heartbeat, subscription)
        // sa istim error-om, što stvara beskonačan ciklus upozorenja svakih 15s.
        if (errorCode === 'error.invalid.session.token') {
          this.log('info', 'Session token expired, closing WS to trigger reconnect with fresh tokens');
          // Force the SHARED session to be re-minted on reconnect: the cached tokens are
          // the stale ones Capital.com just rejected, so reusing them would loop forever.
          (this as any).forceSessionRefresh = true;
          // Close the WebSocket — this triggers the 'close' event handler which
          // calls scheduleReconnect() → authenticate() → openWebSocket() with new tokens.
          // We do this in a setImmediate to avoid issues with calling ws.close()
          // from within the message handler (potential race condition with the 'close' event).
          setImmediate(() => {
            try {
              this.ws?.close();
            } catch (e) {
              // Ignore — if close throws, the error handler will catch it
            }
          });
        } else {
          this.log('error', 'WS error: ' + errorCode);
        }
        if (this.pendingReject) {
          this.pendingReject(new Error('WS error: ' + (msg.payload?.errorCode || 'unknown')));
          this.pendingResolve = null;
          this.pendingReject = null;
        }
        return;
      }

      this.log('debug', 'Unknown WS message: ' + JSON.stringify(msg).substring(0, 200));

      // DIAGNOSTIC: surface unexpected frames at INFO level (debug is hidden in prod),
      // rate-limited per destination — if we see frames here but no `quote`, the feed
      // protocol changed and the tick handler needs updating.
      const destKey = destination || '(no destination)';
      const seen = (this.unknownFrames.get(destKey) || 0) + 1;
      this.unknownFrames.set(destKey, seen);
      if (seen <= 3 || seen % 100 === 0) {
        this.log('info',
          `🔎 Unhandled WS frame #${seen} destination="${destKey}" status="${status}" ` +
          `body=${JSON.stringify(msg).substring(0, 300)}`
        );
      }
    } catch (err: any) {
      this.log('warn', 'Failed to parse WS message: ' + err.message);
    }
  }

  private handleSubscriptionConfirmed(msg: any): void {
    this.log('info', 'Subscription confirmed: ' + JSON.stringify(msg.payload?.subscriptions || {}));
    this.wsAuthenticated = true;

    // Resolve remaining pending messages (none expected at this point, but safe)
    for (const msgStr of this.pendingMessages) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(msgStr);
      }
    }
    this.pendingMessages = [];
  }

  /**
   * Handle quote (price tick) updates.
   * Format: { "status": "OK", "destination": "quote", "payload": { "epic": "...", "bid": ..., "ofr": ..., "timestamp": ... } }
   *
   * Spread Circuit Breaker integracija:
   *   Pre nego što tick stigne do PriceEngine-a, proveravamo da li je spread
   *   abnormalan (news event). Ako jeste, tick se tiho ispušta — nikad ne stiže
   *   do processTick(), Phase 1-4, LLM-a ili trade execution-a.
   */
  private handlePriceUpdateMessage(msg: any): void {
    const payload = msg.payload || {};
    const epic = payload.epic || '';

    if (!epic) return;

    this.stats.totalTicksReceived++;
    this.stats.lastTickTime = Date.now();

    const bid = payload.bid;
    const offer = payload.ofr ?? payload.offer ?? payload.ask;

    if (bid === undefined || bid === null || offer === undefined || offer === null) {
      this.log('warn', 'Price update for ' + epic + ' missing bid/offer');
      return;
    }

    // ================================================
    // SPREAD CIRCUIT BREAKER — prva linija odbrane
    // ================================================
    // Ažuriramo breaker sa svakim tick-om. Ako je breaker aktivan,
    // ovaj tick se tiho ispušta — nikad ne stiže do PriceEngine-a.
    if (this.circuitBreaker) {
      const status = this.circuitBreaker.update(epic, bid, offer);

      if (status.isBroken) {
        // Loguj samo jednom u 5 sekundi da ne zatrpamo log
        const lastLog = this.lastBrokenLogged.get(epic) || 0;
        if (Date.now() - lastLog > 5000) {
          this.log('warn',
            `🔒 SpreadBreaker ACTIVE for ${epic}: ` +
            `spread=${status.currentSpread.toFixed(5)} ` +
            `baseline=${status.baselineSpread.toFixed(5)} ` +
            `(${status.ratio.toFixed(1)}×). Tick DROPPED. ` +
            `Auto-reset in ${Math.max(1, Math.round((status.autoResetAt - Date.now()) / 60000))}min`
          );
          this.lastBrokenLogged.set(epic, Date.now());
        }

        // Tick se tiho ispušta — ne šaljemo ga dalje
        return;
      }
    }
    // ================================================
    // KRAJ CIRCUIT BREAKER
    // ================================================

    const timestamp = payload.timestamp || Date.now();

    const tick: PriceTick = {
      epic,
      bid,
      ask: offer,
      mid: (bid + offer) / 2,
      timestamp: typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime(),
    };

    this.log('debug', epic + ': bid=' + bid + ' ask=' + offer + ' mid=' + tick.mid);

    // NE pozivamo candleManager ovde — onTick callback (→ price-engine.processTick)
    // već poziva candleManager.processTick sa tačnim zone.timeframe-om.
    // Duplo pozivanje uzrokuje duple logove na frontendu.
    // CandleBuilderManager se i dalje puni kroz PriceEngine.processTick().

    // Call the onTick callback
    if (this.config.onTick) {
      this.config.onTick(tick).catch((err: any) => {
        this.log('error', 'onTick callback failed: ' + err.message);
      });
    }

    // Pozovi dodatne tick listener-e (npr. Auto-Trader)
    for (const listener of this.extraTickListeners) {
      listener(tick).catch((err: any) => {
        this.log('error', 'extra tick listener failed: ' + err.message);
      });
    }
  }

  /**
   * Handle OHLC (candlestick) updates.
   * Format: { "status": "OK", "destination": "ohlc.event", "payload": { "epic": "...", "resolution": "MINUTE", ... } }
   */
  private handleOhlcUpdate(msg: any): void {
    const payload = msg.payload || {};
    // OHLC events could be used for candle builder in the future
    this.log('debug', 'OHLC update for ' + (payload.epic || '') + ': ' + JSON.stringify(payload));
  }

  // ================================================
  // RECONNECT LOGIKA
  // ================================================

  private scheduleReconnect(): void {
    if (this.reconnectTimer) {
      this.log('debug', 'Already have a reconnect scheduled, skipping');
      return;
    }

    if (this.reconnectAttempts >= this.MAX_RECONNECT_ATTEMPTS) {
      this.log('error', 'Max reconnection attempts (' + this.MAX_RECONNECT_ATTEMPTS + ') reached. Giving up.');
      return;
    }

    const delay = Math.min(
      this.RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts),
      this.RECONNECT_MAX_DELAY_MS
    );

    this.reconnectAttempts++;
    this.stats.totalReconnects++;

    this.log('info', 'Reconnecting in ' + (delay/1000) + 's (attempt ' + this.reconnectAttempts + '/' + this.MAX_RECONNECT_ATTEMPTS + ')...');

    this.reconnectTimer = setTimeout(async () => {
      try {
        // Always re-authenticate before reconnecting — Capital.com invalidates
        // session tokens when a WebSocket connection is closed abnormally (code 1006).
        // Using stale tokens results in "error.invalid.session.token".
        // Rate limiting is handled by Capital.com's REST API which allows ~3 req/s,
        // so occasional re-auth on reconnect is safe.
        this.reconnectTimer = null;
        this.log('info', 'Re-authenticating before reconnect...');
        await this.authenticate();
        await this.openWebSocket();
        this.isActive = true;
        this.stats.connected = true;
        this.log('info', 'Reconnected successfully');
        // Reset reconnect attempts only after connection stays stable for 5 seconds
        // Prevents rapid infinite loop when connection keeps dropping
        setTimeout(() => {
          if (this.isActive) {
            this.reconnectAttempts = 0;
            this.log('info', 'Connection stable (5s), reconnect counter reset');
          }
        }, 5000);
      } catch (err: any) {
        this.log('error', 'Reconnect failed: ' + err.message);
        this.reconnectTimer = null;
        this.scheduleReconnect();
      }
    }, delay);
  }

  // ================================================
  // POMOĆNE FUNKCIJE
  // ================================================

  private log(level: string, message: string): void {
    if (this.config.onLog) {
      this.config.onLog(level, message);
    } else {
      const prefix = '[CapitalStream]';
      switch (level) {
        case 'error': console.error(prefix + ' ' + message); break;
        case 'warn':  console.warn(prefix + ' ' + message); break;
        case 'info':  console.log(prefix + ' ' + message); break;
        case 'debug':
          if (process.env.NODE_ENV === 'development') {
            console.log(prefix + ' ' + message);
          }
          break;
      }
    }
  }
}

// ================================================
// INSTANCE MANAGEMENT
// ================================================
//
// Capital.com's websocket carries ONE environment per connection. A single feed
// therefore cannot serve both the demo and the real account — whichever env the feed
// is NOT on gets no realtime ticks and falls back to slow REST polling. To give the
// real account the SAME realtime behaviour as demo, we run one stream PER
// environment and route each EPIC's subscription to the stream of its account.

let streamInstances: Map<'demo' | 'real', CapitalStream> = new Map();
/** The env of the most recently created stream — used by the no-arg getter. */
let primaryEnv: 'demo' | 'real' | null = null;
/**
 * The PriceEngine tick callback captured at first init. Kept so a later
 * `reconfigureCapitalStream()` (env switch) can rebuild the feed WITHOUT losing the
 * PriceEngine feed — passing `undefined` here used to create a stream that no longer
 * delivered ticks to the Price Engine.
 */
let storedOnTick: ((tick: PriceTick) => Promise<void>) | undefined;

export async function initializeCapitalStream(
  strapi: any,
  onTick?: (tick: PriceTick) => Promise<void>
): Promise<CapitalStream | null> {
  if (onTick) storedOnTick = onTick;
  const effectiveOnTick = onTick || storedOnTick;
  try {
    const ownerEmail = process.env.JOURNAL_USER_EMAIL;
    if (!ownerEmail) {
      strapi.log.warn('[CapitalStream] JOURNAL_USER_EMAIL not set, cannot initialize');
      return null;
    }

    const { decrypt } = await import('../utils/encryption.js');

    const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { email: ownerEmail },
    });

    if (!ownerUser) {
      strapi.log.warn('[CapitalStream] Owner user not found, cannot initialize');
      return null;
    }

    const apiKey = ownerUser.api_key ? decrypt(ownerUser.api_key) : process.env.CAPITAL_API_KEY;
    const identifier = ownerUser.api_identifier ? decrypt(ownerUser.api_identifier) : process.env.CAPITAL_API_IDENTIFIER;
    const password = ownerUser.api_password ? decrypt(ownerUser.api_password) : process.env.CAPITAL_API_PASSWORD;

    if (!apiKey || !identifier || !password) {
      strapi.log.warn('[CapitalStream] Missing Capital.com credentials for owner');
      return null;
    }

    // Capital.com allows only ONE active session per API key. Running a websocket
    // per environment means TWO `POST /session` calls with the same key, and the
    // second one INVALIDATES the first — after which BOTH feeds stop delivering
    // ticks (subscriptions still answer "PROCESSED", but no `quote` frames arrive,
    // so the engines look dead: no ticks, no logs). We therefore keep a SINGLE
    // websocket, pinned to the ACTIVE trading environment.
    const activeEnv = await resolveActiveEnvironment(strapi, ownerUser);
    strapi.log.info(`[CapitalStream] Active trading environment for realtime WS: ${activeEnv}`);

    const onLog = (level: string, msg: string) => {
      const prefix = '[CapitalStream]';
      switch (level) {
        case 'error': strapi.log.error(prefix + ' ' + msg); break;
        case 'warn':  strapi.log.warn(prefix + ' ' + msg); break;
        case 'info':  strapi.log.info(prefix + ' ' + msg); break;
        case 'debug': strapi.log.debug(prefix + ' ' + msg); break;
      }
    };

    let first: CapitalStream | null = null;
    // Drop any stream pinned to a DIFFERENT environment: keeping it alive would
    // hold a competing session and kill our ticks (see note above).
    for (const [env, existing] of Array.from(streamInstances.entries())) {
      if (env !== activeEnv) {
        try { existing.disconnect(); } catch {}
        streamInstances.delete(env);
      }
    }

    if (!streamInstances.has(activeEnv)) {
      try {
        const stream = new CapitalStream({
          environment: activeEnv, apiKey, identifier, password,
          strapi, userId: (ownerUser as any)?.id,
          onTick: effectiveOnTick, onLog,
        });
        // Re-attach Auto-Trader / Trade Manager listeners. Without this a rebuilt
        // stream (demo ⇄ real switch) delivered ticks ONLY to the Price Engine and
        // both engines silently stopped: no price checks, no heartbeat, no logs.
        const attached = stream.attachPersistentListeners();
        await stream.connect();
        streamInstances.set(activeEnv, stream);
        first = stream;
        strapi.log.info(
          `[CapitalStream] ✅ ${activeEnv.toUpperCase()} websocket ready ` +
          `(${attached} extra tick listener${attached === 1 ? '' : 's'} re-attached).`
        );
      } catch (envErr: any) {
        strapi.log.warn(`[CapitalStream] Could not start ${activeEnv} stream: ${envErr.message}`);
      }
    } else {
      first = streamInstances.get(activeEnv) || null;
    }

    primaryEnv = activeEnv;
    (strapi as any).capitalStreams = streamInstances;
    (strapi as any).capitalStream = first || streamInstances.values().next().value || null;

    return first || streamInstances.values().next().value || null;
  } catch (err: any) {
    strapi.log.warn('[CapitalStream] Could not initialize: ' + err.message + '. Falling back to REST polling.');
    return null;
  }
}

/**
 * Re-point the single websocket feed at a (possibly new) trading environment.
 * Called when the user switches demo/real so the feed follows the account they
 * now trade on. No-op when the feed is already on the wanted environment.
 */
export async function reconfigureCapitalStream(
  strapi: any,
  onTick?: (tick: PriceTick) => Promise<void>
): Promise<CapitalStream | null> {
  const ownerEmail = process.env.JOURNAL_USER_EMAIL;
  if (!ownerEmail) return getCapitalStream();
  const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { email: ownerEmail },
  }).catch(() => null);
  const wanted = await resolveActiveEnvironment(strapi, ownerUser);
  if (primaryEnv === wanted && streamInstances.has(wanted)) {
    return streamInstances.get(wanted) || null;
  }
  strapi.log.info(`[CapitalStream] 🔁 Environment switched to ${wanted.toUpperCase()} — rebuilding realtime feed.`);
  return initializeCapitalStream(strapi, onTick);
}


/**
 * Resolve the SINGLE environment the realtime websocket should serve. Capital.com
 * permits one active session per API key, so we cannot feed demo and real at once;
 * we pin the feed to the account the user actually trades on (`ai_trader_environment`
 * from Trading Settings, falling back to `account_type`). Switching env rebuilds the
 * feed via `reconfigureCapitalStream()`.
 */
async function resolveActiveEnvironment(
  strapi: any,
  ownerUser: any
): Promise<'demo' | 'real'> {
  return resolveActiveEnvironmentForTest(ownerUser);
}

/**
 * Pure env-resolution used by `resolveActiveEnvironment()` (exposed for tests).
 * The realtime feed serves exactly ONE environment: `ai_trader_environment` (Trading
 * Settings) wins, `account_type` is only a legacy fallback, default is demo.
 */
export function resolveActiveEnvironmentForTest(
  ownerUser: any
): 'demo' | 'real' {
  // Single source of truth — same helper the engines use to pick the trading account.
  try {
    const { resolveTradingEnvironment } = require('./trading-environment');
    if (ownerUser) return resolveTradingEnvironment(ownerUser);
  } catch {
    // best-effort — fall through to the inline resolution below
  }

  const raw = (ownerUser as any)?.ai_trader_environment;
  if (raw === 'real' || raw === 'demo') return raw;
  return (ownerUser as any)?.account_type === 'real' ? 'real' : 'demo';
}


/**
 * Get the stream for a SPECIFIC environment. Because Capital.com permits only one
 * session per API key we run a SINGLE stream on the active environment, so this
 * returns a stream only when `environment` matches the active one — callers should
 * fall back to REST for any other env (there is no realtime feed there by design).
 */
export function getCapitalStreamForEnvironment(environment: 'demo' | 'real'): CapitalStream | null {
  return streamInstances.get(environment) || null;
}

/** All live streams — at most one, pinned to the active environment. */
export function getCapitalStreams(): CapitalStream[] {
  return Array.from(streamInstances.values());
}

/**
 * Backward-compatible no-arg getter: returns the primary stream. Prefer
 * `getCapitalStreamForEnvironment()` where the account environment is known.
 */
export function getCapitalStream(): CapitalStream | null {
  if (primaryEnv && streamInstances.has(primaryEnv)) return streamInstances.get(primaryEnv)!;
  const first = streamInstances.values().next();
  return first.done ? null : first.value;
}

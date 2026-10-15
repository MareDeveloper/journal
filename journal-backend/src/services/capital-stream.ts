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
  onTick?: (tick: PriceTick) => Promise<void>;
  onLog?: (level: string, message: string) => void;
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
    this.extraTickListeners.push(listener);
    this.log('info', `Extra tick listener added (total: ${this.extraTickListeners.length})`);

    // Vrati funkciju za uklanjanje
    return () => {
      const index = this.extraTickListeners.indexOf(listener);
      if (index !== -1) {
        this.extraTickListeners.splice(index, 1);
        this.log('info', `Extra tick listener removed (total: ${this.extraTickListeners.length})`);
      }
    };
  }

  // ================================================
  // AUTHENTIKACIJA (REST)
  // ================================================

  private async authenticate(): Promise<void> {
    const { environment, apiKey, identifier, password } = this.config;

    const baseUrl = environment === 'demo'
      ? 'https://demo-api-capital.backend-capital.com'
      : 'https://api-capital.backend-capital.com';

    this.log('info', 'Authenticating on ' + environment + ' environment...');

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
    }, 15 * 1000);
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

let streamInstance: CapitalStream | null = null;

export async function initializeCapitalStream(
  strapi: any,
  onTick?: (tick: PriceTick) => Promise<void>
): Promise<CapitalStream | null> {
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

    const environment = (ownerUser.account_type || 'demo') as 'demo' | 'real';

    const stream = new CapitalStream({
      environment,
      apiKey,
      identifier,
      password,
      onTick,
      onLog: (level, msg) => {
        const prefix = '[CapitalStream]';
        switch (level) {
          case 'error': strapi.log.error(prefix + ' ' + msg); break;
          case 'warn':  strapi.log.warn(prefix + ' ' + msg); break;
          case 'info':  strapi.log.info(prefix + ' ' + msg); break;
          case 'debug': strapi.log.debug(prefix + ' ' + msg); break;
        }
      },
    });

    await stream.connect();

    streamInstance = stream;
    (strapi as any).capitalStream = stream;

    return stream;
  } catch (err: any) {
    strapi.log.warn('[CapitalStream] Could not initialize: ' + err.message + '. Falling back to REST polling.');
    return null;
  }
}

export function getCapitalStream(): CapitalStream | null {
  return streamInstance;
}

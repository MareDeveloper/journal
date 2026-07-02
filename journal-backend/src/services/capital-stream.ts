/**
 * Capital.com WebSocket Stream Service
 *
 * Omogućava real-time (tick-by-tick) stream cena sa Capital.com preko WebSocket-a.
 * Ovo je zamena za REST polling u Price Engine-u.
 *
 * Kapitalne izmene u odnosu na prvu verziju:
 *   1. WS URL koristi ISTI host kao REST API (demo-api-capital, a ne demo-streaming-capital)
 *   2. Koristi STOMP protokol preko WebSocket-a (ne raw JSON)
 *   3. CST + X-SECURITY-TOKEN se šalju u STOMP CONNECT frame-u (ne u WS HTTP header-ima)
 */

import 'dotenv/config';
import WebSocket from 'ws';
import axios from 'axios';
import { CandleBuilderManager } from './candle-builder';
import { PriceTick } from './price-engine';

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

  /** Da li je STOMP CONNECT frame potvrđen */
  private stompConnected: boolean = false;

  /** Buffer poruka poslatih pre STOMP CONNECTED */
  private pendingMessages: string[] = [];

  /** Statistika */
  private stats = {
    connected: false,
    totalTicksReceived: 0,
    totalReconnects: 0,
    lastConnectionTime: 0,
    lastTickTime: 0,
  };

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
      this.scheduleReconnect();
    }
  }

  disconnect(): void {
    this.log('info', 'Disconnecting Capital.com WebSocket...');
    this.isActive = false;
    this.stats.connected = false;
    this.stompConnected = false;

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
    this.pendingMessages = [];
  }

  subscribe(epic: string): boolean {
    if (this.subscribedEpics.size >= 40) {
      this.log('warn', 'Cannot subscribe to ' + epic + ': max 40 instruments reached');
      return false;
    }
    if (this.subscribedEpics.has(epic)) return true;

    this.subscribedEpics.add(epic);

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (this.stompConnected) {
        this.sendSubscriptionMessage(epic);
      } else {
        const msg = this.buildSubscribeFrame(epic);
        this.pendingMessages.push(msg);
      }
    }

    this.log('info', 'Subscribed to ' + epic + ' (total: ' + this.subscribedEpics.size + ')');
    return true;
  }

  unsubscribe(epic: string): void {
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
      stompConnected: this.stompConnected,
    };
  }

  setCandleManager(manager: CandleBuilderManager): void {
    this.candleManager = manager;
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
  // WEBSOCKET (ISTI host kao REST API)
  // ================================================

  private async openWebSocket(): Promise<void> {
    const { environment } = this.config;

    const wsUrl = environment === 'demo'
      ? 'wss://demo-api-capital.backend-capital.com/'
      : 'wss://api-capital.backend-capital.com/';

    return new Promise((resolve, reject) => {
      try {
        this.stompConnected = false;
        this.ws = new WebSocket(wsUrl);

        const timeoutId = setTimeout(() => {
          reject(new Error('WebSocket connection timeout after 15s'));
          this.ws?.close();
        }, 15000);

        this.ws.on('open', () => {
          clearTimeout(timeoutId);
          this.log('info', 'WebSocket connection opened');

          // Pošalji STOMP CONNECT frame sa auth tokenima
          this.sendConnectFrame();

          resolve();
        });

        this.ws.on('message', (data: WebSocket.Data) => {
          this.handleMessage(data);
        });

        this.ws.on('close', (code: number, reason: Buffer) => {
          this.log('warn', 'WebSocket closed: code=' + code + ' reason=' + (reason?.toString() || 'unknown'));
          this.stats.connected = false;
          this.isActive = false;
          this.stompConnected = false;

          if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
          }
          this.scheduleReconnect();
        });

        this.ws.on('error', (err: Error) => {
          this.log('error', 'WebSocket error: ' + err.message);
        });

      } catch (err: any) {
        reject(new Error('WebSocket creation failed: ' + err.message));
      }
    });
  }

  // ================================================
  // STOMP PROTOKOL
  // ================================================

  /**
   * Pošalji STOMP CONNECT frame.
   * Capital.com zahteva CST i X-SECURITY-TOKEN unutar STOMP frame-a.
   */
  private sendConnectFrame(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const host = this.config.environment === 'demo'
      ? 'demo-api-capital.backend-capital.com'
      : 'api-capital.backend-capital.com';

    const stompConnect = [
      'CONNECT',
      'accept-version:1.2',
      'host:' + host,
      'cst:' + this.cst,
      'security-token:' + this.securityToken,
      '',
      '\x00',
    ].join('\n');

    this.ws.send(stompConnect);
    this.log('info', 'STOMP CONNECT frame sent');
  }

  private buildSubscribeFrame(epic: string): string {
    return [
      'SUBSCRIBE',
      'id:sub-' + epic,
      'destination:/price/' + epic,
      '',
      '\x00',
    ].join('\n');
  }

  private sendSubscriptionMessage(epic: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(this.buildSubscribeFrame(epic));
  }

  private sendUnsubscriptionMessage(epic: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const stompUnsubscribe = [
      'UNSUBSCRIBE',
      'id:sub-' + epic,
      '',
      '\x00',
    ].join('\n');

    this.ws.send(stompUnsubscribe);
  }

  /**
   * Heartbeat - STOMP standard (šaljemo newline svakih 8 minuta).
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, 8 * 60 * 1000);
  }

  private sendHeartbeat(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send('\n');
      this.log('debug', 'Heartbeat sent');
    } catch (err: any) {
      this.log('warn', 'Heartbeat failed: ' + err.message);
    }
  }

  // ================================================
  // OBRADA DOLAZEĆIH STOMP FRAME-OVA
  // ================================================

  private handleMessage(data: WebSocket.Data): void {
    try {
      const text = data.toString();

      // STOMP frame-ovi su null-terminated
      const frames = text.split('\x00').filter(f => f.trim().length > 0);

      for (const frameText of frames) {
        this.processStompFrame(frameText);
      }
    } catch (err: any) {
      this.log('warn', 'Failed to parse WS message: ' + err.message);
    }
  }

  private processStompFrame(frameText: string): void {
    const lines = frameText.split('\n');
    const command = lines[0].trim();

    if (!command) {
      this.log('debug', 'STOMP heartbeat received');
      return;
    }

    // Parsiraj headere
    const headers: Record<string, string> = {};
    let bodyStartIndex = -1;

    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '') {
        bodyStartIndex = i + 1;
        break;
      }
      const colonIdx = lines[i].indexOf(':');
      if (colonIdx > 0) {
        headers[lines[i].substring(0, colonIdx).trim().toLowerCase()] =
          lines[i].substring(colonIdx + 1).trim();
      }
    }

    // Body
    let body: any = null;
    if (bodyStartIndex > 0 && bodyStartIndex < lines.length) {
      const bodyText = lines.slice(bodyStartIndex).join('\n').trim();
      if (bodyText) {
        try { body = JSON.parse(bodyText); } catch { body = bodyText; }
      }
    }

    this.log('debug', 'STOMP frame: ' + command + ' destination=' + (headers['destination'] || 'N/A'));

    switch (command) {
      case 'CONNECTED':
        this.handleStompConnected();
        break;

      case 'MESSAGE':
        this.handleStompMessage(headers, body);
        break;

      case 'RECEIPT':
        break;

      case 'ERROR':
        this.log('error', 'STOMP ERROR: ' + (headers['message'] || JSON.stringify(body)));
        break;

      default:
        this.log('debug', 'Unknown STOMP command: ' + command);
        break;
    }
  }

  private handleStompConnected(): void {
    this.log('info', 'STOMP CONNECTED received - authentication successful');
    this.stompConnected = true;

    // Pošalji pending subscribe poruke
    for (const msg of this.pendingMessages) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(msg);
      }
    }
    this.pendingMessages = [];

    // Subscribe-uj sve EPIC-ove
    this.subscribedEpics.forEach(epic => {
      this.sendSubscriptionMessage(epic);
    });

    this.startHeartbeat();
  }

  private handleStompMessage(headers: Record<string, string>, body: any): void {
    const destination = headers['destination'] || '';

    if (destination.startsWith('/price/')) {
      const epic = destination.replace('/price/', '');
      this.handlePriceUpdate(epic, body);
    }
  }

  /**
   * Obradi price update.
   * Capital.com STOMP price format (body): { bid, offer, high, low, change, changePct, timestamp }
   */
  private handlePriceUpdate(epic: string, payload: any): void {
    this.stats.totalTicksReceived++;
    this.stats.lastTickTime = Date.now();

    if (!payload) return;

    const bid = payload.bid ?? payload.Bid;
    const offer = payload.offer ?? payload.Offer ?? payload.ask;
    const timestamp = payload.timestamp || payload.Timestamp || Date.now();

    if (bid === undefined || bid === null || offer === undefined || offer === null) {
      this.log('warn', 'Price update for ' + epic + ' missing bid/offer');
      return;
    }

    const tick: PriceTick = {
      epic,
      bid,
      ask: offer,
      mid: (bid + offer) / 2,
      timestamp: typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime(),
    };

    this.log('debug', epic + ': bid=' + bid + ' ask=' + offer + ' mid=' + tick.mid);

    // Prosledi tick CandleBuilderManager-u
    if (this.candleManager) {
      const timeframes = ['1m', '5m', '15m', '1H', '4H'];
      for (const tf of timeframes) {
        try {
          this.candleManager.processTick(epic, bid, offer, tick.timestamp, tf);
        } catch {}
      }
    }

    // Pozovi callback
    if (this.config.onTick) {
      this.config.onTick(tick).catch((err: any) => {
        this.log('error', 'onTick callback failed: ' + err.message);
      });
    }
  }

  // ================================================
  // RECONNECT LOGIKA
  // ================================================

  private scheduleReconnect(): void {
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
        await this.authenticate();
        await this.openWebSocket();
        this.isActive = true;
        this.stats.connected = true;
        this.reconnectAttempts = 0;
        this.log('info', 'Reconnected successfully');
      } catch (err: any) {
        this.log('error', 'Reconnect failed: ' + err.message);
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

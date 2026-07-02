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

  constructor(private authService: AuthService) {
    console.log('[Socket] 🔍 SocketService constructor called, isLoggedIn:', this.authService.isLoggedIn());
    this.tryConnect();
  }

  ngOnDestroy(): void {
    this.disconnect();
    this.tradeAlertSubject.complete();
    this.tradeExecutedSubject.complete();
  }

  /**
   * Pokušaj konekciju — dohvati korisnika pa se poveži.
   */
  private tryConnect(): void {
    console.log('[Socket] 🔍 tryConnect called, isLoggedIn:', this.authService.isLoggedIn());
    if (!this.authService.isLoggedIn()) {
      console.log('[Socket] ⏳ User not logged in yet, will retry in 2s...');
      setTimeout(() => this.tryConnect(), 2000);
      return;
    }

    console.log('[Socket] 🔍 Fetching current user...');
    this.authService.getCurrentUser().subscribe({
      next: (user: any) => {
        console.log('[Socket] 🔍 Current user received:', user?.id || user?.documentId);
        const id = user?.id || user?.documentId;
        if (id) {
          this.userId = typeof id === 'number' ? id : parseInt(id, 10);
          console.log('[Socket] 🔍 User ID resolved to:', this.userId);
          this.connect();
        } else {
          console.log('[Socket] ⏳ No user ID found, will retry in 3s...');
          setTimeout(() => this.tryConnect(), 3000);
        }
      },
      error: (err: any) => {
        console.warn('[Socket] ⚠️ Failed to get current user:', err?.message || err);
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

    console.log('[Socket] 🔌 Attempting to connect to:', apiUrl);

    try {
      this.socket = io(apiUrl, {
        transports: ['polling'], // Samo polling - izbegava CSP blokiranje WebSocket-a
        withCredentials: true,
        autoConnect: true,
      });

      this.socket.on('connect', () => {
        this.isConnecting = false;
        console.log('[Socket] ✅ Connected with ID:', this.socket?.id);

        if (this.userId) {
          this.socket?.emit('join-user', this.userId);
          console.log(`[Socket] Joined room user:${this.userId}`);
        }
      });

      this.socket.on('disconnect', (reason: string) => {
        this.isConnecting = false;
        console.log('[Socket] ❌ Disconnected:', reason);
      });

      this.socket.on('connect_error', (err: any) => {
        this.isConnecting = false;
        console.warn('[Socket] ⚠️ Connection error:', err.message);
      });

      this.socket.on('trade:alert', (data: TradeAlertEvent) => {
        console.log('[Socket] 📩 trade:alert received:', data);
        this.tradeAlertSubject.next(data);
      });

      this.socket.on('trade:executed', (data: TradeAlertEvent) => {
        console.log('[Socket] 📩 trade:executed received:', data);
        this.tradeExecutedSubject.next(data);
      });

    } catch (err: any) {
      this.isConnecting = false;
      console.warn('[Socket] Failed to connect:', err.message);
    }
  }

  /**
   * Prekini konekciju.
   */
  private disconnect(): void {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
      console.log('[Socket] Disconnected');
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
}

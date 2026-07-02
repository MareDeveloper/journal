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
        transports: ['polling'],
        withCredentials: true,
        autoConnect: true,
      });

      this.socket.on('connect', () => {
        this.isConnecting = false;

        if (this.userId) {
          this.socket?.emit('join-user', this.userId);
        }
      });

      this.socket.on('disconnect', (reason: string) => {
        this.isConnecting = false;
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
}

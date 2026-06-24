import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, BehaviorSubject, interval, Subject } from 'rxjs';
import { switchMap, tap, startWith, catchError, filter, map } from 'rxjs/operators';
import { environment } from '../../../environments/environment';

export interface MonitorSettings {
  enabled: boolean;
  interval: number;
  pairs: string[];
  timeframe: string;
  soundEnabled: boolean;
  onlyApproved: boolean;
}

export interface MonitorAlert {
  id: number;
  pair: string;
  direction: 'BUY' | 'SELL';
  entryZone: string;
  stopLoss: string;
  takeProfit: string;
  confidence: number;
  reasoning: string;
  type: string;
  timeframe: string;
  status: 'pending_review' | 'executed' | 'dismissed' | 'expired';
  createdAt: string;
}

export interface AlertsResponse {
  pending: MonitorAlert[];
  history: MonitorAlert[];
  unreadCount: number;
}

@Injectable({
  providedIn: 'root',
})
export class AiMonitorService {
  private apiUrl = environment.apiUrl;

  private unreadCountSource = new BehaviorSubject<number>(0);
  unreadCount$ = this.unreadCountSource.asObservable();

  private pendingAlertsSource = new BehaviorSubject<MonitorAlert[]>([]);
  pendingAlerts$ = this.pendingAlertsSource.asObservable();

  private soundEnabled = true;
  private lastAlertCount = 0;

  constructor(private http: HttpClient) {
    this.loadSettings();
  }

  private loadSettings() {
    this.getSettings().subscribe({
      next: (res) => {
        this.soundEnabled = res.data.soundEnabled;
        if (res.data.enabled) {
          this.startPolling(res.data.interval);
        }
      },
    });
  }

  private pollingSubscription: any = null;

  startPolling(minutes: number) {
    this.stopPolling();
    const ms = minutes * 60 * 1000;
    this.pollingSubscription = interval(ms)
      .pipe(startWith(0), switchMap(() => this.getAlerts()))
      .subscribe((res) => {
        const data = res.data;
        this.unreadCountSource.next(data.unreadCount);
        this.pendingAlertsSource.next(data.pending);

        // Play sound if new alerts arrived
        if (data.pending.length > this.lastAlertCount && this.soundEnabled) {
          this.playNotificationSound();
        }
        this.lastAlertCount = data.pending.length;
      });
  }

  stopPolling() {
    if (this.pollingSubscription) {
      this.pollingSubscription.unsubscribe();
      this.pollingSubscription = null;
    }
  }

  private playNotificationSound() {
    try {
      const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const oscillator = audioCtx.createOscillator();
      const gainNode = audioCtx.createGain();
      oscillator.connect(gainNode);
      gainNode.connect(audioCtx.destination);
      oscillator.frequency.value = 800;
      oscillator.type = 'sine';
      gainNode.gain.setValueAtTime(0.3, audioCtx.currentTime);
      gainNode.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.5);
      oscillator.start(audioCtx.currentTime);
      oscillator.stop(audioCtx.currentTime + 0.5);
    } catch {
      // Audio not supported
    }
  }

  getSettings(): Observable<{ data: MonitorSettings }> {
    return this.http.get<{ data: MonitorSettings }>(`${this.apiUrl}/ai-monitor/settings`);
  }

  updateSettings(settings: Partial<MonitorSettings>): Observable<{ ok: boolean; message: string }> {
    if (settings.interval) this.startPolling(settings.interval);
    if (settings.soundEnabled !== undefined) this.soundEnabled = settings.soundEnabled;
    if (settings.enabled === false) this.stopPolling();
    return this.http.put<{ ok: boolean; message: string }>(`${this.apiUrl}/ai-monitor/settings`, settings);
  }

  getAlerts(): Observable<{ data: AlertsResponse }> {
    return this.http.get<{ data: AlertsResponse }>(`${this.apiUrl}/ai-monitor/alerts`);
  }

  updateAlert(id: number, action: 'dismiss' | 'expire'): Observable<{ ok: boolean; message: string }> {
    return this.http.post<{ ok: boolean; message: string }>(`${this.apiUrl}/ai-monitor/alerts/${id}`, { action });
  }

  triggerCheck(): Observable<{ ok: boolean; message: string; alerts?: MonitorAlert[] }> {
    return this.http.post<{ ok: boolean; message: string; alerts?: MonitorAlert[] }>(
      `${this.apiUrl}/ai-monitor/check`,
      {}
    );
  }

  refreshAlerts() {
    this.getAlerts().subscribe((res) => {
      const data = res.data;
      this.unreadCountSource.next(data.unreadCount);
      this.pendingAlertsSource.next(data.pending);
    });
  }
}

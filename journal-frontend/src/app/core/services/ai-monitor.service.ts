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
  autoExecute: boolean;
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
  suggestedSize?: number;
  riskAmount?: number;
  accountBalance?: number;
  riskPercent?: number;
  /** True when the trade was auto-executed by the Price Engine — notification is informational only */
  isAutoExecuted?: boolean;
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
          this.startPolling(); // Always poll at a fixed interval, independent of the cron interval
        } else {
          this.stopPolling();
        }
      },
    });
  }

  private pollingSubscription: any = null;

  private prepareSoundEnabled = false;

  /**
   * Start polling for new alerts every 30 seconds.
   * This is independent of the backend cron interval — we poll frequently
   * so the user sees new alerts as soon as the cron creates them.
   */
  startPolling() {
    this.stopPolling();
    this.prepareSoundEnabled = false; // Don't play sound on first load
    this.pollingSubscription = interval(30_000) // Every 30 seconds
      .pipe(startWith(0), switchMap(() => this.getAlerts()))
      .subscribe((res) => {
        const data = res.data;
        this.unreadCountSource.next(data.unreadCount);

        // Play sound only if NEW alerts arrived (pending count increased)
        // Skip sound on the very first load to avoid playing for existing alerts
        if (this.prepareSoundEnabled && data.pending.length > this.lastAlertCount && this.soundEnabled) {
          this.playNotificationSound();
        }

        this.lastAlertCount = data.pending.length;
        this.prepareSoundEnabled = true;
        this.pendingAlertsSource.next(data.pending);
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
      // Use AudioContext for a short beep
      const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();

      // Resume if suspended (browser autoplay policy)
      if (audioCtx.state === 'suspended') {
        audioCtx.resume();
      }

      // Create a short double-beep: 800Hz for 100ms, pause 80ms, then 1000Hz for 100ms
      const now = audioCtx.currentTime;

      // First beep — 800Hz, 100ms
      const osc1 = audioCtx.createOscillator();
      const gain1 = audioCtx.createGain();
      osc1.connect(gain1);
      gain1.connect(audioCtx.destination);
      osc1.frequency.value = 800;
      osc1.type = 'sine';
      gain1.gain.setValueAtTime(0.3, now);
      gain1.gain.exponentialRampToValueAtTime(0.01, now + 0.1);
      osc1.start(now);
      osc1.stop(now + 0.1);

      // Second beep — 1000Hz, 100ms (after short pause)
      const osc2 = audioCtx.createOscillator();
      const gain2 = audioCtx.createGain();
      osc2.connect(gain2);
      gain2.connect(audioCtx.destination);
      osc2.frequency.value = 1000;
      osc2.type = 'sine';
      gain2.gain.setValueAtTime(0.3, now + 0.18);
      gain2.gain.exponentialRampToValueAtTime(0.01, now + 0.28);
      osc2.start(now + 0.18);
      osc2.stop(now + 0.28);
    } catch {
      // Audio not supported — silently ignore
    }
  }

  getSettings(): Observable<{ data: MonitorSettings }> {
    return this.http.get<{ data: MonitorSettings }>(`${this.apiUrl}/ai-monitor/settings`);
  }

  updateSettings(settings: Partial<MonitorSettings>): Observable<{ ok: boolean; message: string }> {
    if (settings.soundEnabled !== undefined) this.soundEnabled = settings.soundEnabled;
    if (settings.enabled) {
      this.startPolling();
    } else {
      this.stopPolling();
    }
    return this.http.put<{ ok: boolean; message: string }>(`${this.apiUrl}/ai-monitor/settings`, settings);
  }

  getAlerts(): Observable<{ data: AlertsResponse }> {
    return this.http.get<{ data: AlertsResponse }>(`${this.apiUrl}/ai-monitor/alerts`);
  }

  updateAlert(id: number, action: 'dismiss' | 'expire'): Observable<{ ok: boolean; message: string }> {
    return this.http.post<{ ok: boolean; message: string }>(`${this.apiUrl}/ai-monitor/alerts/${id}`, { action });
  }

  clearAll(): Observable<{ ok: boolean; message: string }> {
    return this.http.post<{ ok: boolean; message: string }>(`${this.apiUrl}/ai-monitor/clear-all`, {});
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

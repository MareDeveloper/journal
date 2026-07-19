import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';
import { MonitorAlert } from './ai-monitor.service';

/**
 * Shared service to pass an AI Monitor alert from the notification bell
 * to the Analytics page for display (non-executable setup view).
 *
 * Unlike AiTraderAlertService, this service is used for users who do NOT
 * have AI Trader access — they see the alert data as a setup evaluation
 * in the Analytics page without execute/dismiss buttons.
 */
@Injectable({
  providedIn: 'root',
})
export class AnalyticsAlertService {
  private pendingAlertSubject = new BehaviorSubject<MonitorAlert | null>(null);
  pendingAlert$: Observable<MonitorAlert | null> = this.pendingAlertSubject.asObservable();

  /**
   * Set the pending alert that the Analytics page should display
   */
  setPendingAlert(alert: MonitorAlert | null) {
    this.pendingAlertSubject.next(alert);
  }

  /**
   * Clear the pending alert (e.g. after it's been consumed)
   */
  clearPendingAlert() {
    this.pendingAlertSubject.next(null);
  }

  /**
   * Get the current pending alert (non-observable, one-shot)
   */
  getCurrentPendingAlert(): MonitorAlert | null {
    return this.pendingAlertSubject.getValue();
  }
}

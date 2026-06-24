import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';
import { MonitorAlert } from './ai-monitor.service';

/**
 * Shared service to pass an AI Monitor alert from the notification bell
 * to the AI Trader page for review and potential execution.
 */
@Injectable({
  providedIn: 'root',
})
export class AiTraderAlertService {
  private pendingAlertSubject = new BehaviorSubject<MonitorAlert | null>(null);
  pendingAlert$: Observable<MonitorAlert | null> = this.pendingAlertSubject.asObservable();

  /**
   * Set the pending alert that the AI Trader page should display
   */
  setPendingAlert(alert: MonitorAlert | null) {
    this.pendingAlertSubject.next(alert);
  }

  /**
   * Clear the pending alert (e.g. after it's been reviewed/dismissed)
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

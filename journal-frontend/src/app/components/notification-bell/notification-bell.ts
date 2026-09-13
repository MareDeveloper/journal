import { Component, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { AiMonitorService, MonitorAlert } from '../../core/services/ai-monitor.service';
import { AiTraderAlertService } from '../../core/services/ai-trader-alert.service';
import { AnalyticsAlertService } from '../../core/services/analytics-alert.service';
import { AuthService } from '../../core/services/auth.service';
import { SocketService } from '../../core/services/socket.service';
import { Subscription } from 'rxjs';

@Component({
  selector: 'notification-bell',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './notification-bell.html',
  styleUrl: './notification-bell.scss',
})
export class NotificationBell implements OnInit, OnDestroy {
  unreadCount = 0;
  pendingAlerts: MonitorAlert[] = [];
  panelOpen = false;
  private subs: Subscription[] = [];

  constructor(
    private monitorService: AiMonitorService,
    private alertService: AiTraderAlertService,
    private analyticsAlertService: AnalyticsAlertService,
    private authService: AuthService,
    private socketService: SocketService,
    private router: Router,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    this.subs.push(
      this.monitorService.unreadCount$.subscribe(count => {
        this.unreadCount = count;
        this.cdr.detectChanges();
      })
    );
    this.subs.push(
      this.monitorService.pendingAlerts$.subscribe(alerts => {
        this.pendingAlerts = alerts;
        this.cdr.detectChanges();
      })
    );

    // Real-time notifikacije preko Socket.io — odmah osveži alert listu
    this.subs.push(
      this.socketService.onTradeAlert().subscribe(() => {
        this.monitorService.refreshAlerts();
      })
    );
    this.subs.push(
      this.socketService.onTradeExecuted().subscribe(() => {
        this.monitorService.refreshAlerts();
      })
    );
    // Takođe reaguj na price-engine logove (phase 1-4)
    this.subs.push(
      this.socketService.onPriceEngineLog().subscribe((log) => {
        // Ako je trade executed, refresh-uj alerts odmah
        if (log.status === 'trade_executed' || log.phase === 'phase4') {
          this.monitorService.refreshAlerts();
        }
      })
    );
  }

  ngOnDestroy() {
    this.subs.forEach(s => s.unsubscribe());
  }

  togglePanel() {
    this.panelOpen = !this.panelOpen;
    if (this.panelOpen) {
      this.monitorService.refreshAlerts();
    }
  }

  /** Unread badge = actionable AI alerts. */
  get totalBadge(): number {
    return this.unreadCount;
  }

  /**
   * Open an alert: route based on user's AI Trader access level.
   *
   * - Users WITH AI Trader access → navigate to /ai-trader with the alert data,
   *   auto-dismiss the notification (current behavior).
   *
   * - Users WITHOUT AI Trader access → navigate to /analytics where they can
   *   see the full setup info as a setup evaluation card, without execute/dismiss
   *   buttons. The alert is NOT auto-dismissed so it persists in the bell until
   *   manually dismissed.
   */
  openAlert(alert: MonitorAlert) {
    this.panelOpen = false;

    if (this.authService.hasAiTraderAccess()) {
      // AI Trader user → existing flow: pass via AiTraderAlertService, auto-dismiss
      this.alertService.setPendingAlert(alert);

      // Automatically dismiss this notification so it disappears from the list
      this.monitorService.updateAlert(alert.id, 'dismiss').subscribe({
        next: () => {
          this.monitorService.refreshAlerts();
        },
      });

    this.router.navigate(['/ai-trader']);
    } else {
      // Non-AI-Trader user → pass to Analytics page, do NOT auto-dismiss
      // (the alert stays in the notification bell until user dismisses it manually)
      this.analyticsAlertService.setPendingAlert(alert);
      this.router.navigate(['/analytics']);
    }
  }

  clearAll() {
    if (this.pendingAlerts.length === 0) return;
    this.monitorService.clearAll().subscribe(() => {
      this.monitorService.refreshAlerts();
    });
  }

  dismiss(event: Event, alert: MonitorAlert) {
    event.stopPropagation();
    this.monitorService.updateAlert(alert.id, 'dismiss').subscribe(() => {
      this.monitorService.refreshAlerts();
    });
  }

  refresh() {
    this.monitorService.refreshAlerts();
  }

  closePanelOnOutsideClick(event: MouseEvent) {
    if (this.panelOpen) {
      this.panelOpen = false;
      this.cdr.detectChanges();
    }
  }
}

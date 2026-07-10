import { Component, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { AiMonitorService, MonitorAlert } from '../../core/services/ai-monitor.service';
import { AiTraderAlertService } from '../../core/services/ai-trader-alert.service';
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

  /** Whether there are any non-auto-executed alerts that can be dismissed */
  get hasDismissableAlerts(): boolean {
    return this.pendingAlerts.some(a => !a.isAutoExecuted);
  }

  /** Count of auto-executed (informational) alerts */
  get autoExecutedCount(): number {
    return this.pendingAlerts.filter(a => a.isAutoExecuted).length;
  }

  constructor(
    private monitorService: AiMonitorService,
    private alertService: AiTraderAlertService,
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

  /**
   * Open an alert: navigate to AI Trader page with the alert data pre-filled
   * and automatically dismiss the notification so it disappears from the list.
   */
  openAlert(alert: MonitorAlert) {
    this.panelOpen = false;

    // Pass the alert data via the shared service
    this.alertService.setPendingAlert(alert);

    // Automatically dismiss this notification so it disappears from the list
    this.monitorService.updateAlert(alert.id, 'dismiss').subscribe({
      next: () => {
    this.monitorService.refreshAlerts();
      },
    });

    // Navigate to AI Trader page
    this.router.navigate(['/ai-trader']);
  }

  dismissAll() {
    if (this.pendingAlerts.length === 0) return;
    // Only dismiss non-auto-executed alerts — auto-executed are informational
    this.pendingAlerts
      .filter(a => !a.isAutoExecuted)
      .forEach(a => {
        this.monitorService.updateAlert(a.id, 'dismiss').subscribe();
      });
    this.monitorService.refreshAlerts();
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


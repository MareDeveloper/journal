import { Component, Input, OnInit, OnDestroy, ChangeDetectorRef, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule, Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Subscription } from 'rxjs';
import { AuthService } from '../../core/services/auth.service';
import { TradeService } from '../../core/services/trade.service';
import { NotificationBell } from '../notification-bell/notification-bell';

@Component({
  selector: 'navbar',
  standalone: true,
  imports: [CommonModule, RouterModule, FormsModule, NotificationBell],
  templateUrl: './navbar.html',
  styleUrl: './navbar.scss',
})
export class Navbar implements OnInit, OnDestroy {
  @Input() title: string = '';
  mobileMenuOpen = false;
  isOwner: boolean = false;
  showAiTraderLink: boolean = false;
  showAutoTraderLink: boolean = false;
  // showLearningLink uklonjen — Playbook/Backtest (Learning Engine) je iskljucen.
  // Kod za ukljucivanje linkova ostaje zakomentarisan ispod u ngOnInit.
  account_type: string = 'all';
  accountTypes: { value: string; label: string }[] = [
    { value: 'all', label: 'All Accounts' },
    { value: 'demo', label: 'Demo' },
    { value: 'real', label: 'Real' }
  ];

  private accountTypeSubscription?: Subscription;

  constructor(
    private authService: AuthService, 
    private tradeService: TradeService, 
    private router: Router,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    this.isOwner = this.authService.isOwner();
    this.showAiTraderLink = this.authService.hasAiTraderAccess();
    this.showAutoTraderLink = this.authService.hasAutoTradeAccess();
    // Learning Engine link je iskljucen. Ranije: showLearningLink =
    // isOwner() || hasLearningAccess(). Za ponovno ukljucivanje, dodati
    // property nazad i linkove u navbar.html.
    // this.showLearningLink = this.authService.isOwner() || this.authService.hasLearningAccess();

    // Listen for AI Trader access changes
    this.authService.aiTraderAccess$.subscribe(
      (hasAccess) => {
        this.showAiTraderLink = hasAccess;
        this.cdr.detectChanges();
      }
    );

    // Listen for Auto-Trade access changes
    this.authService.autoTradeAccess$.subscribe(
      (hasAccess) => {
        this.showAutoTraderLink = hasAccess;
        this.cdr.detectChanges();
      }
    );

    // Learning Access changes subscription uklonjen (Learning Engine iskljucen).
    /*
    this.authService.learningAccess$.subscribe(
      (hasAccess) => {
        this.showLearningLink = this.authService.isOwner() || hasAccess;
        this.cdr.detectChanges();
      }
    );
    */

    // Listen for account_type changes
    this.accountTypeSubscription = this.authService.accountType$.subscribe(
      (accountType) => {
        this.account_type = accountType;
        this.cdr.detectChanges();
      }
    );
  }

  ngOnDestroy() {
    if (this.accountTypeSubscription) {
      this.accountTypeSubscription.unsubscribe();
    }
  }

  openMenu() {
    this.mobileMenuOpen = true;
  }

  onAccountTypeChange() {
    // AuthService će optimistički ažurirati BehaviorSubject odmah,
    // pa će ostale komponente (uključujući dashboard) biti odmah obaveštene
    this.authService.updateProfile({ account_type: this.account_type }).subscribe({
      next: () => {
        // Nema potrebe za reload-om cele stranice — BehaviorSubject
        // će već emitovati novu vrednost svim subscriberima.
      },
      error: (error) => {
      }
    });
  }

  logout() {
    this.accountTypeSubscription?.unsubscribe();
    this.authService.logout();
  }

}


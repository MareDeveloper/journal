import { Component, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Subscription } from 'rxjs';
import { Navbar } from '../navbar/navbar';
import { SocketService } from '../../core/services/socket.service';
import { TradingPlanService, Strategy } from '../../core/services/trading-plan.service';
import {
  PlaybookService,
  BacktestStats,
  BacktestResult,
  BacktestStatusEvent,
  BacktestSignal,
} from '../../core/services/playbook.service';

@Component({
  selector: 'app-backtest',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar, FormsModule],
  templateUrl: './backtest.html',
  styleUrl: './backtest.scss',
})
export class Backtest implements OnInit, OnDestroy {
  Math = Math;

  // ===== Form state =====
  /** User's monitored pairs (max 2) from Settings */
  monitoredPairs: string[] = [];
  /** Active strategies from the user's trading plan (Discipline page) */
  strategies: Strategy[] = [];
  selectedPair: string = '';
  selectedStrategyId: string = '';
  selectedTimeframe: string = '4H';

  timeframeOptions = ['5m', '15m', '1H', '4H', '1D'];

  //   ===== Run state =====
  loading: boolean = false;
  running: boolean = false;
  stopping: boolean = false;   // true once Stop is clicked while the backend winds down
  error: string = '';
  message: string = '';

  // ===== Live-trading pause (so the user can run a backtest safely) =====
  liveActive: boolean = false;
  userPaused: boolean = false;
  checkingLive: boolean = false;

  /** The last backtest stats (from HTTP response or socket result event) */
  result: BacktestStats | null = null;
  /** The last backtest result envelope (runAt, strategy title, etc.) */
  lastResult: BacktestResult | null = null;

  // ===== Expandable signals =====
  expandedSignalIndex: number | null = null;

  private statusSub?: Subscription;
  private resultSub?: Subscription;

  constructor(
    private playbookService: PlaybookService,
    private tradingPlanService: TradingPlanService,
    private socketService: SocketService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    this.loadPairs();
    this.loadStrategies();
    this.loadLastResult();
    this.loadLiveStatus();

    // Live progress / completion from backend socket events.
    this.statusSub = this.socketService.onBacktestStatus().subscribe((ev: BacktestStatusEvent) => {
      if (ev.status === 'running') {
        this.running = true;
        this.stopping = false;
        this.message = ev.pair ? `Running backtest on ${ev.pair}${ev.timeframe ? ' (' + ev.timeframe + ')' : ''}…` : 'Running backtest…';
        this.error = '';
        this.cdr.detectChanges();
      } else if (ev.status === 'stopping') {
        // Stop requested; the engine is still winding down on the backend.
        this.stopping = true;
        this.message = 'Stopping backtest…';
        this.error = '';
        this.cdr.detectChanges();
      } else if (ev.status === 'stopped') {
        this.running = false;
        this.stopping = false;
        this.message = '';
        this.result = null;
        this.error = 'Backtest stopped.';
        this.cdr.detectChanges();
      } else if (ev.status === 'done') {
        this.running = false;
        this.stopping = false;
        this.message = '';
        this.cdr.detectChanges();
      } else if (ev.status === 'error') {
        this.running = false;
        this.stopping = false;
        this.error = ev.error || 'Backtest failed.';
        this.cdr.detectChanges();
      }
    });

    this.resultSub = this.socketService.onBacktestResult().subscribe((stats: BacktestStats) => {
      this.running = false;
      this.stopping = false;
      this.message = '';
      // If the user stopped, ignore late-arriving results.
      if (this.error === 'Backtest stopped.') return;
      // The socket emits the raw BacktestStats; build the envelope from the selected inputs.
      const result: BacktestResult = {
        runAt: Date.now(),
        pair: this.selectedPair,
        timeframe: this.selectedTimeframe,
        strategy: this.selectedStrategy?.title || stats.strategy || '',
        stats,
      };
      this.setResult(result);
    });
  }

  ngOnDestroy(): void {
    this.statusSub?.unsubscribe();
    this.resultSub?.unsubscribe();
  }

  // ==============================
  // Loading inputs
  // ==============================
  loadPairs() {
    this.playbookService.getPairs().subscribe({
      next: (res) => {
        this.monitoredPairs = res.data || [];
        if (this.monitoredPairs.length && !this.selectedPair) {
          this.selectedPair = this.monitoredPairs[0];
        }
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.error = this.extractError(err, 'Could not load monitored pairs. Add pairs in Settings → Trading Settings.');
        this.cdr.detectChanges();
      },
    });
  }

  loadStrategies() {
    this.tradingPlanService.getMine().subscribe({
      next: (plan) => {
        // Only active strategies are eligible for backtest (matches backend logic).
        this.strategies = (plan?.strategies || []).filter((s) => s.active !== false);
        if (this.strategies.length && !this.selectedStrategyId) {
          this.selectedStrategyId = this.strategies[0].id;
        }
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.error = this.extractError(err, 'Could not load your trading plan strategies.');
        this.cdr.detectChanges();
      },
    });
  }

  loadLastResult() {
    this.playbookService.getResult().subscribe({
      next: (res) => {
        if (res.data) {
          this.lastResult = res.data;
          this.setResult(res.data);
        }
        this.cdr.detectChanges();
      },
      error: () => {
        // Silent — no saved result yet.
      },
    });
  }

  // ==============================
  // Running a backtest
  // ==============================
  get canRun(): boolean {
    return !!this.selectedPair && !!this.selectedStrategyId && !this.running && !this.stopping;
  }

  get canStop(): boolean {
    return this.running && !this.stopping;
  }

  get selectedStrategy(): Strategy | undefined {
    return this.strategies.find((s) => s.id === this.selectedStrategyId);
  }

  /** Whether the current result carries dollar P&L (money mode from real account). */
  get moneyMode(): boolean {
    return !!this.result && this.result.netPnlUsd != null;
  }

  /** Colspan for the expanded-signal detail row (base 8, +2 when money mode shows P&L/Size). */
  get detailColspan(): number {
    return this.moneyMode ? 10 : 8;
  }

  /** Default the selected pair to one within the strategy's pairs if set. */
  onStrategyChange() {
    const strat = this.selectedStrategy;
    if (strat?.pairs && strat.pairs.length) {
      // Only offer pairs that intersect the strategy's allowed pairs.
      const intersection = this.monitoredPairs.filter((p) =>
        strat.pairs!.some((sp) => sp.toUpperCase() === p.toUpperCase())
      );
      if (intersection.length) {
        this.selectedPair = intersection[0];
      }
    }
    if (strat?.timeframe) {
      this.selectedTimeframe = strat.timeframe;
    }
    this.cdr.detectChanges();
  }

  /** Fetch whether live auto-trading is active / paused (so we can show the pause toggle). */
  loadLiveStatus() {
    this.checkingLive = true;
    this.playbookService.getLiveStatus().subscribe({
      next: (st) => {
        this.liveActive = !!st.liveActive;
        this.userPaused = !!st.userPaused;
        this.checkingLive = false;
        this.cdr.detectChanges();
      },
      error: () => {
        this.checkingLive = false;
        this.cdr.detectChanges();
      },
    });
  }

  /** Pause live auto-trading so a backtest can run safely. */
  pauseLive() {
    this.checkingLive = true;
    this.playbookService.pauseLive().subscribe({
      next: (res) => {
        this.userPaused = res.userPaused;
        this.checkingLive = false;
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.checkingLive = false;
        this.error = 'Failed to pause live trading: ' + (err.message || 'Unknown error');
        this.cdr.detectChanges();
      },
    });
  }

  /** Resume live auto-trading (only allowed once no backtest is running). */
  resumeLive() {
    this.checkingLive = true;
    this.playbookService.resumeLive().subscribe({
      next: (res) => {
        this.userPaused = res.userPaused;
        this.checkingLive = false;
        if (!res.userPaused) {
          this.message = '';
        }
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.checkingLive = false;
        this.error = 'Failed to resume live trading: ' + (err.message || 'Unknown error');
        this.cdr.detectChanges();
      },
    });
  }

  run() {
    if (!this.canRun) return;
    this.running = true;
    this.error = '';
    this.message = `Starting backtest for ${this.selectedPair} (${this.selectedTimeframe})…`;
    this.result = null;

    this.playbookService
      .runBacktest({
        pair: this.selectedPair,
        timeframe: this.selectedTimeframe,
        strategyId: this.selectedStrategyId,
      })
      .subscribe({
        next: (res) => {
          this.running = false;
          this.stopping = false;
          this.message = '';
          if (res.stopped) {
            this.error = 'Backtest stopped.';
            this.cdr.detectChanges();
            return;
          }
          if (!res.data) {
            this.error = this.extractError('No backtest data returned.', 'Backtest returned no data.');
            this.cdr.detectChanges();
            return;
          }
          const result: BacktestResult = {
            runAt: Date.now(),
            pair: this.selectedPair,
            timeframe: this.selectedTimeframe,
            strategy: this.selectedStrategy?.title || '',
            stats: res.data,
          };
          this.setResult(result);
          this.cdr.detectChanges();
        },
        error: (err) => {
          this.running = false;
          this.stopping = false;
          this.message = '';
          this.error = this.extractError(err, 'Backtest failed.');
          this.cdr.detectChanges();
        },
      });
  }

  /** Ask the backend to abort the running backtest (mutual exclusion release). */
  stop() {
    if (!this.running || this.stopping) return;
    this.stopping = true;
    this.message = 'Stopping backtest…';
    this.error = '';
    this.playbookService.stopBacktest().subscribe({
      next: () => {
        // The backend emits backtest:status 'stopping'/'stopped'; we also set
        // stopping=true here so the UI disables controls immediately.
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.stopping = false;
        this.message = '';
        this.error = this.extractError(err, 'Could not stop the backtest.');
        this.cdr.detectChanges();
      },
    });
  }

  private setResult(result: BacktestResult) {
    this.lastResult = result;
    this.result = result.stats || null;
    this.expandedSignalIndex = null;
    this.cdr.detectChanges();
  }

  // ==============================
  // Display helpers
  // ==============================
  toggleSignal(i: number) {
    this.expandedSignalIndex = this.expandedSignalIndex === i ? null : i;
  }

  pct(n: number | undefined | null): string {
    if (n === undefined || n === null || isNaN(n)) return '—';
    return (n * 100).toFixed(1) + '%';
  }

  num(n: number | undefined | null, digits = 2): string {
    if (n === undefined || n === null || isNaN(n)) return '—';
    return n.toFixed(digits);
  }

  fmtPrice(n: number | undefined | null): string {
    if (n === undefined || n === null || isNaN(n)) return '—';
    return n.toFixed(5);
  }

  fmtTime(ts: number): string {
    const d = new Date(ts);
    return isNaN(d.getTime()) ? '—' : d.toLocaleString();
  }

  outcomeClass(o: string): string {
    switch (o) {
      case 'TP': return 'ok';
      case 'BE': return 'be';
      default: return 'ko';
    }
  }

  directionClass(d: string): string {
    return d === 'BUY' ? 'buy' : 'sell';
  }

  private extractError(err: any, fallback: string): string {
    // Strapi badRequest wraps message in err.error.error.message
    const msg =
      err?.error?.error?.message ||
      err?.error?.message ||
      err?.error?.data?.message ||
      err?.message;
    return msg || fallback;
  }
}

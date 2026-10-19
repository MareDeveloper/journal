import { Component, OnInit, OnDestroy, ChangeDetectorRef, Renderer2, ViewChild, ElementRef } from '@angular/core';

import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { Navbar } from '../navbar/navbar';
import { AuthService } from '../../core/services/auth.service';
import { AgentService, AgentResponse, MarketSnapshot, ChatMessage } from '../../core/services/agent.service';
import { AiTraderService, AccountInfo, OpenPosition, TradeExecutionRequest } from '../../core/services/ai-trader.service';
import { TradeService } from '../../core/services/trade.service';
import { AiTraderAlertService } from '../../core/services/ai-trader-alert.service';
import { MonitorAlert, AiMonitorService } from '../../core/services/ai-monitor.service';
import { SocketService, PriceEngineLogEvent, AiReasoningEvent, ThinkingStep } from '../../core/services/socket.service';
import { Subscription, timer } from 'rxjs';
import { retryWhen, mergeMap } from 'rxjs/operators';
import { TradingPlanService } from '../../core/services/trading-plan.service';

/**
 * Sanity ceiling on a single position's NOTIONAL exposure, expressed as a
 * multiple of the account balance (implicit leverage). Mirrors the backend
 * (`journal-backend/src/services/position-sizing.ts`) — keep the two in sync.
 *
 * Used ONLY to guard against absurd sizes produced by a pathologically tight SL;
 * it never scales a normal risk-based size down. Note: Capital.com's `size` is in
 * UNITS of the underlying, so the previous `environment === 'demo' ? 10 : 1` cap
 * treated it like lots and under-sized forex/gold/index trades massively.
 */
const MAX_POSITION_LEVERAGE = 30;

/** Cap `size` so its notional (`size × price`) ≤ `balance × MAX_POSITION_LEVERAGE`. */
function capSizeByNotional(size: number, price: number, balance: number): number {
  if (!(size > 0) || !(price > 0) || !(balance > 0)) return size;
  const maxSize = (balance * MAX_POSITION_LEVERAGE) / price;
  return size > maxSize ? Math.floor(maxSize * 100) / 100 : size;
}

interface TraderSettings {
  riskPercent: number;
  maxDailyTrades: number;
  environment: 'demo' | 'real';
}

interface SuggestedTrade {
  pair: string;
  direction: 'BUY' | 'SELL';
  entryZone: string;
  stopLoss: number;
  takeProfit: number;
  confidence: number;
  riskLevel: string;
  rMultiple: number;
  reasoning: string;
  calculatedSize: number;
  calculatedRiskAmount: number;
  riskPercentOfAccount: number;
}

interface TradeLogEntry {
  time: string;
  pair: string;
  direction: string;
  size: number;
  pnl: number;
  status: 'open' | 'closed' | 'rejected';
  positionId?: string;
}

interface AiReasoningEntry {
  id: string;
  userId: number;
  phase: 'phase0' | 'phase3';
  type: 'zone_validation' | 'llm_confirmed' | 'llm_rejected';
  pair: string;
  timeframe?: string;
  strategyName?: string;
  direction?: string | null;
  confidence?: number;
  overallScore?: number;
  styleDetected?: string;
  summary?: string;
  zones?: any[];
  reasoning: string;
  thinkingSteps?: ThinkingStep[];
  timestamp: number;
  expanded?: boolean; // za UI expand/collapse
  // Trade data for Suggested Trade card (llm_confirmed only)
  entryZoneMin?: number;
  entryZoneMax?: number;
  stopLoss?: number;
  takeProfit?: number;
  /** Chat messages specifične za ovaj reasoning entry */
  chatMessages?: ChatMessage[];
}

@Component({
  selector: 'app-ai-trader',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, Navbar],
  templateUrl: './ai-trader.html',
  styleUrl: './ai-trader.scss',
})
export class AiTrader implements OnInit, OnDestroy {
  // Owner check
  isOwner: boolean = false;

  // Settings (loaded from saved user profile)
  settings: TraderSettings = {
    riskPercent: 1.0,
    maxDailyTrades: 3,
    environment: 'demo',
  };
  settingsChanged: boolean = false;
  settingsOpen: boolean = false;

  // Account info
  accountInfo: AccountInfo | null = null;
  loadingAccount: boolean = true;
  accountError: string = '';
  /** Guards the one-shot re-read when Capital.com returns a bogus zero balance. */
  private accountDepletedRecheckDone: boolean = false;

  // Market snapshots
  marketSnapshots: MarketSnapshot[] = [];
  loadingMarket: boolean = true;

  // Chat
  chatMessages: ChatMessage[] = [];
  chatInput: string = '';
  analyzing: boolean = false;

  // Suggested trade (from chat analysis or from notification alert)
  suggestedTrade: SuggestedTrade | null = null;
  executing: boolean = false;
  executionResult: {
    success: boolean;
    dealReference?: string;
    positionId?: string;
    message: string;
  } | null = null;
  showConfirmDialog: boolean = false;

  // Editable SL/TP
  editableStopLoss: number = 0;
  editableTakeProfit: number = 0;

  // Open positions
  openPositions: OpenPosition[] = [];
  loadingPositions: boolean = false;

  // Today's trade log
  tradeLog: TradeLogEntry[] = [];
  todayTradeCount: number = 0;

  // Selected pair for analysis
  selectedPair: string = 'EUR/USD';
  selectedTimeframe: string = '4H';

  // Available pairs — loaded from user's monitor settings
  pairs: string[] = ['EUR/USD', 'GBP/USD', 'XAU/USD', 'USD/JPY'];
  // Fallback defaults if monitor settings are empty
  timeframes: string[] = ['5m', '15m', '1H', '4H', '1D'];

  // Error state
  errorMessage: string = '';

  // Engine logs (real-time phase progress from Price Engine)
  engineLogs: PriceEngineLogEvent[] = [];
  engineLogsCollapsed: boolean = false;
  private readonly MAX_ENGINE_LOGS = 500;

  /** Active "paused by trading session" banner (red). null = not paused. */
  sessionGate: { names: string; resumeAt: string; resumeAtUtc: string; timeZone: string | null; strategyName?: string; cause?: 'inactive' | 'style_window' } | null = null;
  /** Strategies whose pauses matter on THIS page (auto-trade ON). */
  autoTradeStrategyIds: Set<string> = new Set();
  private sessionGateSub: Subscription | null = null;
  private sessionGateExpiryTimer: any = null;

  /**
   * Dnevni rezime odbijanja po kategoriji (od lokalnog ponoća).
   * Služi da se vidi KOJI sloj i ZAŠTO odbija setup-e najčešće
   * (node hard filteri vs LLM kao da/ne filter).
   */
  readonly REJECT_CATEGORY_LABELS: Record<string, string> = {
    primary_trend_against: 'Trend (trading TF) against',
    trend_not_confirmed: 'Trend not confirmed (strict)',
    rr_below_min: 'RR below 1:1',
    rr_below_target: 'RR below strategy target',
    sl_out_of_bounds: 'SL out of style bounds',
    confirmation_candle: 'No confirmation candle',
    ranging_market: 'Ranging / choppy market',
    llm_rejected: 'LLM filter rejected',
    no_setup: 'No setup',
  };

  get rejectionSummary(): Array<{ category: string; label: string; node: number; llm: number; total: number; directions: string; styles: string; sources: string }> {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const since = todayStart.getTime();

    const byCategory = new Map<string, { node: number; llm: number; dir: Map<string, number>; style: Map<string, number>; src: Map<string, number> }>();
    for (const log of this.engineLogs) {
      if ((log?.timestamp ?? 0) < since) continue;
      const category = log?.rejectCategory;
      if (!category || category === 'none') continue;
      let entry = byCategory.get(category);
      if (!entry) {
        entry = { node: 0, llm: 0, dir: new Map(), style: new Map(), src: new Map() };
        byCategory.set(category, entry);
      }
      if (log.rejectSource === 'node') entry.node++;
      else if (log.rejectSource === 'llm') entry.llm++;
      else entry.node++; // legacy log bez rejectSource
      if (log.direction) entry.dir.set(log.direction, (entry.dir.get(log.direction) || 0) + 1);
      if (log.style) entry.style.set(log.style, (entry.style.get(log.style) || 0) + 1);
      if (log.zoneSource) entry.src.set(log.zoneSource, (entry.src.get(log.zoneSource) || 0) + 1);
    }

    const topKeys = (m: Map<string, number>): string => {
      const sorted = Array.from(m.entries()).sort((a, b) => b[1] - a[1]);
      return sorted.slice(0, 3).map(([k, v]) => `${k} (${v})`).join(', ');
    };

    return Array.from(byCategory.entries())
      .map(([category, counts]) => ({
        category,
        label: this.REJECT_CATEGORY_LABELS[category] || category,
        node: counts.node,
        llm: counts.llm,
        total: counts.node + counts.llm,
        directions: topKeys(counts.dir),
        styles: topKeys(counts.style),
        sources: topKeys(counts.src),
      }))
      .sort((a, b) => b.total - a.total);
  }
  /** localStorage key so engine logs survive page changes / refresh / logout. */
  private readonly ENGINE_LOG_STORAGE_KEY = 'ai_trader_engine_logs';
  private engineLogSub: Subscription | null = null;

  // AI Reasoning logs (Phase 0 & Phase 3 LLM thinking)
  aiReasoningLogs: AiReasoningEntry[] = [];
  aiReasoningCollapsed: boolean = false;
  private readonly MAX_AI_REASONING_LOGS = 100;
  private aiReasoningSub: Subscription | null = null;
  selectedReasoning: AiReasoningEntry | null = null;
  showReasoningDetail: boolean = false;
  reasoningChatInput: string = '';
  /** Da li se AI reasoning učitava iz baze */
  aiReasoningLoading: boolean = false;

  /** Da li je AI Monitoring uključen u Settings-u (od toga zavisi da li je PE aktivan) */
  aiMonitoringEnabled: boolean = false;

  /**
   * Set za deduplikaciju Phase 1 logova — pamti (pair:integerPrice) parove
   * koje smo već prikazali. Resetuje se na 500 unosa da ne naraste previše.
   */
  private readonly priceLevelLogsSeen: Set<string> = new Set();
  private readonly MAX_PRICE_LEVELS = 500;

  // Left column resize
  leftColumnWidth: number = 340;
  leftColumnCollapsed: boolean = false;
  isResizing: boolean = false;
  private readonly MIN_LEFT_WIDTH = 220;
  private readonly MAX_LEFT_WIDTH = 600;
  private resizeStartX: number = 0;
  private resizeStartWidth: number = 0;
  private resizeRafId: number | null = null;

  // Subscription for incoming alerts from notification bell
  private alertSub: Subscription | null = null;

  // Auto-refresh interval for today's trade log — 120s (was 60s — bandwidth
  // optimisation). Live execution/close updates push via Socket.io 'trade:*'
  // events, so this timer is only a safety-net re-sync.
  private readonly TRADE_LOG_REFRESH_INTERVAL = 120000;
  private tradeLogRefreshTimer: any = null;

  constructor(
    private authService: AuthService,
    private agentService: AgentService,
    private aiTraderService: AiTraderService,
    private tradeService: TradeService,
    private aiMonitorService: AiMonitorService,
    private alertService: AiTraderAlertService,
    private socketService: SocketService,
    private planService: TradingPlanService,
    private renderer: Renderer2,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    this.isOwner = this.authService.isOwner();
    // Restore persisted engine logs (survive page change / refresh / logout).
    this.loadEngineLogs();
    // Merge the server-persisted history (recorded while logged out / away).
    this.loadServerEngineLogs();

    // Check if user has AI Trader access (owner always has access)
    if (!this.authService.hasAiTraderAccess()) {
      this.errorMessage = 'You do not have access to the AI Trader. Contact the app owner to request access.';
      return;
    }

    // Environment-dependent data (account balance, positions, today's trades) MUST
    // be fetched only after we know the user's real ai_trader_environment — fetching
    // first with the default 'demo' showed demo balances on a real account and then
    // flickered to real (or vice-versa). loadUserSettings() owns those fetches now.
    this.loadUserSettings();
    this.loadMonitorPairs();
    this.loadMarketData();

    // Set initial CSS variable for left column width (avoids Angular binding reflow)
    const layoutEl = document.querySelector('.ai-trader-layout') as HTMLElement;
    if (layoutEl) {
      layoutEl.style.setProperty('--left-col-width', `${this.leftColumnWidth}px`);
    }

    // Subscribe to real-time Price Engine phase logs
    this.engineLogSub = this.socketService.onPriceEngineLog().subscribe((log) => {
      // Deduplikacija Phase 1 logova: samo jedan log po celobrojnom nivou cene (pair + integer level)
      // Phase 1 Log with price_in_zone = cena se menja na svakom tick-u, prikazujemo samo na promeni celog broja
      if (log.phase === 'phase1' && log.price !== undefined) {
        const priceLevel = Math.floor(log.price);
        const levelKey = `${log.pair}:${log.timeframe || '?'}:${priceLevel}`;

        if (this.priceLevelLogsSeen.has(levelKey)) {
          // Već imamo log za ovaj price level — preskačemo
          return;
        }

        // Dodaj u set
        this.priceLevelLogsSeen.add(levelKey);

        // Prevent unlimited growth — ako set postane prevelik, očisti starije unose
        if (this.priceLevelLogsSeen.size > this.MAX_PRICE_LEVELS) {
          this.priceLevelLogsSeen.clear();
        }
      }

      this.engineLogs.unshift(log);
      // Cap: keep only the most recent MAX_ENGINE_LOGS entries (~500 max).
      if (this.engineLogs.length > this.MAX_ENGINE_LOGS) {
        this.engineLogs.length = this.MAX_ENGINE_LOGS;
      }
      this.persistEngineLogs();
      this.cdr.detectChanges();
    });

    // Subscribe to real-time AI reasoning events (Phase 0 & Phase 3)
    this.aiReasoningSub = this.socketService.onAiReasoning().subscribe((event) => {
      const entry: AiReasoningEntry = {
        ...event,
        id: event.id || `ai-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        expanded: false,
      };
      this.aiReasoningLogs.unshift(entry);
      // Keep only the latest entries
      if (this.aiReasoningLogs.length > this.MAX_AI_REASONING_LOGS) {
        this.aiReasoningLogs.pop();
      }
      // Auto-save to backend
      this.persistAiReasoningLogs();

      // If llm_confirmed with trade data, auto-populate the Suggested Trade card
      if (event.type === 'llm_confirmed' && event.direction && event.entryZoneMin && event.entryZoneMax) {
        this.buildSuggestedTradeFromReasoning(event);
      }

      this.cdr.detectChanges();
    });

    // Check if there's a pending alert from the notification bell
    this.alertSub = this.alertService.pendingAlert$.subscribe((alert) => {
      if (alert) {
        // Auto-populate the trade suggestion from the alert
        this.buildSuggestedTradeFromAlert(alert);
        // Clear it so it doesn't re-trigger on page refresh
        this.alertService.clearPendingAlert();
        this.cdr.detectChanges();
      }
    });

    // Red "paused by trading session" banner (any engine).
    this.sessionGateSub = this.socketService.onSessionGate().subscribe((log) => {
      // On the AI Trader page, only surface PRICE-ENGINE gates (no auto-trader source).
      if ((log as any).source === 'auto-trader') return;
      this.showSessionGate(log.sessionNames || 'market', log.resumeAtLocal || '', log.resumeAtUtc || '', log.timeZone ?? null, (log as any).strategyName, (log as any).gateCause);
    });
    this.restoreSessionGateFromLogs();
    // Load the strategies this page drives BEFORE checking the gate (filter).
    this.loadAutoTradeStrategies();
    this.checkSessionGate();

    // Auto-refresh today's trade log every 60 seconds so closed trades
    // (synced via Trade Sync CRON) appear without requiring a manual page refresh.
    this.tradeLogRefreshTimer = setInterval(() => {
      this.loadTodaysLog();
    }, this.TRADE_LOG_REFRESH_INTERVAL);

    // Load saved AI reasoning logs from backend
    this.loadAiReasoningHistory();
  }

  ngOnDestroy() {
    if (this.alertSub) {
      this.alertSub.unsubscribe();
    }
    if (this.engineLogSub) {
      this.engineLogSub.unsubscribe();
    }
    if (this.aiReasoningSub) {
      this.aiReasoningSub.unsubscribe();
    }
    // Save AI reasoning logs before leaving
    this.persistAiReasoningLogs();
    if (this.sessionGateSub) {
      this.sessionGateSub.unsubscribe();
    }
    if (this.sessionGateExpiryTimer) {
      clearTimeout(this.sessionGateExpiryTimer);
      this.sessionGateExpiryTimer = null;
    }
    if (this.tradeLogRefreshTimer) {
      clearInterval(this.tradeLogRefreshTimer);
      this.tradeLogRefreshTimer = null;
    }
  }

  /**
   * Ask the server which strategies are paused right now and show the banner.
   * Deterministic fallback for the socket emit (fires only while a tick runs).
   */
  private checkSessionGate(): void {
    this.authService.getSessionStatus().subscribe({
      next: (res) => {
        if (!res?.timeZone) {
          this.authService.syncTimezone(true);
          return;
        }
        // Only strategies THIS page drives (auto-trade ON) can pause it.
        const supervised = this.autoTradeStrategyIds;
        const gates: any[] = Array.isArray(res?.activeGate) ? res.activeGate : [];
        const gate = gates.find((g: any) => supervised.size === 0 || supervised.has(String(g?.strategyId)));
        if (gate) {
          this.showSessionGate(
            gate.sessionNames || 'market',
            gate.resumeAt || '',
            gate.resumeAtUtc || '',
            gate.timeZone ?? null,
            gate.strategyName,
            gate.cause
          );
        } else {
          // Nothing paused any more → clear a stale banner immediately.
          this.sessionGate = null;
          this.cdr.detectChanges();
        }
      },
      error: () => { /* non-fatal */ },
    });
  }

  /** Remember which strategies have auto-trade ON (the ones this page drives). */
  private loadAutoTradeStrategies(): void {
    this.planService.getMine().subscribe({
      next: (plan: any) => {
        this.autoTradeStrategyIds = new Set(
          (plan?.strategies || [])
            .filter((st: any) => st?.autoTradeEnabled === true)
            .map((st: any) => String(st?.id))
        );
        this.checkSessionGate();
      },
      error: () => { /* non-fatal */ },
    });
  }

  /**
   * Show the red "paused by trading session" banner.
   *
   * It clears BY ITSELF when the session ends: right after the advertised resume time
   * the page re-asks the server, so the banner never lingers over a trading engine.
   */
  private showSessionGate(
    names: string,
    resumeAt: string,
    resumeAtUtc: string,
    timeZone: string | null,
    strategyName?: string,
    cause?: 'inactive' | 'style_window'
  ): void {
    this.sessionGate = { names, resumeAt, resumeAtUtc, timeZone, strategyName, cause };
    if (this.sessionGateExpiryTimer) clearTimeout(this.sessionGateExpiryTimer);
    let delayMs = 6 * 60 * 1000;
    const m = /^(\d{2}):(\d{2})$/.exec(String(resumeAtUtc || '').trim());
    if (m) {
      const now = new Date();
      const nowMins = now.getUTCHours() * 60 + now.getUTCMinutes();
      let delta = Number(m[1]) * 60 + Number(m[2]) - nowMins;
      if (delta <= 0) delta += 24 * 60;
      delayMs = Math.min(delayMs, Math.max(5_000, delta * 60_000 + 15_000));
    }
    this.sessionGateExpiryTimer = setTimeout(() => {
      this.sessionGate = null;
      this.cdr.detectChanges();
      this.checkSessionGate();
    }, delayMs);
    this.cdr.detectChanges();
  }

  /** On page open, surface a gate already present in the restored logs. */
  private restoreSessionGateFromLogs(): void {
    const latest = this.engineLogs.find(
      (l) => l.phase === 'session_gate' && l.status === 'paused' && (l as any).source !== 'auto-trader'
    );
    if (latest) {
      this.showSessionGate(latest.sessionNames || 'market', latest.resumeAtLocal || '', latest.resumeAtUtc || '', latest.timeZone ?? null, (latest as any).strategyName, (latest as any).gateCause);
    }
  }

  // =========================================
  // SETTINGS
  // =========================================

  /**
   * Load the user's monitored pairs from settings and use them
   * for the Market Watch and pair selector.
   */
  loadMonitorPairs() {
    this.aiMonitorService.getSettings().subscribe({
      next: (response) => {
        const monitorPairs = response.data?.pairs || [];
        if (monitorPairs.length > 0) {
          this.pairs = monitorPairs;
          // If the currently selected pair is no longer in the list, reset to first
          if (!this.pairs.includes(this.selectedPair)) {
            this.selectedPair = this.pairs[0];
          }
        }
        // Keep defaults if monitor pairs is empty
        this.cdr.detectChanges();
      },
      error: () => {
        // Keep defaults on error
        this.cdr.detectChanges();
      }
    });
  }

  /** Vraća validan environment string ('demo' ili 'real'), nikad null/undefined */
  private getValidEnvironment(): 'demo' | 'real' {
    return this.settings.environment === 'real' ? 'real' : 'demo';
  }

  loadUserSettings() {
    // Force a fresh read so a stale cached `ai_trader_environment` can never mix
    // demo/real data on this page.
    this.authService.getCurrentUser(true).subscribe({
      next: (user) => {
        // Osiguraj da environment bude validan string, čak i ako je null iz baze
        const nextEnv: 'demo' | 'real' =
          user.ai_trader_environment === 'real' ? 'real' : 'demo';
        this.settings.environment = nextEnv;
        if (user.ai_trader_risk_percent !== undefined) {
          this.settings.riskPercent = user.ai_trader_risk_percent;
        }
        if (user.ai_trader_max_daily_trades !== undefined) {
          this.settings.maxDailyTrades = user.ai_trader_max_daily_trades;
        }
        // AI Monitoring status (od toga zavisi da li je Price Engine aktivan)
        if (user.ai_monitor_enabled !== undefined) {
          this.aiMonitoringEnabled = user.ai_monitor_enabled;
        }
        // Fetch ALL environment-dependent data now that the environment is known.
        this.loadAccountInfo();
        this.loadOpenPositions();
        this.loadTodaysLog();
        this.cdr.detectChanges();
      },
      error: () => {
        // Could not read the environment — fall back to the current one so the page
        // is not stuck on a spinner forever.
        this.loadAccountInfo();
        this.loadOpenPositions();
        this.loadTodaysLog();
        this.cdr.detectChanges();
      }
    });
  }

  saveSettings() {
    const updateData: any = {
      ai_trader_risk_percent: this.settings.riskPercent,
      ai_trader_max_daily_trades: this.settings.maxDailyTrades,
      ai_trader_environment: this.settings.environment,
    };

    this.authService.updateProfile(updateData).subscribe({
      next: () => {
        this.settingsChanged = false;
        // Reload account info if environment changed
        this.loadAccountInfo();
        this.loadOpenPositions();
        this.loadTodaysLog(); // Refresh trade count for the new environment
      },
      error: (err) => {
        this.errorMessage = 'Failed to save settings';
      },
    });
  }

  onSettingsChange() {
    this.settingsChanged = true;
  }

  // =========================================
  // ACCOUNT INFO
  // =========================================

  loadAccountInfo() {
    this.loadingAccount = true;
    this.accountError = '';

    this.aiTraderService.getAccountInfo(this.getValidEnvironment()).pipe(
      // A stale Capital session (401) or a momentary rate-limit (429) makes this
      // call fail even though the account is funded — which painted the card as
      // "$0.00 / depleted" on first load. Retry a few times with backoff so the
      // transient auth blip heals itself instead of looking like an empty account.
      retryWhen((errors) => errors.pipe(
        mergeMap((err, i) => {
          const status = err?.status;
          const retriable = status === 401 || status === 429 || status === 0 || status >= 500;
          if (!retriable || i >= 2) throw err;
          return timer(1000 * (i + 1));
        })
      ))
    ).subscribe({
      next: (response) => {
        const info = response.data;
        // Capital.com intermittently returns a bogus "wiped out" snapshot
        // (balance 0 / deposit > 0) for a funded account. Don't trust it once:
        // re-read a single time before painting the card as depleted.
        if (info && info.balance <= 0 && info.deposit > 0 && !this.accountDepletedRecheckDone) {
          this.accountDepletedRecheckDone = true;
          timer(900).subscribe(() => this.loadAccountInfo());
          return;
        }
        this.accountDepletedRecheckDone = false;
        this.accountInfo = info;
        this.loadingAccount = false;
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.loadingAccount = false;
        // Surface the real reason (missing credentials, broker error, ...) instead
        // of a generic string — that was the only clue available on this page.
        const backendMsg =
          err?.error?.error?.message || err?.error?.message || err?.message || '';
        this.accountError = backendMsg
          ? `Could not fetch account info: ${backendMsg}`
          : 'Could not fetch account info. Check your Capital.com API credentials.';
        this.cdr.detectChanges();
      },
    });
  }

  /**
   * True when the broker reports no usable funds.
   *
   * Capital.com returns `balance: 0` / `available: 0` for a funded account whose
   * funds have been fully lost, while `deposit` still shows the original amount.
   * Both engines refuse to size a trade against a zero balance, which is why a
   * trade could be "approved" and then never placed.
   */
  isAccountDepleted(): boolean {
    const info = this.accountInfo;
    if (!info) return false;
    return !(info.balance > 0) || !(info.available > 0);
  }

  // =========================================
  // MARKET DATA
  // =========================================

  loadMarketData() {
    this.loadingMarket = true;

    this.agentService.getMarketOverview().subscribe({
      next: (response) => {
        this.marketSnapshots = response.data || [];
        this.loadingMarket = false;
        this.cdr.detectChanges();
      },
      error: () => {
        this.loadingMarket = false;
        this.cdr.detectChanges();
      },
    });
  }

  // =========================================
  // AI ANALYSIS (CHAT)
  // =========================================

  sendMessage() {
    if (!this.chatInput.trim() || this.analyzing) return;

    const userMessage = this.chatInput.trim();
    this.chatInput = '';

    // Add user message to chat
    this.chatMessages.push({ role: 'user', text: userMessage });

    // Extract pair from the user's message
    // Try to detect any pair the user mentions (including crypto, commodities, etc.)
    // Fall back to the dropdown selection if nothing is detected.
    const msgLower = userMessage.toLowerCase();
    
    // First, try to detect a pair using the same smart algorithm as the Analytics page
    const detectedPair = this.extractPairFromQuery(msgLower);
    
    // If no pair detected via smart match, check against the user's configured pairs
    const mentionedConfiguredPair = detectedPair ? null : this.pairs.find(p => 
      msgLower.includes(p.toLowerCase().replace('/', '')) || msgLower.includes(p.toLowerCase())
    );
    
    const effectivePair = detectedPair || mentionedConfiguredPair || this.selectedPair;

    // Auto-select the detected pair in the dropdown
    if (detectedPair && this.pairs.includes(detectedPair)) {
      this.selectedPair = detectedPair;
    }

    // Timeframe comes from the dropdown selector
    const effectiveTf = this.selectedTimeframe;

    // Determine if the user wants day trading or swing analysis based on the selected timeframe
    const isDayTrading = effectiveTf === '5m' || effectiveTf === '15m' ||
                        msgLower.includes('day trade') || msgLower.includes('intraday');
    const effectiveStyle = isDayTrading ? 'day_trading' : 'swing';

    // ============================================================
    // NEW: Detect user intent type dynamically
    // ============================================================
    // If the user asks about a trade setup, entry, buy/sell signal, or opportunity,
    // send intent.type = 'setup_evaluation' so the LLM knows to actively look for setups.
    // If they just ask for general market analysis, use 'market_analysis'.
    const isSetupQuestion = /entry|setup|good trade|opportunity|signal|should I|is there|watch|find/i.test(msgLower);
    const isDirectionalQuestion = /\b(buy|sell|long|short)\b/i.test(msgLower);
    const analysisType = (isSetupQuestion || isDirectionalQuestion) ? 'setup_evaluation' : 'market_analysis';

    // Call the AI agent for analysis
    this.analyzing = true;
    this.executionResult = null;
    this.suggestedTrade = null;

    this.agentService.analyze({
      userId: '',
      message: userMessage,
      intent: {
        type: analysisType,
        pair: effectivePair,
        timeframe: effectiveTf,
        userThesis: userMessage,
        trading_style: effectiveStyle,
      },
      context: {
        accountBalance: this.accountInfo?.balance || 10000,
        recentTradesSummary: '',
        disciplineScore: 80,
        dailyTradeCount: this.todayTradeCount,
        dailyMaxTrades: this.settings.maxDailyTrades,
      },
    }).subscribe({
      next: (response) => {
        this.analyzing = false;

        // Add mentor response to chat
        this.chatMessages.push({ role: 'mentor', text: response.analysis || 'Analysis complete.' });

        // Check if setupData was returned by the LLM/backend
        if (response.setupData) {
          if (response.setupData.status === 'approved' && response.setupData.direction !== 'NEUTRAL' 
              && response.setupData.entryZone && response.setupData.stopLoss && response.setupData.takeProfit) {
            // Approved trade with clear entry — show trade suggestion card
            this.buildSuggestedTrade(response);
          } else {
            // Not approved, neutral, or missing entry details — show evaluation in chat
            const directionInfo = response.setupData.direction 
              ? `Direction: ${response.setupData.direction} | ` 
              : '';
            this.chatMessages.push({
              role: 'mentor',
              text: `⚠️ Setup evaluation: **${response.setupData.status?.toUpperCase()}** — ${response.setupData.reasoning || 'The AI does not recommend entering this trade.'}\n\n${directionInfo}Risk: ${response.setupData.riskLevel || 'N/A'} | Confidence: ${response.setupData.confidence || 'N/A'}% | R:R: ${response.setupData.rMultiple || 'N/A'}`,
            });
          }
        } else {
          // No setupData at all — just add a basic note
          this.chatMessages.push({
            role: 'mentor',
            text: '📊 Analysis complete. No trade setup data was generated.',
          });
        }

        this.cdr.detectChanges();
      },
      error: (err) => {
        this.analyzing = false;
        this.chatMessages.push({
          role: 'mentor',
          text: '❌ Failed to analyze. Please ensure your AI API key is configured in Settings.',
        });
        this.cdr.detectChanges();
      },
    });
  }

  /**
   * Build a suggested trade from an AI Monitor alert (from notification bell)
   * Uses the position size pre-calculated by the backend based on the user's risk %.
   */
  buildSuggestedTradeFromAlert(alert: MonitorAlert) {
    const balance = this.accountInfo?.balance || alert.accountBalance || 10000;
    const riskPercentSetting = alert.riskPercent || this.settings.riskPercent;
    // The backend computed `alert.riskAmount` against `alert.accountBalance` (the
    // balance it knew when the alert was created). Use that SAME base for the shown
    // risk % so it matches the configured risk % even if the live balance drifted.
    const riskBasisBalance = alert.accountBalance && alert.accountBalance > 0
      ? alert.accountBalance
      : balance;

    const entryParts = alert.entryZone.split(/[-–]/).map(s => parseFloat(s.trim())).filter(v => !isNaN(v));
    const entryPrice = entryParts.length >= 2
      ? (entryParts[0] + entryParts[1]) / 2  // mid-point zone
      : entryParts[0] || 0;
    const sl = parseFloat(alert.stopLoss) || 0;
    const tp = parseFloat(alert.takeProfit) || 0;

    if (!entryPrice || !sl || !tp) {
      // Fall back to chat message if we can't parse
      this.chatMessages.push({
        role: 'mentor',
        text: `📊 Alert from monitor: **${alert.type || 'Setup'}** for ${alert.pair} (${alert.timeframe})\n\n${alert.reasoning}\n\n⚠️ Could not auto-fill trade card. Please analyze manually.`,
      });
      return;
    }

    // Use the backend-calculated suggestedSize if available, otherwise calculate here
    let calculatedSize = alert.suggestedSize || 0;
    let actualRiskAmount = alert.riskAmount || 0;
    let actualRiskPercent = riskBasisBalance > 0 ? (actualRiskAmount / riskBasisBalance) * 100 : 0;

    // Fallback calculation if backend didn't provide the values (legacy alerts)
    if (calculatedSize <= 0) {
      const riskDec = riskPercentSetting / 100;
      const riskAmount = balance * riskDec;
      const priceRisk = Math.abs(entryPrice - sl);
      calculatedSize = priceRisk > 0 
        ? Math.floor((riskAmount / priceRisk) * 100) / 100 
        : 0;
      actualRiskAmount = calculatedSize * priceRisk;
      actualRiskPercent = riskBasisBalance > 0 ? (actualRiskAmount / riskBasisBalance) * 100 : 0;
    }

    // Sanity guard: cap notional exposure (size × entry) to the leverage ceiling.
    // Keeps normal risk-based sizes intact while preventing absurd sizes from a
    // pathologically tight SL (mirrors backend position-sizing.ts).
    const cappedSize = capSizeByNotional(calculatedSize, entryPrice, balance);
    if (cappedSize !== calculatedSize) {
      const priceRisk = Math.abs(entryPrice - sl);
      calculatedSize = cappedSize;
      actualRiskAmount = calculatedSize * priceRisk;
      actualRiskPercent = riskBasisBalance > 0 ? (actualRiskAmount / riskBasisBalance) * 100 : 0;
    }

    // Estimate R:R using the theoretical entry (from analysis)
    const priceRisk = Math.abs(entryPrice - sl);
    const rMultiple = priceRisk > 0 ? Math.abs(tp - entryPrice) / priceRisk : 0;

    // Auto-select the pair and timeframe for the chart
    this.selectedPair = alert.pair;
    this.selectedTimeframe = alert.timeframe;

    this.suggestedTrade = {
      pair: alert.pair,
      direction: alert.direction,
      entryZone: alert.entryZone,
      stopLoss: sl,
      takeProfit: tp,
      confidence: alert.confidence || 50,
      riskLevel: rMultiple >= 1.5 ? 'low' : rMultiple >= 1 ? 'medium' : 'high',
      rMultiple: Math.round(rMultiple * 10) / 10,
      reasoning: alert.reasoning || '',
      calculatedSize: calculatedSize,
      calculatedRiskAmount: Math.round(actualRiskAmount * 100) / 100,
      riskPercentOfAccount: Math.round(actualRiskPercent * 100) / 100,
    };

    this.editableStopLoss = sl;
    this.editableTakeProfit = tp;

    // Add a chat message about the alert
    this.chatMessages.push({
      role: 'mentor',
      text: `📡 **AI Monitor Alert** — ${alert.pair} (${alert.timeframe})\n\n${alert.reasoning}\n\n💡 Preporučena veličina: **${calculatedSize}** (rizik: ~\$${Math.round(actualRiskAmount)} / ${actualRiskPercent.toFixed(1)}% balansa)\n\nReview the trade card below and execute if it aligns with your strategy.`,
    });
  }

  /**
   * Build a suggested trade from the AI's setup evaluation
   * Only called when setupData.status === 'approved'
   * 
   * NOVO: Backend računa SL, TP i veličinu pozicije.
   * Frontend samo koristi te vrijednosti, ne računa ih ponovo.
   */
  buildSuggestedTrade(response: AgentResponse) {
    const setup = response.setupData!;
    const balance = this.accountInfo?.balance || 10000;

    // Parse entry zone (e.g. "1.0850 - 1.0860") -> use the middle of zone as entry price
    const entryParts = setup.entryZone!.split(/[-–]/).map(s => parseFloat(s.trim())).filter(v => !isNaN(v));
    const entryPrice = entryParts.length >= 2
      ? (entryParts[0] + entryParts[1]) / 2  // mid-point zone
      : entryParts[0] || 0;

    const sl = parseFloat(setup.stopLoss!);
    const tp = parseFloat(setup.takeProfit!);

    if (!entryPrice || !sl || !tp) return;

    // Use the direction from the AI's evaluation
    let direction: 'BUY' | 'SELL';
    if (setup.direction === 'BUY' || setup.direction === 'SELL') {
      direction = setup.direction;
    } else {
      // Fallback: infer direction from SL/TP relationship
      direction = tp > sl ? 'BUY' : 'SELL';
    }

    // NOVO: Koristi backend-izračunatu veličinu pozicije ako postoji
    // Backend računa size na osnovu 1% risk-a, ATR-a i S/R nivoa
    const calculatedSize = setup.suggestedSize && setup.suggestedSize > 0
      ? setup.suggestedSize
      : 0;

    // Ako backend nije vratio size (stari format), izračunaj ga na frontendu
    let finalSize = calculatedSize;
    let actualRiskAmount: number;
    let actualRiskPercent: number;

    if (calculatedSize > 0) {
      // Backend je već izračunao — koristi njegove vrijednosti
      const priceRisk = Math.abs(entryPrice - sl);
      actualRiskAmount = setup.riskAmount && setup.riskAmount > 0
        ? setup.riskAmount
        : finalSize * priceRisk;
      actualRiskPercent = setup.riskPercentOfAccount && setup.riskPercentOfAccount > 0
        ? setup.riskPercentOfAccount
        : balance > 0 ? (actualRiskAmount / balance) * 100 : 0;
    } else {
      // Fallback: frontend računa (samo za kompatibilnost sa starim formatom)
      const riskPercent = this.settings.riskPercent / 100;
      const riskAmount = balance * riskPercent;
      const priceRisk = Math.abs(entryPrice - sl);
      finalSize = priceRisk > 0 
        ? Math.floor((riskAmount / priceRisk) * 100) / 100 
        : 0;

      finalSize = capSizeByNotional(finalSize, entryPrice, balance);
      actualRiskAmount = finalSize * priceRisk;
      actualRiskPercent = balance > 0 ? (actualRiskAmount / balance) * 100 : 0;
    }

    this.suggestedTrade = {
      pair: setup.pair,
      direction,
      entryZone: setup.entryZone!,
      stopLoss: sl,
      takeProfit: tp,
      confidence: setup.confidence || 50,
      riskLevel: setup.riskLevel || 'medium',
      rMultiple: setup.rMultiple || 0,
      reasoning: setup.reasoning || '',
      calculatedSize: finalSize,
      calculatedRiskAmount: Math.round(actualRiskAmount * 100) / 100,
      riskPercentOfAccount: Math.round(actualRiskPercent * 100) / 100,
    };

    // Set editable values
    this.editableStopLoss = sl;
    this.editableTakeProfit = tp;
  }

  /**
   * Update the suggested trade with user-modified SL/TP values
   */
  onSlTpChange() {
    if (!this.suggestedTrade || !this.accountInfo) return;

    const balance = this.accountInfo.balance;
    const entryParts = this.suggestedTrade.entryZone.split(/[-–]/).map(s => parseFloat(s.trim())).filter(v => !isNaN(v));
    const entryPrice = entryParts.length >= 2
      ? (entryParts[0] + entryParts[1]) / 2  // mid-point zone
      : entryParts[0] || 0;
    const priceRisk = Math.abs(entryPrice - this.editableStopLoss);
    const riskPercent = this.settings.riskPercent / 100;
    const riskAmount = balance * riskPercent;
    const calculatedSize = priceRisk > 0 
      ? Math.floor((riskAmount / priceRisk) * 100) / 100 
      : 0;

    const finalSize = capSizeByNotional(calculatedSize, entryPrice, balance);
    const actualRiskAmount = finalSize * priceRisk;
    const actualRiskPercent = balance > 0 ? (actualRiskAmount / balance) * 100 : 0;

    this.suggestedTrade = {
      ...this.suggestedTrade,
      stopLoss: this.editableStopLoss,
      takeProfit: this.editableTakeProfit,
      calculatedSize: finalSize,
      calculatedRiskAmount: Math.round(actualRiskAmount * 100) / 100,
      riskPercentOfAccount: Math.round(actualRiskPercent * 100) / 100,
    };
  }

  /**
   * Open the confirmation dialog before executing
   */
  openConfirmDialog() {
    this.showConfirmDialog = true;
    this.executionResult = null;
  }

  closeConfirmDialog() {
    this.showConfirmDialog = false;
  }

  /**
   * Execute the suggested trade
   */
  executeTrade() {
    if (!this.suggestedTrade) return;

    this.showConfirmDialog = false;
    this.executing = true;
    this.executionResult = null;

    const entryParts = this.suggestedTrade.entryZone.split(/[-–]/).map(s => parseFloat(s.trim())).filter(v => !isNaN(v));
    const entryPrice = entryParts.length >= 2
      ? (entryParts[0] + entryParts[1]) / 2  // mid-point zone
      : entryParts[0] || 0;

    const request: TradeExecutionRequest = {
      pair: this.suggestedTrade.pair,
      direction: this.suggestedTrade.direction,
      size: this.suggestedTrade.calculatedSize,
      entryPrice, // <-- send entry price for journal
      stopLoss: this.editableStopLoss,
      takeProfit: this.editableTakeProfit,
      environment: this.getValidEnvironment(),
    };

    this.aiTraderService.executeTrade(request).subscribe({
      next: (response) => {
        this.executing = false;
        const result = response.data;

        if (result.status === 'ACCEPTED') {
          this.executionResult = {
            success: true,
            dealReference: result.dealReference,
            positionId: result.positionId,
            message: `✅ Trade executed successfully!`,
          };

          // Add to trade log
          this.tradeLog.unshift({
            time: new Date().toLocaleTimeString(),
            pair: this.suggestedTrade!.pair,
            direction: this.suggestedTrade!.direction,
            size: this.suggestedTrade!.calculatedSize,
            pnl: 0,
            status: 'closed',
            positionId: result.positionId,
          });
          this.todayTradeCount++;

          // Clear suggested trade
          this.suggestedTrade = null;

          // Refresh open positions
          this.loadOpenPositions();
        } else {
          this.executionResult = {
            success: false,
            message: `❌ Trade rejected: ${result.reason || 'Unknown error'}`,
          };
        }

        this.cdr.detectChanges();
      },
      error: (err) => {
        this.executing = false;
        this.executionResult = {
          success: false,
          message: `❌ Failed to execute trade: ${err.error?.error?.message || err.message || 'Unknown error'}`,
        };
        this.cdr.detectChanges();
      },
    });
  }

  /**
   * Dismiss the execution result
   */
  dismissResult() {
    this.executionResult = null;
  }

  // =========================================
  // OPEN POSITIONS
  // =========================================

  loadOpenPositions() {
    this.loadingPositions = true;

    this.aiTraderService.getOpenPositions(this.getValidEnvironment()).subscribe({
      next: (response) => {
        this.openPositions = response.data || [];
        this.loadingPositions = false;
        this.cdr.detectChanges();
      },
      error: () => {
        this.loadingPositions = false;
        this.cdr.detectChanges();
      },
    });
  }

  closeOpenPosition(positionId: string) {
    if (!confirm('Close this position?')) return;

    this.aiTraderService.closePosition(positionId, this.getValidEnvironment()).subscribe({
      next: (response) => {
        if (response.data.status === 'CLOSED') {
          // Update log
          const logEntry = this.tradeLog.find(l => l.positionId === positionId);
          if (logEntry) logEntry.status = 'closed';
          this.loadOpenPositions();
        }
      },
    });
  }

  // =========================================
  // TODAY'S TRADE COUNT (from synced journal trades)
  // =========================================

  /**
   * Fetch today's trades from the journal (synced from Capital.com)
   * This gives us the real trade count regardless of which device/browser
   * the user executed from, and it resets automatically at midnight.
   */
  loadTodaysLog() {
    // Bandwidth optimisation: previously this wrapped getTrades() in a redundant
    // authService.getCurrentUser() call (an extra GET /user-settings/me HTTP hit
    // every refresh cycle) just to read the account type. The environment is
    // already available in this.settings (loaded earlier), so we drop the
    // redundant full-user fetch entirely.
    const accountType = this.settings.environment === 'real' ? 'real' : 'demo';

    this.tradeService.getTrades(1, 100, accountType).subscribe({
      next: (response) => {
        const trades = response.data || [];

        // Filter only today's trades by entry_time
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const todayTrades = trades.filter((t) => {
          const entryTime = t.entry_time || t.createdAt;
          if (!entryTime) return false;
          return new Date(entryTime) >= today;
        });

        // Build the trade log from today's trades
        this.tradeLog = todayTrades.map((t) => ({
          time: new Date(t.entry_time || t.createdAt).toLocaleTimeString(),
          pair: t.instrument_name || '',
          direction: t.direction || '',
          size: t.lot_size || 0,
          pnl: t.profit_loss || 0,
          status: t.status_type === 'CLOSED' ? 'closed' as const : 'open' as const,
          positionId: t.external_id || undefined,
        }));

        this.todayTradeCount = todayTrades.length;
        this.cdr.detectChanges();
      },
      error: () => {
        this.todayTradeCount = 0;
        this.cdr.detectChanges();
      },
    });
  }

  // =========================================
  // UTILITY
  // =========================================

  /**
   * Extract any financial pair name from a user query.
   * Supports multiple formats:
   *   - Standard pairs: ADA/USD, BTC/USD, EUR/USD, XAU/USD
   *   - Without slash: ADAUSD, BTCUSD, EURUSD
   *   - Named: "cardano", "bitcoin", "ethereum", "gold", "silver"
   */
  extractPairFromQuery(query: string): string | null {
    // 1. Check for standard "XXX/YYY" pair format (e.g., "ADA/USD", "BTC/USD", "EUR/USD")
    const standardPairMatch = query.match(/\b([A-Za-z]{2,6})\/([A-Za-z]{2,6})\b/);
    if (standardPairMatch) {
      return standardPairMatch[0].toUpperCase();
    }

    // 2. Check for "XXXUSD", "XXXEUR", "XXXGBP" format (e.g., "ADAUSD", "BTCUSD")
    const epicMatch = query.match(/\b([A-Za-z]{2,6})(USD|EUR|GBP|JPY|AUD|NZD|CAD|CHF|USDT|BUSD|DAI)\b/i);
    if (epicMatch) {
      const base = epicMatch[1].toUpperCase();
      const quote = epicMatch[2].toUpperCase();
      return `${base}/${quote}`;
    }

    // 3. Named cryptocurrencies
    const cryptoMap: Record<string, string> = {
      'bitcoin': 'BTC/USD',
      'btc': 'BTC/USD',
      'ethereum': 'ETH/USD',
      'eth': 'ETH/USD',
      'cardano': 'ADA/USD',
      'ada': 'ADA/USD',
      'solana': 'SOL/USD',
      'sol': 'SOL/USD',
      'ripple': 'XRP/USD',
      'xrp': 'XRP/USD',
      'polkadot': 'DOT/USD',
      'dot': 'DOT/USD',
      'dogecoin': 'DOGE/USD',
      'doge': 'DOGE/USD',
      'avalanche': 'AVAX/USD',
      'avax': 'AVAX/USD',
      'chainlink': 'LINK/USD',
      'link': 'LINK/USD',
      'polygon': 'MATIC/USD',
      'matic': 'MATIC/USD',
      'litecoin': 'LTC/USD',
      'ltc': 'LTC/USD',
    };

    for (const [name, pair] of Object.entries(cryptoMap)) {
      if (query.includes(name)) {
        return pair;
      }
    }

    // 4. Named commodities
    const commodityMap: Record<string, string> = {
      'gold': 'XAU/USD',
      'silver': 'XAG/USD',
      'platinum': 'XPT/USD',
      'palladium': 'XPD/USD',
    };

    for (const [name, pair] of Object.entries(commodityMap)) {
      if (query.includes(name)) {
        return pair;
      }
    }

    return null;
  }

  getSnapshot(pair: string): MarketSnapshot | undefined {
    return this.marketSnapshots.find(s => s.pair === pair);
  }

  formatPrice(price: number): string {
    return price.toFixed(4);
  }

  formatCurrency(value: number): string {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: this.accountInfo?.currency || 'USD',
    }).format(value);
  }

  getPnlClass(pnl: number): string {
    if (pnl > 0) return 'positive';
    if (pnl < 0) return 'negative';
    return '';
  }

  clearChat() {
    this.chatMessages = [];
    this.suggestedTrade = null;
    this.executionResult = null;
  }

  // =========================================
  // ENGINE LOG UTILITY
  // =========================================

  /**
   * Get icon class for a phase log entry.
   */
  getEngineLogIcon(log: PriceEngineLogEvent): string {
    switch (log.phase) {
      case 'phase1': return 'fa-location-dot';
      case 'phase2': return 'fa-chart-simple';
      case 'phase3': return 'fa-brain';
      case 'phase4': return 'fa-rocket';
      case 'session': return 'fa-user-check';
      case 'cooldown': return 'fa-hourglass-half';
      case 'circuit_breaker': return 'fa-shield-halved';
      default: return 'fa-circle';
    }
  }

  /**
   * Get status icon (check/cross/pending) for a phase log entry.
   */
  getEngineLogStatusIcon(log: PriceEngineLogEvent): string {
    const successStatuses = ['price_in_zone', 'passed', 'candle_in_zone', 'active', 'llm_confirmed', 'trade_executed', 'node_accepted'];
    const failStatuses = ['failed', 'candle_outside_zone', 'inactive', 'llm_rejected', 'execution_failed', 'node_rejected', 'node_override_reject', 'loss_history_blocked', 'news_blocked'];

    if (successStatuses.includes(log.status)) return 'fa-circle-check';
    if (failStatuses.includes(log.status)) return 'fa-circle-xmark';
    if (log.status === 'llm_calling') return 'fa-spinner fa-spin';
    if (log.status === 'node_gray_zone') return 'fa-arrows-turn-to-dots';
    if (log.status === 'loss_history_similar') return 'fa-triangle-exclamation';
    if (log.status === 'activated') return 'fa-triangle-exclamation';
    if (log.status === 'spread_warning') return 'fa-triangle-exclamation';
    if (log.status === 'reset') return 'fa-circle-check';
    if (log.status === 'skipped_spread') return 'fa-circle-xmark';
    return 'fa-circle';
  }

  /**
   * Get CSS status class for a phase log entry.
   */
  getEngineLogStatusClass(log: PriceEngineLogEvent): string {
    const successStatuses = ['price_in_zone', 'passed', 'candle_in_zone', 'active', 'llm_confirmed', 'trade_executed', 'node_accepted'];
    const failStatuses = ['failed', 'candle_outside_zone', 'inactive', 'llm_rejected', 'execution_failed', 'node_rejected', 'node_override_reject', 'loss_history_blocked', 'news_blocked'];

    if (successStatuses.includes(log.status)) return 'log-success';
    if (failStatuses.includes(log.status)) return 'log-fail';
    if (log.status === 'llm_calling') return 'log-pending';
    if (log.status === 'node_gray_zone') return 'log-pending';
    if (log.status === 'active' && log.phase === 'cooldown') return 'log-warning';
    if (log.status === 'loss_history_similar') return 'log-warning';
    if (log.status === 'activated' || log.status === 'spread_warning') return 'log-warning';
    if (log.status === 'reset') return 'log-success';
    if (log.status === 'skipped_spread') return 'log-fail';
    return 'log-info';
  }

  /**
   * Format timestamp to HH:MM:SS
   */
  formatLogTime(timestamp: number): string {
    const d = new Date(timestamp);
    return d.toLocaleTimeString('en-US', { hour12: false });
  }

  /**
   * Build Suggested Trade card from a Phase 3 llm_confirmed AI reasoning event.
   * Called automatically when the Price Engine confirms a trade.
   */
  buildSuggestedTradeFromReasoning(event: AiReasoningEvent) {
    if (!event.direction || !event.entryZoneMin || !event.entryZoneMax) return;

    const balance = this.accountInfo?.balance || 10000;
    const entryZone = `${event.entryZoneMin} - ${event.entryZoneMax}`;
    const entryMid = (event.entryZoneMin + event.entryZoneMax) / 2;
    const sl = event.stopLoss || 0;
    const tp = event.takeProfit || 0;

    if (!sl || !tp) return;

    // Calculate position size based on risk %
    const priceRisk = Math.abs(entryMid - sl);
    const riskAmount = balance * (this.settings.riskPercent / 100);
    let calculatedSize = priceRisk > 0 ? Math.floor((riskAmount / priceRisk) * 100) / 100 : 0;
    calculatedSize = capSizeByNotional(calculatedSize, entryMid, balance);
    const actualRiskAmount = calculatedSize * priceRisk;
    const actualRiskPercent = balance > 0 ? (actualRiskAmount / balance) * 100 : 0;
    const rMultiple = priceRisk > 0 ? Math.abs(tp - entryMid) / priceRisk : 0;

    this.selectedPair = event.pair;
    if (event.timeframe) this.selectedTimeframe = event.timeframe;

    this.editableStopLoss = sl;
    this.editableTakeProfit = tp;

    this.suggestedTrade = {
      pair: event.pair,
      direction: event.direction as 'BUY' | 'SELL',
      entryZone,
      stopLoss: sl,
      takeProfit: tp,
      confidence: event.confidence || 50,
      riskLevel: rMultiple >= 1.5 ? 'low' : rMultiple >= 1 ? 'medium' : 'high',
      rMultiple: Math.round(rMultiple * 10) / 10,
      reasoning: event.reasoning || '',
      calculatedSize,
      calculatedRiskAmount: Math.round(actualRiskAmount * 100) / 100,
      riskPercentOfAccount: Math.round(actualRiskPercent * 100) / 100,
    };

    this.cdr.detectChanges();
  }

  /**
   * Persist engine logs so they survive page changes / refresh / logout.
   */
  private persistEngineLogs(): void {
    try {
      localStorage.setItem(this.ENGINE_LOG_STORAGE_KEY, JSON.stringify(this.engineLogs));
    } catch {
      // Quota exceeded / private mode — logging is best-effort, never fatal.
    }
  }

  /** Load persisted engine logs (bounded to MAX_ENGINE_LOGS). */
  private loadEngineLogs(): void {
    try {
      const raw = localStorage.getItem(this.ENGINE_LOG_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.engineLogs = parsed.slice(0, this.MAX_ENGINE_LOGS);
      }
    } catch {
      // Corrupt/legacy payload — ignore it.
    }
  }

  /**
   * Merge the SERVER-persisted engine logs + AI reasoning into the local lists.
   * These are recorded by the backend engines themselves, so anything that
   * happened while the user was logged out / away is visible on return.
   * Live entries that arrived after the server snapshot are kept on top.
   */
  private loadServerEngineLogs(): void {
    this.aiTraderService.getEngineLogs().subscribe({
      next: (res) => {
        const bundle: any = res?.data;
        if (!bundle) return;

        // Engine logs
        const newestServerEngine = bundle.engine?.[0]?.timestamp ?? 0;
        const liveEngine = this.engineLogs.filter(l => (l?.timestamp ?? 0) > newestServerEngine);
        const mergedEngine = [...liveEngine, ...(bundle.engine || [])].slice(0, this.MAX_ENGINE_LOGS);
        if (mergedEngine.length > 0) this.engineLogs = mergedEngine;

        // AI reasoning
        const newestServerReasoning = bundle.reasoning?.[0]?.timestamp ?? 0;
        const liveReasoning = this.aiReasoningLogs.filter(l => (l?.timestamp ?? 0) > newestServerReasoning);
        const mergedReasoning = [
          ...liveReasoning,
          ...(bundle.reasoning || []).map((l: any) => ({ ...l, expanded: false })),
        ].slice(0, this.MAX_AI_REASONING_LOGS);
        if (mergedReasoning.length > 0) this.aiReasoningLogs = mergedReasoning;

        this.persistEngineLogs();
        this.cdr.detectChanges();
      },
      error: () => {
        // best-effort — the live socket stream still works
      },
    });
  }

  clearEngineLogs() {
    this.engineLogs = [];
    this.priceLevelLogsSeen.clear();
    try {
      localStorage.removeItem(this.ENGINE_LOG_STORAGE_KEY);
    } catch {
      // best-effort
    }
    // Also clear the server-persisted history so it doesn't come back on reload.
    this.aiTraderService.clearEngineLogs().subscribe({ next: () => {}, error: () => {} });
    this.cdr.detectChanges();
  }

  // =========================================
  // AI REASONING (Phase 0 & Phase 3 logs)
  // =========================================

  /**
   * Load saved AI reasoning logs from backend
   */
  loadAiReasoningHistory() {
    this.aiReasoningLoading = true;
    this.agentService.getAiReasoningHistory().subscribe({
      next: (response) => {
        if (response?.data && Array.isArray(response.data)) {
          this.aiReasoningLogs = response.data.map((log: any) => ({
            ...log,
            expanded: false,
          }));
        }
        this.aiReasoningLoading = false;
        this.cdr.detectChanges();
      },
      error: () => {
        this.aiReasoningLoading = false;
        this.cdr.detectChanges();
      }
    });
  }

  /**
   * Save AI reasoning logs to backend
   */
  persistAiReasoningLogs() {
    if (this.aiReasoningLogs.length > 0) {
      this.agentService.saveAiReasoning(this.aiReasoningLogs).subscribe({
        error: (err) => {
          console.warn('[AiTrader] Failed to persist AI reasoning logs:', err);
        }
      });
    }
  }

  /**
   * Clear all AI reasoning logs (frontend + backend)
   */
  clearAiReasoningLogs() {
    this.aiReasoningLogs = [];
    this.selectedReasoning = null;
    this.showReasoningDetail = false;
    this.agentService.clearAiReasoning().subscribe({
      next: () => {
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.warn('[AiTrader] Failed to clear AI reasoning logs:', err);
        this.cdr.detectChanges();
      }
    });
  }

  /**
   * Open detailed view for a reasoning entry
   */
  openReasoningDetail(entry: AiReasoningEntry) {
    this.selectedReasoning = entry;
    this.showReasoningDetail = true;
    this.reasoningChatInput = '';
  }

  /**
   * Close detailed view
   */
  closeReasoningDetail() {
    this.showReasoningDetail = false;
    this.selectedReasoning = null;
    this.reasoningChatInput = '';
  }

  /**
   * Ask AI a question about this specific reasoning entry
   * Poruke se čuvaju na samom reasoning entry-ju (chatMessages),
   * tako da svaki reasoning ima svoj zaseban chat.
   * Modal ostaje otvoren nakon odgovora.
   */
  askAboutReasoning() {
    if (!this.selectedReasoning || !this.reasoningChatInput.trim()) return;

    const context = this.selectedReasoning;
    const question = this.reasoningChatInput.trim();
    this.reasoningChatInput = '';

    // Inicijalizuj chatMessages za ovaj reasoning ako već ne postoji
    if (!context.chatMessages) {
      context.chatMessages = [];
    }

    // Build a contextual message for the chat
    const contextualMessage = `[Question about AI reasoning]\n` +
      `Phase: ${context.phase === 'phase0' ? 'Zone Validation' : 'Trade Decision'}\n` +
      `Pair: ${context.pair}${context.timeframe ? ' (' + context.timeframe + ')' : ''}\n` +
      `Type: ${context.type}\n` +
      `AI Reasoning: ${context.reasoning?.substring(0, 500)}\n\n` +
      `My question: ${question}`;

    // Dodaj poruku na reasoning-specific chat (NE u globalni chatMessages)
    context.chatMessages.push({ role: 'user', text: contextualMessage });

    // Send to AI — koristimo `analyzing` flag koji je već na komponenti
    this.analyzing = true;
    this.agentService.analyze({
      userId: '',
      message: contextualMessage,
      intent: {
        type: 'market_analysis',
        pair: context.pair,
        timeframe: context.timeframe || this.selectedTimeframe,
        userThesis: question,
      },
      context: {
        accountBalance: this.accountInfo?.balance || 10000,
        recentTradesSummary: '',
        disciplineScore: 80,
        dailyTradeCount: this.todayTradeCount,
        dailyMaxTrades: this.settings.maxDailyTrades,
      },
    }).subscribe({
      next: (response) => {
        this.analyzing = false;
        // Dodaj AI odgovor na reasoning-specific chat
        context.chatMessages!.push({ role: 'mentor', text: response.analysis || 'Analysis complete.' });
        // Sačuvaj promene u backend (persist sa chat porukama)
        this.persistAiReasoningLogs();
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.analyzing = false;
        context.chatMessages!.push({
          role: 'mentor',
          text: '❌ Failed to get answer. Please ensure your AI API key is configured.',
        });
        this.cdr.detectChanges();
      },
    });
  }

  /**
   * Apply suggested zone from AI reasoning.
   * Navigates to Discipline page with pre-filled strategy name and zone values.
   */
  applySuggestedZone(strategyName: string | undefined, suggestedMin: number, suggestedMax: number) {
    if (!strategyName) return;

    // Store suggested zone values in a service/state so Discipline page can pick them up
    // We use the router with query params
    const params = new URLSearchParams({
      strategy: strategyName,
      zoneMin: suggestedMin.toString(),
      zoneMax: suggestedMax.toString(),
      action: 'apply-suggested-zone',
    });

    // Navigate to Discipline page with query params
    window.location.href = `/discipline?${params.toString()}`;
  }

  /**
   * Toggle expand/collapse for a reasoning entry
   */
  toggleReasoningExpand(entry: AiReasoningEntry) {
    entry.expanded = !entry.expanded;
  }

  /**
   * Get icon for reasoning phase
   */
  getReasoningIcon(entry: AiReasoningEntry): string {
    if (entry.phase === 'phase0') return 'fa-layer-group';
    if (entry.type === 'llm_confirmed') return 'fa-check-circle';
    if (entry.type === 'llm_rejected') return 'fa-times-circle';
    return 'fa-brain';
  }

  /**
   * Get color class for reasoning entry
   */
  getReasoningClass(entry: AiReasoningEntry): string {
    if (entry.type === 'llm_confirmed') return 'reasoning-success';
    if (entry.type === 'llm_rejected') return 'reasoning-fail';
    if (entry.phase === 'phase0') return 'reasoning-info';
    return '';
  }

  /**
   * Get short label for the reasoning entry
   */
  getReasoningLabel(entry: AiReasoningEntry): string {
    if (entry.phase === 'phase0') return 'Zone Analysis';
    if (entry.type === 'llm_confirmed') return '✅ Trade Approved';
    if (entry.type === 'llm_rejected') return '❌ Trade Rejected';
    return 'AI Decision';
  }

  /**
   * Get confidence class
   */
  getConfidenceClass(confidence?: number): string {
    if (!confidence) return '';
    if (confidence >= 70) return 'high';
    if (confidence >= 50) return 'medium';
    return 'low';
  }

  /**
   * Get CSS class for thinking step conclusion
   */
  getStepConclusionClass(conclusion: string): string {
    if (!conclusion) return '';
    const lower = conclusion.toLowerCase();
    if (lower.includes('valid') || lower.includes('confirmed') || lower.includes('passed') || lower.includes('aligned') || lower.includes('✅')) return 'step-success';
    if (lower.includes('invalid') || lower.includes('rejected') || lower.includes('failed') || lower.includes('conflicting') || lower.includes('not') || lower.includes('❌')) return 'step-fail';
    if (lower.includes('weak') || lower.includes('caution') || lower.includes('moderate') || lower.includes('partial') || lower.includes('⚠️')) return 'step-warning';
    return '';
  }

  /**
   * Format reasoning timestamp
   */
  formatReasoningTime(timestamp: number): string {
    const d = new Date(timestamp);
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    const diffMin = Math.floor(diffMs / 60000);

    if (diffMin < 1) return 'Just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  // =========================================
  // LEFT COLUMN RESIZE
  // =========================================

  /**
   * Start dragging the column resizer.
   */
  startResize(event: MouseEvent): void {
    event.preventDefault();
    this.isResizing = true;
    this.resizeStartX = event.clientX;
    this.resizeStartWidth = this.leftColumnWidth;

    // Add a global cursor class to avoid flickering
    document.body.classList.add('col-resizing');

    // Add global listeners
    document.addEventListener('mousemove', this.onMouseMove);
    document.addEventListener('mouseup', this.onMouseUp);
  }

  /**
   * Handle mouse move during resize — uses requestAnimationFrame for smoothness.
   */
  private onMouseMove = (event: MouseEvent): void => {
    if (!this.isResizing) return;

    // Throttle with requestAnimationFrame
    if (this.resizeRafId !== null) return;

    this.resizeRafId = requestAnimationFrame(() => {
      this.resizeRafId = null;

      const delta = event.clientX - this.resizeStartX;
      const newWidth = this.resizeStartWidth + delta;

      this.leftColumnWidth = Math.min(this.MAX_LEFT_WIDTH, Math.max(this.MIN_LEFT_WIDTH, newWidth));
      this.leftColumnCollapsed = false;

      // Direct DOM manipulation — no Angular change detection
      const layoutEl = document.querySelector('.ai-trader-layout') as HTMLElement;
      if (layoutEl) {
        layoutEl.style.setProperty('--left-col-width', `${this.leftColumnWidth}px`);
      }
    });
  };

  /**
   * Handle mouse up to end resize.
   */
  private onMouseUp = (): void => {
    this.isResizing = false;
    document.body.classList.remove('col-resizing');

    if (this.resizeRafId !== null) {
      cancelAnimationFrame(this.resizeRafId);
      this.resizeRafId = null;
    }

    document.removeEventListener('mousemove', this.onMouseMove);
    document.removeEventListener('mouseup', this.onMouseUp);
  };

  /**
   * Double-click to toggle collapse/expand.
   */
  toggleLeftColumn(): void {
    this.leftColumnCollapsed = !this.leftColumnCollapsed;

    // Direct DOM manipulation
    const layoutEl = document.querySelector('.ai-trader-layout') as HTMLElement;
    if (layoutEl) {
      layoutEl.style.setProperty('--left-col-width', this.leftColumnCollapsed ? '0px' : `${this.leftColumnWidth}px`);
    }
  }
}

import { Component, OnInit, OnDestroy, ChangeDetectorRef, Renderer2 } from '@angular/core';

import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { Navbar } from '../navbar/navbar';
import { AuthService } from '../../core/services/auth.service';
import { AgentService, MarketSnapshot, ChatMessage } from '../../core/services/agent.service';
import { AiTraderService, AccountInfo, OpenPosition } from '../../core/services/ai-trader.service';
import { TradeService } from '../../core/services/trade.service';
import { AiMonitorService } from '../../core/services/ai-monitor.service';
import { TradingPlanService } from '../../core/services/trading-plan.service';
import { SocketService, PriceEngineLogEvent, AiReasoningEvent, ThinkingStep } from '../../core/services/socket.service';
import { Subscription, timer } from 'rxjs';
import { retryWhen, mergeMap } from 'rxjs/operators';

interface TraderSettings {
  riskPercent: number;
  maxDailyTrades: number;
  environment: 'demo' | 'real';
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
  expanded?: boolean;
  entryZoneMin?: number;
  entryZoneMax?: number;
  stopLoss?: number;
  takeProfit?: number;
  chatMessages?: ChatMessage[];
}

@Component({
  selector: 'app-auto-trader-ui',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, Navbar],
  templateUrl: './auto-trader-ui.html',
  styleUrl: './auto-trader-ui.scss',
})
export class AutoTraderUi implements OnInit, OnDestroy {
  isOwner: boolean = false;

  settings: TraderSettings = {
    riskPercent: 1.0,
    maxDailyTrades: 3,
    environment: 'demo',
  };

  accountInfo: AccountInfo | null = null;
  loadingAccount: boolean = true;
  accountError: string = '';
  /** Guards the one-shot re-read when Capital.com returns a bogus zero balance. */
  private accountDepletedRecheckDone: boolean = false;

  marketSnapshots: MarketSnapshot[] = [];
  loadingMarket: boolean = true;

  openPositions: OpenPosition[] = [];
  loadingPositions: boolean = false;

  tradeLog: TradeLogEntry[] = [];
  todayTradeCount: number = 0;

  pairs: string[] = ['EUR/USD', 'GBP/USD', 'XAU/USD', 'USD/JPY'];

  errorMessage: string = '';

  // Engine logs
  engineLogs: PriceEngineLogEvent[] = [];
  engineLogsCollapsed: boolean = false;

  /** Active "paused by trading session" banner (red). null = not paused. */
  sessionGate: { names: string; resumeAt: string; resumeAtUtc: string; timeZone: string | null; strategyName?: string; cause?: 'inactive' | 'style_window' } | null = null;
  /** Strategies with auto-trade ON — only THOSE can justify a paused banner here. */
  autoTradeStrategyIds: Set<string> = new Set();
  private sessionGateSub: Subscription | null = null;
  private sessionGateExpiryTimer: any = null;
  private readonly MAX_ENGINE_LOGS = 500;
  /** localStorage key so engine logs survive page changes / refresh / logout. */
  private readonly ENGINE_LOG_STORAGE_KEY = 'auto_trader_engine_logs';
  private engineLogSub: Subscription | null = null;

  // AI Reasoning
  aiReasoningLogs: AiReasoningEntry[] = [];
  aiReasoningCollapsed: boolean = false;
  private readonly MAX_AI_REASONING_LOGS = 100;
  private aiReasoningSub: Subscription | null = null;
  selectedReasoning: AiReasoningEntry | null = null;
  showReasoningDetail: boolean = false;
  reasoningChatInput: string = '';
  aiReasoningLoading: boolean = false;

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

  // Trade log refresh: 120s (was 60s — bandwidth optimisation). Live trade
  // updates (execution/close) already push via Socket.io 'trade:*' events; this
  // timer is only a safety-net re-sync, so a longer interval is safe.
  private readonly TRADE_LOG_REFRESH_INTERVAL = 120000;
  private tradeLogRefreshTimer: any = null;

  constructor(
    private authService: AuthService,
    private agentService: AgentService,
    private aiTraderService: AiTraderService,
    private tradeService: TradeService,
    private aiMonitorService: AiMonitorService,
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

    if (!this.authService.hasAutoTradeAccess()) {
      this.errorMessage = 'You do not have Auto-Trade access. Contact the app owner to request access.';
      return;
    }

    // Environment-dependent data (account balance, positions, today's trades) MUST
    // be fetched only after we know the user's real ai_trader_environment — fetching
    // first with the default 'demo' showed demo balances on a real account and then
    // flickered to real (or vice-versa) depending on the cache. loadUserSettings()
    // now owns those fetches, so they always run with the correct environment.
    this.loadUserSettings();
    this.loadMonitorPairs();
    this.loadMarketData();

    const layoutEl = document.querySelector('.auto-trader-layout') as HTMLElement;
    if (layoutEl) {
      layoutEl.style.setProperty('--left-col-width', `${this.leftColumnWidth}px`);
    }

    // Subscribe na engine logove (samo auto-trader)
    this.engineLogSub = this.socketService.onPriceEngineLog().subscribe((log) => {
      if ((log as any).source !== 'auto-trader') return;

      if (log.phase === 'phase1' && log.price !== undefined) {
        const priceLevel = Math.floor(log.price);
        const levelKey = `${log.pair}:${log.timeframe || '?'}:${priceLevel}`;
        if (this.priceLevelLogsSeen.has(levelKey)) return;
        this.priceLevelLogsSeen.add(levelKey);
        if (this.priceLevelLogsSeen.size > this.MAX_PRICE_LEVELS) {
          this.priceLevelLogsSeen.clear();
        }
      }

      this.engineLogs.unshift(log);
      if (this.engineLogs.length > this.MAX_ENGINE_LOGS) {
        this.engineLogs.length = this.MAX_ENGINE_LOGS;
      }
      this.persistEngineLogs();
      this.cdr.detectChanges();
    });

    // Subscribe na AI reasoning (samo auto-trader)
    this.aiReasoningSub = this.socketService.onAiReasoning().subscribe((event) => {
      if ((event as any).source !== 'auto-trader') return;

      const entry: AiReasoningEntry = {
        ...event,
        id: event.id || `auto-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        expanded: false,
      };
      this.aiReasoningLogs.unshift(entry);
      if (this.aiReasoningLogs.length > this.MAX_AI_REASONING_LOGS) {
        this.aiReasoningLogs.pop();
      }
      this.persistAiReasoningLogs();
      this.cdr.detectChanges();
    });

    // Red "paused by trading session" banner.
    this.sessionGateSub = this.socketService.onSessionGate().subscribe((log) => {
      if ((log as any).source && (log as any).source !== 'auto-trader') return;
      this.showSessionGate(log.sessionNames || 'market', log.resumeAtLocal || '', log.resumeAtUtc || '', log.timeZone ?? null, (log as any).strategyName, (log as any).gateCause);
    });
    // Also surface a gate already present in the restored logs (page just opened).
    this.restoreSessionGateFromLogs();
    // Which strategies does this page supervise? Only their pauses deserve a banner.
    this.loadAutoTradeStrategies();

    // Deterministic: ask the server which strategies are paused right now, so the
    // banner shows on load even if no socket emit happens (e.g. no tick yet).
    this.checkSessionGate();

    this.tradeLogRefreshTimer = setInterval(() => {
      this.loadTodaysLog();
    }, this.TRADE_LOG_REFRESH_INTERVAL);

    this.loadAiReasoningHistory();
  }

  ngOnDestroy() {
    if (this.engineLogSub) this.engineLogSub.unsubscribe();
    if (this.aiReasoningSub) this.aiReasoningSub.unsubscribe();
    if (this.sessionGateSub) this.sessionGateSub.unsubscribe();
    if (this.sessionGateExpiryTimer) { clearTimeout(this.sessionGateExpiryTimer); this.sessionGateExpiryTimer = null; }
    this.persistAiReasoningLogs();
    if (this.tradeLogRefreshTimer) {
      clearInterval(this.tradeLogRefreshTimer);
      this.tradeLogRefreshTimer = null;
    }
  }

  /** Vraća validan environment string ('demo' ili 'real'), nikad null/undefined */
  private getValidEnvironment(): 'demo' | 'real' {
    return this.settings.environment === 'real' ? 'real' : 'demo';
  }

  /** Remember which strategies have auto-trade ON (the ones this page drives). */
  private loadAutoTradeStrategies(): void {
    this.planService.getMine().subscribe({
      next: (plan) => {
        this.autoTradeStrategyIds = new Set(
          (plan?.strategies || [])
            .filter((st: any) => st?.autoTradeEnabled === true)
            .map((st: any) => String(st?.id))
        );
        // Plan arrived after the first gate check → re-check with the filter applied.
        this.checkSessionGate();
      },
      error: () => { /* non-fatal: no filter, banner falls back to any paused strategy */ },
    });
  }

  /**
   * Ask the server which strategies are paused right now and show the banner.
   * Deterministic fallback for the socket emit (fires only while a tick runs).
   */
  private checkSessionGate(): void {
    this.authService.getSessionStatus().subscribe({
      next: (res) => {
        // If the server has no timezone on record yet (banner would show UTC for
        // "local"), push ours now (forced, bypassing the localStorage marker) and
        // re-check once so the local time is correct.
        if (!res?.timeZone) {
          this.authService.syncTimezone(true);
          return;
        }
        // Only report strategies THIS page actually supervises (auto-trade enabled).
        // Otherwise a paused scalping strategy on another pair would freeze a banner
        // over an Auto-Trader page that is in fact trading.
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
          // Server says nothing is paused (any more) → clear a stale banner now instead
          // of waiting for it to expire.
          this.sessionGate = null;
          this.cdr.detectChanges();
        }
      },
      error: () => { /* non-fatal */ },
    });
  }

  /**
   * Show the red "paused by trading session" banner. Auto-hides after the TTL
   * (the backend re-emits every 5 min while the session is active, refreshing it).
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
    // Re-ask the SERVER a moment after the advertised resume time: the banner then
    // disappears exactly when the session ends, instead of lingering for 6 minutes or
    // clearing on a blind timeout.
    const localToUtcMinutes = (label: string): number | null => {
      const m = /^(\d{2}):(\d{2})$/.exec(String(label || '').trim());
      return m ? Number(m[1]) * 60 + Number(m[2]) : null;
    };
    let delayMs = 6 * 60 * 1000; // > the backend's 5-minute re-emit interval
    if (cause === 'style_window') {
      const mins = localToUtcMinutes(resumeAtUtc);
      if (mins !== null) {
        const now = new Date();
        const nowMins = now.getUTCHours() * 60 + now.getUTCMinutes();
        let delta = mins - nowMins;
        if (delta <= 0) delta += 24 * 60; // window ends today or tomorrow
        delayMs = Math.min(delayMs, Math.max(5_000, delta * 60_000 + 15_000));
      }
    }
    this.sessionGateExpiryTimer = setTimeout(() => {
      this.sessionGate = null;
      this.cdr.detectChanges();
      // Ask again — if the session is really over, nothing comes back.
      this.checkSessionGate();
    }, delayMs);
    this.cdr.detectChanges();
  }

  /**
   * On page open, if the most recent restored engine log is a session-gate pause,
   * surface the banner immediately (instead of waiting for the next 5-min re-emit).
   */
  private restoreSessionGateFromLogs(): void {
    const latest = this.engineLogs.find(
      (l) => l.phase === 'session_gate' && l.status === 'paused'
    );
    if (latest) {
      this.showSessionGate(latest.sessionNames || 'market', latest.resumeAtLocal || '', latest.resumeAtUtc || '', latest.timeZone ?? null);
    }
  }

  loadUserSettings() {
    // Force a fresh read of the user so we never act on a stale
    // `ai_trader_environment` from the 60s cache (which mixed demo/real data).
    this.authService.getCurrentUser(true).subscribe({
      next: (user) => {
        // Osiguraj da environment bude validan string, čak i ako je null iz baze
        const nextEnv: 'demo' | 'real' =
          user.ai_trader_environment === 'real' ? 'real' : 'demo';
        this.settings.environment = nextEnv;
        if (user.ai_trader_risk_percent !== undefined) this.settings.riskPercent = user.ai_trader_risk_percent;
        if (user.ai_trader_max_daily_trades !== undefined) this.settings.maxDailyTrades = user.ai_trader_max_daily_trades;

        // Fetch ALL environment-dependent data now that the environment is known.
        // This is the single entry point for account/positions/trades so they can
        // never be requested with the wrong (default 'demo') environment.
        this.loadAccountInfo();
        this.loadOpenPositions();
        this.loadTodaysLog();
        this.cdr.detectChanges();
      },
      error: () => {
        // Could not read the environment — fall back to the current (default) one so
        // the page is not stuck on a spinner forever.
        this.loadAccountInfo();
        this.loadOpenPositions();
        this.loadTodaysLog();
        this.cdr.detectChanges();
      }
    });
  }

  loadMonitorPairs() {
    this.aiMonitorService.getSettings().subscribe({
      next: (response) => {
        const monitorPairs = response.data?.pairs || [];
        if (monitorPairs.length > 0) {
          this.pairs = monitorPairs;
        }
        this.cdr.detectChanges();
      },
      error: () => {
        this.cdr.detectChanges();
      }
    });
  }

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
        // Surface the real reason (e.g. missing credentials, broker error) instead
        // of a generic message — that string was the only clue the user got.
        const backendMsg =
          err?.error?.error?.message || err?.error?.message || err?.message || '';
        this.accountError = backendMsg
          ? `Could not fetch account info: ${backendMsg}`
          : 'Could not fetch account info.';
        this.cdr.detectChanges();
      },
    });
  }

  /**
   * True when the broker reports no usable funds.
   *
   * Capital.com returns `balance: 0` / `available: 0` for a funded account whose
   * funds have been fully lost, while `deposit` still shows the original amount.
   * Both engines refuse to size a trade against a zero balance, which is why
   * trades were "approved" but never placed.
   */
  isAccountDepleted(): boolean {
    const info = this.accountInfo;
    if (!info) return false;
    return !(info.balance > 0) || !(info.available > 0);
  }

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
          const logEntry = this.tradeLog.find(l => l.positionId === positionId);
          if (logEntry) logEntry.status = 'closed';
          this.loadOpenPositions();
        }
      },
    });
  }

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
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayTrades = trades.filter((t: any) => {
          const entryTime = t.entry_time || t.createdAt;
          if (!entryTime) return false;
          return new Date(entryTime) >= today;
        });
        this.tradeLog = todayTrades.map((t: any) => ({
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

  // Engine log utility
  getEngineLogIcon(log: PriceEngineLogEvent): string {
    switch (log.phase) {
      case 'phase1': return 'fa-location-dot';
      case 'phase2': return 'fa-chart-simple';
      case 'phase3': return 'fa-brain';
      case 'phase4': return 'fa-rocket';
      case 'cooldown': return 'fa-hourglass-half';
      case 'heartbeat': return 'fa-heart-pulse';
      case 'market_closed': return 'fa-moon';
      case 'daily_limit': return 'fa-ban';
      case 'circuit_breaker': return 'fa-shield-halved';
      case 'session_gate': return 'fa-clock';
      default: return 'fa-circle';
    }
  }

  getEngineLogStatusIcon(log: PriceEngineLogEvent): string {
    const success = ['price_in_zone', 'passed', 'candle_in_zone', 'active', 'llm_confirmed', 'trade_executed', 'node_accepted'];
    const fail = ['failed', 'candle_outside_zone', 'inactive', 'llm_rejected', 'execution_failed', 'node_rejected', 'node_override_reject', 'loss_history_blocked', 'news_blocked'];
    if (success.includes(log.status)) return 'fa-circle-check';
    if (fail.includes(log.status)) return 'fa-circle-xmark';
    if (log.status === 'llm_calling') return 'fa-spinner fa-spin';
    if (log.status === 'node_gray_zone') return 'fa-arrows-turn-to-dots';
    if (log.status === 'watching') return 'fa-eye';
    if (log.status === 'loss_history_similar') return 'fa-triangle-exclamation';
    if (log.status === 'activated') return 'fa-triangle-exclamation';
    if (log.status === 'spread_warning') return 'fa-triangle-exclamation';
    if (log.status === 'reset') return 'fa-circle-check';
    if (log.status === 'skipped_spread') return 'fa-circle-xmark';
    if (log.status === 'paused') return 'fa-pause';
    return 'fa-circle';
  }

  getEngineLogStatusClass(log: PriceEngineLogEvent): string {
    const success = ['price_in_zone', 'passed', 'candle_in_zone', 'active', 'llm_confirmed', 'trade_executed', 'node_accepted'];
    const fail = ['failed', 'candle_outside_zone', 'inactive', 'llm_rejected', 'execution_failed', 'node_rejected', 'node_override_reject', 'loss_history_blocked', 'news_blocked'];
    if (success.includes(log.status)) return 'log-success';
    if (fail.includes(log.status)) return 'log-fail';
    if (log.status === 'llm_calling') return 'log-pending';
    if (log.status === 'node_gray_zone') return 'log-pending';
    if (log.status === 'active' && log.phase === 'cooldown') return 'log-warning';
    if (log.status === 'watching') return 'log-info';
    if (log.status === 'loss_history_similar') return 'log-warning';
    if (log.status === 'activated' || log.status === 'spread_warning') return 'log-warning';
    if (log.status === 'reset') return 'log-success';
    if (log.status === 'skipped_spread') return 'log-fail';
    if (log.phase === 'session_gate' || log.status === 'paused') return 'log-fail';
    return 'log-info';
  }

  formatLogTime(timestamp: number): string {
    return new Date(timestamp).toLocaleTimeString('en-US', { hour12: false });
  }

  /** Persist engine logs so they survive page changes / refresh / logout. */
  private persistEngineLogs(): void {
    try {
      localStorage.setItem(this.ENGINE_LOG_STORAGE_KEY, JSON.stringify(this.engineLogs));
    } catch {
      // Quota exceeded / private mode — best-effort, never fatal.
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
   * Recorded by the backend engines themselves, so anything that happened while
   * the user was logged out / away is visible on return. Live entries that
   * arrived after the server snapshot are kept on top.
   */
  private loadServerEngineLogs(): void {
    this.aiTraderService.getEngineLogs().subscribe({
      next: (res) => {
        const bundle: any = res?.data;
        if (!bundle) return;

        const newestServerEngine = bundle.engine?.[0]?.timestamp ?? 0;
        const liveEngine = this.engineLogs.filter(l => (l?.timestamp ?? 0) > newestServerEngine);
        const mergedEngine = [...liveEngine, ...(bundle.engine || [])].slice(0, this.MAX_ENGINE_LOGS);
        if (mergedEngine.length > 0) this.engineLogs = mergedEngine;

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

  // AI Reasoning
  loadAiReasoningHistory() {
    this.aiReasoningLoading = true;
    this.agentService.getAiReasoningHistory().subscribe({
      next: (response) => {
        if (response?.data && Array.isArray(response.data)) {
          this.aiReasoningLogs = response.data.map((log: any) => ({ ...log, expanded: false }));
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

  persistAiReasoningLogs() {
    if (this.aiReasoningLogs.length > 0) {
      this.agentService.saveAiReasoning(this.aiReasoningLogs).subscribe({
        error: (err) => console.warn('[AutoTrader] Failed to persist AI reasoning logs:', err)
      });
    }
  }

  clearAiReasoningLogs() {
    this.aiReasoningLogs = [];
    this.selectedReasoning = null;
    this.showReasoningDetail = false;
    this.agentService.clearAiReasoning().subscribe({
      next: () => this.cdr.detectChanges(),
      error: (err) => {
        console.warn('[AutoTrader] Failed to clear AI reasoning logs:', err);
        this.cdr.detectChanges();
      }
    });
  }

  openReasoningDetail(entry: AiReasoningEntry) {
    this.selectedReasoning = entry;
    this.showReasoningDetail = true;
    this.reasoningChatInput = '';
  }

  closeReasoningDetail() {
    this.showReasoningDetail = false;
    this.selectedReasoning = null;
    this.reasoningChatInput = '';
  }

  askAboutReasoning() {
    if (!this.selectedReasoning || !this.reasoningChatInput.trim()) return;
    const context = this.selectedReasoning;
    const question = this.reasoningChatInput.trim();
    this.reasoningChatInput = '';

    if (!context.chatMessages) context.chatMessages = [];

    const contextualMessage = `[Question about auto-trade AI reasoning]\n` +
      `Pair: ${context.pair}${context.timeframe ? ' (' + context.timeframe + ')' : ''}\n` +
      `Type: ${context.type}\nAI Reasoning: ${context.reasoning?.substring(0, 500)}\n\nMy question: ${question}`;

    context.chatMessages.push({ role: 'user', text: contextualMessage });

    this.agentService.analyze({
      userId: '',
      message: contextualMessage,
      intent: { type: 'market_analysis', pair: context.pair, timeframe: context.timeframe || '15m', userThesis: question },
      context: {
        accountBalance: this.accountInfo?.balance || 10000,
        recentTradesSummary: '',
        disciplineScore: 80,
        dailyTradeCount: this.todayTradeCount,
        dailyMaxTrades: this.settings.maxDailyTrades,
      },
    }).subscribe({
      next: (response) => {
        context.chatMessages!.push({ role: 'mentor', text: response.analysis || 'Analysis complete.' });
        this.persistAiReasoningLogs();
        this.cdr.detectChanges();
      },
      error: (err) => {
        context.chatMessages!.push({ role: 'mentor', text: '❌ Failed to get answer. Please ensure your AI API key is configured.' });
        this.cdr.detectChanges();
      },
    });
  }

  toggleReasoningExpand(entry: AiReasoningEntry) {
    entry.expanded = !entry.expanded;
  }

  getReasoningIcon(entry: AiReasoningEntry): string {
    if (entry.phase === 'phase0') return 'fa-layer-group';
    if (entry.type === 'llm_confirmed') return 'fa-check-circle';
    if (entry.type === 'llm_rejected') return 'fa-times-circle';
    return 'fa-brain';
  }

  getReasoningClass(entry: AiReasoningEntry): string {
    if (entry.type === 'llm_confirmed') return 'reasoning-success';
    if (entry.type === 'llm_rejected') return 'reasoning-fail';
    if (entry.phase === 'phase0') return 'reasoning-info';
    return '';
  }

  getReasoningLabel(entry: AiReasoningEntry): string {
    if (entry.phase === 'phase0') return 'Zone Analysis';
    if (entry.type === 'llm_confirmed') return '✅ Trade Approved';
    if (entry.type === 'llm_rejected') return '❌ Trade Rejected';
    return 'AI Decision';
  }

  getConfidenceClass(confidence?: number): string {
    if (!confidence) return '';
    if (confidence >= 70) return 'high';
    if (confidence >= 50) return 'medium';
    return 'low';
  }

  getStepConclusionClass(conclusion: string): string {
    if (!conclusion) return '';
    const lower = conclusion.toLowerCase();
    if (lower.includes('valid') || lower.includes('confirmed') || lower.includes('passed') || lower.includes('aligned') || lower.includes('✅')) return 'step-success';
    if (lower.includes('invalid') || lower.includes('rejected') || lower.includes('failed') || lower.includes('conflicting') || lower.includes('not') || lower.includes('❌')) return 'step-fail';
    if (lower.includes('weak') || lower.includes('caution') || lower.includes('moderate') || lower.includes('partial') || lower.includes('⚠️')) return 'step-warning';
    return '';
  }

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

  // Left column resize
  startResize(event: MouseEvent): void {
    event.preventDefault();
    this.isResizing = true;
    this.resizeStartX = event.clientX;
    this.resizeStartWidth = this.leftColumnWidth;
    document.body.classList.add('col-resizing');
    document.addEventListener('mousemove', this.onMouseMove);
    document.addEventListener('mouseup', this.onMouseUp);
  }

  private onMouseMove = (event: MouseEvent): void => {
    if (!this.isResizing) return;
    if (this.resizeRafId !== null) return;
    this.resizeRafId = requestAnimationFrame(() => {
      this.resizeRafId = null;
      const delta = event.clientX - this.resizeStartX;
      const newWidth = this.resizeStartWidth + delta;
      this.leftColumnWidth = Math.min(this.MAX_LEFT_WIDTH, Math.max(this.MIN_LEFT_WIDTH, newWidth));
      this.leftColumnCollapsed = false;
      const layoutEl = document.querySelector('.auto-trader-layout') as HTMLElement;
      if (layoutEl) layoutEl.style.setProperty('--left-col-width', `${this.leftColumnWidth}px`);
    });
  };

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

  toggleLeftColumn(): void {
    this.leftColumnCollapsed = !this.leftColumnCollapsed;
    const layoutEl = document.querySelector('.auto-trader-layout') as HTMLElement;
    if (layoutEl) layoutEl.style.setProperty('--left-col-width', this.leftColumnCollapsed ? '0px' : `${this.leftColumnWidth}px`);
  }
}

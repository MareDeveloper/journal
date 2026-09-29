import { Component, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { Subscription } from 'rxjs';
import { TradeService } from '../../core/services/trade.service';
import { AgentService } from '../../core/services/agent.service';
import { AuthService } from '../../core/services/auth.service';
import { Trade } from '../../core/models/trade.model';
import { Navbar } from '../navbar/navbar';
import { Calendar } from './calendar/calendar';

@Component({
  selector: 'app-journal',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar, Calendar],
  templateUrl: './journal.html',
  styleUrl: './journal.scss',
})

export class Journal implements OnInit, OnDestroy {
  trades: Trade[] = [];
  filteredTrades: Trade[] = [];
  /**
   * Trades backing the CALENDAR view and the status-card metrics.
   *
   * Both need the COMPLETE history: the calendar so earlier months render, and the
   * metrics (P&L / win rate / profit factor / best trade) so the numbers are not
   * silently computed from a subset. The list view stays paginated (`pageSize`),
   * so passing `filteredTrades` to either was wrong — it handed them one page.
   */
  allTrades: Trade[] = [];
  loadingAllTrades: boolean = false;
  private allTradesLoadedForAccountType: string | null = null;
  /** Guards against overlapping history fetches (e.g. rapid page/metric refreshes). */
  private allTradesRequest?: Subscription;

  viewMode: 'list' | 'calendar' = 'list';
  searchQuery: string = '';
  private accountTypeSub?: Subscription;
  private currentAccountType: string = 'all';

  // Pagination state
  currentPage: number = 1;
  pageSize: number = 10;
  totalTradesCount: number = 0;
  totalPages: number = 1;
  pageSizeOptions: number[] = [5, 10, 25];

  toggleView() {
    this.viewMode = this.viewMode === 'list' ? 'calendar' : 'list';
    // The calendar needs the FULL trade history, not the current list page.
    if (this.viewMode === 'calendar') {
      this.ensureAllTrades();
    }
  }

  /**
   * Load the COMPLETE trade history for the current account type (once per type).
   *
   * Strapi's REST layer caps `pageSize` at `rest.maxLimit` (100 in config/api.ts),
   * so a single oversized request silently returns a subset — the bug that made
   * earlier calendar months empty AND made the status cards wrong. We page through
   * following the server's own `pageCount`.
   *
   * Both the calendar and `calculateMetrics()` read from this one fetch, so the
   * history is downloaded once instead of on every list-page change.
   */
  private ensureAllTrades(onDone?: () => void): void {
    if (this.allTradesLoadedForAccountType === this.currentAccountType) {
      onDone?.();
      return;
    }

    // Coalesce concurrent callers onto the in-flight download rather than
    // firing duplicate paginated requests.
    if (this.allTradesRequest) {
      this.allTradesRequest.add(() => onDone?.());
      return;
    }

    this.loadingAllTrades = true;
    // Matches journal-backend/config/api.ts → rest.maxLimit.
    const pageSize = 100;
    // Hard stop so a bad/absent `pageCount` can never spin forever.
    const maxPages = 200;
    const collected: Trade[] = [];

    // One Subscription for the whole chain, so it can be torn down in one go and
    // so concurrent callers can attach their callbacks to the same lifetime.
    const chain = new Subscription();
    this.allTradesRequest = chain;

    const finish = (truncated: boolean) => {
      if (truncated) {
        console.warn(
          `[Journal] Trade history truncated at ${maxPages} pages (${collected.length} trades).`
        );
      }
      this.allTrades = collected;
      this.allTradesLoadedForAccountType = this.currentAccountType;
      this.loadingAllTrades = false;
      this.allTradesRequest = undefined;
      this.calculateMetrics();
      this.cdr.detectChanges();
      chain.unsubscribe();
    };

    const fetchPage = (page: number) => {
      const req = this.tradeService
        .getTrades(page, pageSize, this.currentAccountType)
        .subscribe({
          next: (response) => {
            const batch = response.data || [];
            collected.push(...batch);

            const pageCount = response.meta?.pagination?.pageCount ?? 1;
            if (batch.length > 0 && page < pageCount && page < maxPages) {
              fetchPage(page + 1);
              return;
            }
            finish(page >= maxPages && page < pageCount);
          },
          // A failed page must not strand the spinner or discard what we already
          // have — show the metrics for the trades collected so far.
          error: () => finish(false),
        });
      chain.add(req);
    };

    fetchPage(1);
  }

  totalPnL: number = 0;
  winRate: number = 0;
  totalTrades: number = 0;
  profitFactor: number = 0;
  theBestTrade: Trade | null = null;
  theBestTradeInstrument: string = '';

  CalendarDays: {
    date: Date;
    isCurrentMonth: boolean;
    isToday: boolean;
    tradesCount: number;
    totalPnL: number;
    mainEmotion?: string;
  }[] = [];

  currentDate = new Date();
  calendarDay: any[] = [];

  aiPanelOpen: boolean = false;
  aiAnalyzing: boolean = false;
  aiAnalysisResult: string = '';

  constructor(
    public tradeService: TradeService,
    private agentService: AgentService,
    private authService: AuthService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    // Pretplatimo se na account_type promene
    this.accountTypeSub = this.authService.accountType$.subscribe(accountType => {
      this.currentAccountType = accountType;
      // The cached full history belongs to the previous account type.
      this.allTradesLoadedForAccountType = null;
      this.allTrades = [];
      this.loadTrades();
      // Full history drives BOTH the status-card metrics and the calendar, so it
      // must be (re)loaded for every account type — not only when the calendar is
      // visible. This is one paginated download, cached until the type changes.
      this.ensureAllTrades();
    });
  }

  ngOnDestroy() {
    if (this.accountTypeSub) {
      this.accountTypeSub.unsubscribe();
    }
  }

  loadTrades() {
    this.tradeService.getTrades(this.currentPage, this.pageSize, this.currentAccountType).subscribe({
      next: (response) => {
        this.trades = response.data;
        this.totalTradesCount = response.meta?.pagination?.total || this.trades.length;
        this.totalPages = response.meta?.pagination?.pageCount || 1;
        this.filteredTrades = [...this.trades];
        this.totalTrades = this.totalTradesCount; // Use total count from server
        // NOTE: metrics are NOT computed here. They read the full history
        // (`allTrades`), so they must not re-run — or refetch — per page change.
        this.applySearchFilter();
        this.cdr.detectChanges();
      },


      error: () => {}
    });
  }

  /**
   * Recompute the status-card metrics from the COMPLETE trade history.
   *
   * Previously this issued its own `getTrades(1, 500)`, which Strapi's REST layer
   * silently caps at `rest.maxLimit` (100) — so P&L, win rate, profit factor and
   * "best trade" were all computed from at most the 100 most recent trades. It also
   * re-ran on every list-page change, re-downloading that subset each time.
   *
   * Now it reads `allTrades`, the single full-history fetch shared with the
   * calendar (see `ensureAllTrades`), and runs whenever that set is (re)loaded.
   */
  calculateMetrics() {
    const allTrades = this.allTrades || [];

    if (allTrades.length === 0) {
      this.totalPnL = 0;
      this.profitFactor = 0;
      this.winRate = 0;
      this.theBestTrade = null;
      this.theBestTradeInstrument = '';
      return;
    }

    let grossProfit = 0;
    let grossLoss = 0;

    allTrades.forEach((t) => {
      const pnl = Number(this.tradeService.getTradeData(t, 'profit_loss') || 0);
      if (pnl > 0) {
        grossProfit += pnl;
      } else {
        grossLoss += Math.abs(pnl);
      }
    });

    this.totalPnL = grossProfit - grossLoss;
    this.profitFactor = grossLoss === 0 ? grossProfit : grossProfit / grossLoss;

    const winningTrades = allTrades.filter(
      (t) => Number(this.tradeService.getTradeData(t, 'profit_loss')) > 0
    );
    this.winRate = (winningTrades.length / allTrades.length) * 100;

    // Determine the best trade across ALL trades
    this.theBestTrade = allTrades.reduce<Trade | null>((best, current) => {
      const currentPnL = Number(this.tradeService.getTradeData(current, 'profit_loss') || 0);
      const bestPnL = best ? Number(this.tradeService.getTradeData(best, 'profit_loss') || 0) : -Infinity;
      return currentPnL > bestPnL ? current : best;
    }, null);

    this.theBestTradeInstrument = this.theBestTrade
      ? this.tradeService.getTradeData(this.theBestTrade, 'instrument_name') || ''
      : '';
  }

  // ---- Pagination Methods ----

  /** Navigate to a specific page */
  goToPage(page: number) {
    if (page < 1 || page > this.totalPages || page === this.currentPage) return;
    this.currentPage = page;
    this.loadTrades();
  }

  /** Navigate to previous page */
  prevPage() {
    if (this.currentPage > 1) {
      this.goToPage(this.currentPage - 1);
    }
  }

  /** Navigate to next page */
  nextPage() {
    if (this.currentPage < this.totalPages) {
      this.goToPage(this.currentPage + 1);
    }
  }

  /** Change page size */
  onPageSizeChange(newSize: number) {
    this.pageSize = newSize;
    this.currentPage = 1; // Reset to first page
    this.loadTrades();
  }

  /** Helper for template: returns the minimum of two numbers */
  MathMin(a: number, b: number): number {
    return Math.min(a, b);
  }

  /** Generate array of page numbers to display */
  get pageNumbers(): number[] {
    const pages: number[] = [];
    const maxVisible = 5; // Show max 5 page buttons
    
    if (this.totalPages <= maxVisible) {
      for (let i = 1; i <= this.totalPages; i++) {
        pages.push(i);
      }
    } else {
      // Always show first page
      pages.push(1);
      
      let start = Math.max(2, this.currentPage - 1);
      let end = Math.min(this.totalPages - 1, this.currentPage + 1);
      
      // Adjust range if near edges
      if (this.currentPage <= 2) {
        end = Math.min(4, this.totalPages - 1);
      }
      if (this.currentPage >= this.totalPages - 1) {
        start = Math.max(2, this.totalPages - 3);
      }
      
      if (start > 2) {
        pages.push(-1); // Ellipsis marker
      }
      
      for (let i = start; i <= end; i++) {
        pages.push(i);
      }
      
      if (end < this.totalPages - 1) {
        pages.push(-2); // Ellipsis marker
      }
      
      // Always show last page
      pages.push(this.totalPages);
    }
    
    return pages;
  }

  getTagNames(trade: any): string[] {
    const getData = (trade: any, field: string) => trade[field] ?? trade.attributes?.[field];
    const rawTags = getData(trade, 'tags');
    if (!rawTags) return [];
    
    let tagList: any[] = [];
    if (Array.isArray(rawTags)) {
      tagList = rawTags;
    } else if (rawTags.data && Array.isArray(rawTags.data)) {
      tagList = rawTags.data;
    } else if (typeof rawTags === 'object' && rawTags.id) {
      tagList = [rawTags];
    }
    
    return tagList.map((tag: any) => {
      const name = tag.name || tag.attributes?.name || '';
      return String(name).trim();
    }).filter(name => name !== '');
  }

  getSide(trade: any): string {
    const lotSize = this.tradeService.getTradeData(trade, 'lot_size');
    return lotSize > 0 ? 'BUY' : 'SELL';
  }

  applySearchFilter() {
    const query = this.searchQuery.toLowerCase().trim();
    
    if (!query) {
      this.filteredTrades = [...this.trades];
      return;
    }
    
    this.filteredTrades = this.trades.filter(trade => {
      const instrument = (this.tradeService.getTradeData(trade, 'instrument_name') || '').toLowerCase();
      const currency = (this.tradeService.getTradeData(trade, 'currency') || '').toLowerCase();
      const side = this.getSide(trade).toLowerCase();
      const status = (this.tradeService.getTradeData(trade, 'close_reason') || '').toLowerCase();
      const direction = (this.tradeService.getTradeData(trade, 'direction') || '').toLowerCase();
      const preEmotion = (this.tradeService.getTradeData(trade, 'pre_trade_emotion') || '').toLowerCase();
      const postEmotion = (this.tradeService.getTradeData(trade, 'post_trade_emotion') || '').toLowerCase();
      const tagNames = this.getTagNames(trade).map(t => t.toLowerCase());
      
      return (
        instrument.includes(query) ||
        currency.includes(query) ||
        side.includes(query) ||
        status.includes(query) ||
        direction.includes(query) ||
        preEmotion.includes(query) ||
        postEmotion.includes(query) ||
        tagNames.some(tag => tag.includes(query))
      );
    });
  }

  filterTrades(event: any) {
    this.searchQuery = event.target.value;
    this.applySearchFilter();
  }

  clearSearch() {
    this.searchQuery = '';
    this.applySearchFilter();
  }

  toggleAiPanel() {
    this.aiPanelOpen = !this.aiPanelOpen;
    if (this.aiPanelOpen && !this.aiAnalysisResult && !this.aiAnalyzing) {
      this.runAiAnalysis();
    }
  }

  closeAiPanel() {
    this.aiPanelOpen = false;
  }

  runAiAnalysis() {
    const tradesToAnalyze = this.filteredTrades;
    if (tradesToAnalyze.length === 0) return;

    this.aiAnalyzing = true;
    this.aiAnalysisResult = '';

    // Build a condensed summary of trades for the prompt - ograniceno na 250 karaktera
    const tradeSummaries = tradesToAnalyze.map((t, i) => {
      const getData = (trade: any, field: string) => trade[field] ?? trade.attributes?.[field];
      const date = this.tradeService.getTradeDate(t);
      const instrument = getData(t, 'instrument_name') || getData(t, 'currency') || 'Unknown';
      const direction = getData(t, 'direction') || 'N/A';
      const pnl = getData(t, 'profit_loss') || 0;
      const preEmotion = getData(t, 'pre_trade_emotion') || 'N/A';
      const postEmotion = getData(t, 'post_trade_emotion') || 'N/A';
      const tags = this.getTagNames(t).join(', ') || 'None';
      const closeReason = getData(t, 'close_reason') || 'N/A';
      return `Trade ${i+1}: ${date.toLocaleDateString()} | ${instrument} | ${direction} | P&L: $${pnl} | Pre: ${preEmotion} | Post: ${postEmotion} | Tags: [${tags}] | Close: ${closeReason}`;
    }).join('\n');

    const prompt = `You are a professional trading coach analyzing a trader's journal. Analyze the following trades and provide:

1. Overall Summary: Key metrics (total P&L, win rate, avg P&L per trade)
2. Patterns & Insights: What patterns do you notice? (best/worst instruments, emotional patterns, time patterns)
3. Specific Observations: Mention specific trades that stand out (best, worst)
4. Actionable Recommendations: 2-3 specific suggestions for improvement

Be direct, honest and constructive. Maximum 250 words.

TRADES:
${tradeSummaries}`;

    // Koristimo AgentService koji poziva backend /api/agent/analyze
    // Backend izvlaci korisnika iz JWT tokena i API kljuc iz baze
    this.agentService.analyze({
      userId: '',
      message: prompt,
      intent: {
        type: 'performance_report',
        pair: null,
        timeframe: null,
        userThesis: `Analyzing ${tradesToAnalyze.length} trades for performance review`,
        trading_style: 'day_trading'
      },
      context: {
        accountBalance: 0,
        recentTradesSummary: `Analyzing ${tradesToAnalyze.length} trades`,
        disciplineScore: 0,
        dailyTradeCount: 0,
        dailyMaxTrades: 0
      }
    }).subscribe({
      next: (response) => {
        this.aiAnalysisResult = response.analysis || 'No response generated.';
        this.aiAnalyzing = false;
        this.cdr.detectChanges();
      },
      error: () => {
        this.aiAnalysisResult = 'Failed to analyze trades. Please ensure your API key is configured in Settings and try again.';
        this.aiAnalyzing = false;
        this.cdr.detectChanges();
      }
    });
  }
}

import { Component, ElementRef, ViewChild, AfterViewChecked, ChangeDetectorRef, OnDestroy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { Navbar } from '../navbar/navbar';
import { FormsModule } from '@angular/forms';
import { AgentService, AgentRequestPayload, AgentResponse, SetupEvaluation, AnalysisIntent, ChatMessage } from '../../core/services/agent.service';
import { TradeService } from '../../core/services/trade.service';
import { AuthService } from '../../core/services/auth.service';
import { AnalyticsAlertService } from '../../core/services/analytics-alert.service';
import { MonitorAlert } from '../../core/services/ai-monitor.service';
import { Subscription } from 'rxjs';

// ==============================
// DATA MODELS
// ==============================
interface MarketItem {
  pair: string;
  price: number;
  change: number;
  changePercent: number;
  trend: 'bullish' | 'bearish' | 'neutral';
  signal: 'buy' | 'sell' | 'wait';
  status?: 'open' | 'closed';
  locked?: boolean;
}

interface MentorStats {
  totalAnalyses: number;
  approvedRate: number;
  avgWinRate: number;
  streaks: {
    current: number;
    best: number;
  };
}

// ===== AGENT PIPELINE MODELS =====
// Imported from agent.service.ts:
//   AnalysisIntent, AgentRequestPayload, AgentResponse, SetupEvaluation

@Component({
  selector: 'app-analytics',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar, FormsModule],
  templateUrl: './analytics.html',
  styleUrl: './analytics.scss',
})
export class AnalyticsComponent implements AfterViewChecked, OnDestroy {
  Math = Math;
  private refreshInterval: any;
  private tradeRefreshInterval: any;

  /** Subscription for incoming alert from notification bell (non-AI-Trader users) */
  private alertSub: Subscription | null = null;

  constructor(
    private agentService: AgentService,
    private tradeService: TradeService,
    private authService: AuthService,
    private analyticsAlertService: AnalyticsAlertService,
    private cdr: ChangeDetectorRef
  ) {}

  // ===== CHAT =====
  @ViewChild('chatScroll') private chatScroll!: ElementRef;

  chatMessages: ChatMessage[] = [];
  userInput: string = '';
  isAnalyzing: boolean = false;

  // ===== QUICK PROMPTS =====
  quickPrompts: string[] = [
    'Analyze EUR/USD on 4H',
    'Is this a good setup?',
    'What\'s my risk today?',
    'Review my discipline score',
  ];

  // ===== MARKET OVERVIEW (loaded from backend /agent/market-overview) =====
  markets: MarketItem[] = [];
  marketsLoading: boolean = false;

  // ===== SETUP EVALUATIONS =====
  activeSetupIndex: number | null = null;

  setups: SetupEvaluation[] = [];

  /**
   * Track which setup evaluations originated from a notification bell alert.
   * Stores alert ID → setup index, so we can mark them visually with a badge.
   */
  alertOriginatedSetups: Set<number> = new Set();

  // ===== DISCIPLINE STATS (calculated from real trade data) =====
  disciplineScore: number = 0;
  dailyTrades: number = 0;
  maxDailyTrades: number = 3;
  consecutiveWins: number = 0;
  /** Longest winning run anywhere in the history (for context next to the current streak). */
  bestConsecutiveWins: number = 0;
  planAdherence: number = 0;
  totalTradesCount: number = 0;
  overallWinRate: number = 0;
  overallPnL: number = 0;

  // ===== MENTOR STATS =====
  mentorStats: MentorStats = {
    totalAnalyses: 0,
    approvedRate: 0,
    avgWinRate: 0,
    streaks: {
      current: 0,
      best: 0,
    },
  };

  // ==============================
  // LIFECYCLE
  // ==============================
  ngOnInit() {
    // Restore saved chat messages and setup evaluations from backend
    this.loadSavedData();

    // Load live market overview from Capital.com via backend
    this.loadMarketOverview();

    // Load real trade data for discipline & risk dashboard
    this.loadTradeStats();

    // Subscribe to incoming alert from notification bell (for users without AI Trader access)
    this.alertSub = this.analyticsAlertService.pendingAlert$.subscribe((alert) => {
      if (alert) {
        this.handleAlertFromNotificationBell(alert);
        // Clear the pending alert so it doesn't re-trigger on page re-entry
        this.analyticsAlertService.clearPendingAlert();
        this.cdr.detectChanges();
      }
    });

    // Save chat data before page unload
    window.addEventListener('beforeunload', () => this.persistChatData());

    // Auto-refresh market overview every 60 seconds (was 30s — bandwidth
    // optimisation on Render; each call refetches live Capital.com snapshots.
    // A live update on trade execution still arrives instantly via Socket.io).
    this.refreshInterval = setInterval(() => {
      this.loadMarketOverview();
    }, 60000);

    // Auto-refresh trade stats every 120 seconds (was 60s — bandwidth
    // optimisation; fresh data on execution/close arrives via Socket.io
    // trade:executed events driven from the backend).
    this.tradeRefreshInterval = setInterval(() => {
      const accountType = this.authService.getCurrentAccountType();
      const filterAccountType = accountType === 'all' ? 'all' : accountType;
      this.fetchAndCalculateTrades(filterAccountType);
    }, 120000);
  }

  ngAfterViewChecked() {
    this.scrollChatToBottom();
  }

  ngOnDestroy() {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
    }
    if (this.tradeRefreshInterval) {
      clearInterval(this.tradeRefreshInterval);
    }
    if (this.alertSub) {
      this.alertSub.unsubscribe();
    }
    this.persistChatData();
    window.removeEventListener('beforeunload', () => this.persistChatData());
  }

  // ==============================
  // CHAT METHODS
  // ==============================
  addMentorMessage(text: string) {
    this.chatMessages.push({ role: 'mentor', text });
    this.cdr.detectChanges();
  }

  sendMessage() {
    const message = this.userInput.trim();
    if (!message || this.isAnalyzing) return;

    this.chatMessages.push({ role: 'user', text: message });
    this.userInput = '';
    this.isAnalyzing = true;
    this.cdr.detectChanges();

    // Call the backend agent pipeline: Capital.com data + LLM reasoning
    this.generateMentorResponse(message);
  }

  triggerQuickPrompt(prompt: string) {
    this.userInput = prompt;
    this.sendMessage();
  }

  private scrollChatToBottom(): void {
    try {
      if (this.chatScroll?.nativeElement) {
        const el = this.chatScroll.nativeElement;
        setTimeout(() => {
          el.scrollTop = el.scrollHeight;
        }, 50);
      }
    } catch {}
  }

  // ============================================================
  // MARKET OVERVIEW — Loads live data from Capital.com via backend
  // ============================================================
  private loadMarketOverview() {
    this.marketsLoading = true;
    this.cdr.detectChanges();

    this.agentService.getMarketOverview().subscribe({
      next: (response: { data: any[] }) => {
        const snapshots = response.data || [];
        // Backend returns { pair, price, change, changePercent, trend, signal }
        // Status field added via market-hours service
        this.markets = snapshots.map((s: any) => ({
          pair: s.pair,
          price: s.price,
          change: s.change,
          changePercent: s.changePercent,
          trend: s.trend || 'neutral',
          signal: s.signal || 'wait',
          status: s.status || 'closed',
          locked: s.locked || false,
        }));

        this.marketsLoading = false;
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.warn('[Mentor] Failed to load market overview, using fallback:', err);
        // Fallback — show generic cards with loading failed state
        this.markets = [
          { pair: 'EUR/USD', price: 0, change: 0, changePercent: 0, trend: 'neutral', signal: 'wait', status: 'closed' },
          { pair: 'GBP/USD', price: 0, change: 0, changePercent: 0, trend: 'neutral', signal: 'wait', status: 'closed' },
          { pair: 'XAU/USD', price: 0, change: 0, changePercent: 0, trend: 'neutral', signal: 'wait', status: 'closed' },
          { pair: 'USD/JPY', price: 0, change: 0, changePercent: 0, trend: 'neutral', signal: 'wait', status: 'closed' },
        ];
        this.marketsLoading = false;
        this.cdr.detectChanges();
      },
    });
  }

  // ============================================================
  // CHAT PERSISTENCE — Save/load from Strapi DB
  // ============================================================
  private getWelcomeMessage(): string {
    return 'Hello, trader. I am your AI Trading Mentor. I analyze any financial instrument: forex, crypto, commodities, indices, and stocks. I use your custom trading strategies (if defined on the Discipline page) as my primary guide for evaluating setups, and fall back to general technical analysis rules otherwise. I enforce a strict risk-per-trade rule that you added in Trading Settings, if not, I will be strict with 1%, and will never approve a trade that exceeds it.\n\nHow can I help you today? You can ask me for example to:\n\n• Analyze a market: "Analyze EUR/USD on 4H"\n• Evaluate a setup: "Is this a good setup?"\n• Check your risk: "What\'s my risk today?"\n• Review discipline: "Review my discipline score"';
  }

  private loadSavedData() {
    this.agentService.getChatHistory().subscribe({
      next: (response) => {
        if (response?.data) {
          if (response.data.messages && response.data.messages.length > 0) {
            this.chatMessages = response.data.messages;
          } else {
            // First visit — show welcome message
            this.addMentorMessage(this.getWelcomeMessage());
          }

          if (response.data.setups && response.data.setups.length > 0) {
            this.setups = response.data.setups;
          }

          this.cdr.detectChanges();
        }
      },
      error: () => {
        // No saved data found — show welcome message
        this.addMentorMessage(this.getWelcomeMessage());
        this.cdr.detectChanges();
      },
    });
  }

  private persistChatData() {
    if (this.chatMessages.length > 0 || this.setups.length > 0) {
      this.agentService.saveChatData({
        messages: this.chatMessages,
        setups: this.setups,
      }).subscribe({
        error: () => {},
      });
    }
  }

  // ============================================================
  // DISCIPLINE & RISK STATS — Calculated from real trade data
  // ============================================================
  private loadTradeStats() {
    const accountType = this.authService.getCurrentAccountType();
    const filterAccountType = accountType === 'all' ? 'all' : accountType;

    // Try to get maxDailyTrades from user settings (non-blocking)
    this.authService.getCurrentUser().subscribe({
      next: (user: any) => {
        if (user && user.ai_trader_max_daily_trades) {
          this.maxDailyTrades = user.ai_trader_max_daily_trades;
        }
      },
      error: () => {},
    });

    // Always fetch trades regardless of getCurrentUser result
    this.fetchAndCalculateTrades(filterAccountType);
  }

  /** Fetch trades from API and recalculate all discipline stats */
  private fetchAndCalculateTrades(accountTypeFilter: string) {
    this.tradeService.getTrades(1, 500, accountTypeFilter).subscribe({
      next: (response) => {
        const trades = response.data || [];
        this.calculateDisciplineStats(trades);
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.warn('[Analytics] Failed to load trade stats:', err);
        this.cdr.detectChanges();
      },
    });
  }

  private calculateDisciplineStats(trades: any[]) {
    if (!trades || trades.length === 0) return;

    const getData = (trade: any, field: string) => trade[field] ?? trade.attributes?.[field];

    /**
     * Safely extract numeric P&L from a trade, handling:
     * - String values with commas (e.g. "1,234.56")
     * - null/undefined/missing fields
     * - NaN edge cases
     */
    const getPnL = (trade: any): number => {
      const raw = getData(trade, 'profit_loss');
      if (raw === null || raw === undefined || raw === '') return NaN;
      const cleaned = typeof raw === 'string' ? raw.replace(/,/g, '') : String(raw);
      const num = Number(cleaned);
      return isNaN(num) ? NaN : num;
    };

    /**
     * Collapse duplicate rows for the SAME position.
     *
     * A single Capital.com position can exist as more than one journal row (an open
     * and a close record sharing a deal reference, or leftovers from an older sync
     * that did not dedupe). They carry the same `external_id` and the same P&L.
     * Counting both inflates every stat on this dashboard — win rate, P&L, plan
     * adherence and the streak — so collapse by `external_id` first.
     *
     * Rows without an id are kept as-is (nothing to group them by).
     * See journal-backend/scripts/dedupe-journal-trades.js for the data cleanup.
     */
    const dedupeByPosition = (rows: any[]): any[] => {
      const byKey = new Map<string, any>();
      const unkeyed: any[] = [];

      for (const trade of rows) {
        const key = getData(trade, 'external_id');
        if (!key) {
          unkeyed.push(trade);
          continue;
        }
        const existing = byKey.get(String(key));
        if (!existing) {
          byKey.set(String(key), trade);
          continue;
        }
        // Prefer the richer row: one that is closed AND carries exit data is more
        // informative than its open/placeholder twin.
        const score = (t: any) =>
          (String(getData(t, 'status_type') || '').toLowerCase() === 'closed' ? 2 : 0) +
          (getData(t, 'exit_time') ? 1 : 0);
        if (score(trade) > score(existing)) byKey.set(String(key), trade);
      }

      return [...byKey.values(), ...unkeyed];
    };

    const uniqueTrades = dedupeByPosition(trades);

    // All trades (deduplicated, so the counts match the journal's unique positions)
    this.totalTradesCount = uniqueTrades.length;

    // Today's trades
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayTrades = uniqueTrades.filter((t) => {
      const entryTime = getData(t, 'entry_time') || getData(t, 'createdAt');
      if (!entryTime) return false;
      return new Date(entryTime) >= today;
    });
    this.dailyTrades = todayTrades.length;

    // Closed trades with a valid numeric profit_loss
    const closedTrades = uniqueTrades.filter((t) => {
      const pnl = getPnL(t);
      return !isNaN(pnl);
    });

    // Win rate
    let wins = 0;
    let totalPnL = 0;
    closedTrades.forEach((t) => {
      const pnl = getPnL(t);
      totalPnL += pnl;
      if (pnl > 0) wins++;
    });
    this.overallWinRate = closedTrades.length > 0 ? Math.round((wins / closedTrades.length) * 100) : 0;
    this.overallPnL = totalPnL;

    // Consecutive win/loss streak
    // Sort by exit_time descending (most recent first) to find the current streak
    const sortedTrades = [...closedTrades].sort((a, b) => {
      const aTime = getData(a, 'exit_time') || getData(a, 'entry_time') || getData(a, 'createdAt');
      const bTime = getData(b, 'exit_time') || getData(b, 'entry_time') || getData(b, 'createdAt');
      return new Date(bTime).getTime() - new Date(aTime).getTime();
    });

    // Current streak = the count of consecutive wins at the TOP of the
    // most-recent-first list. Walk from newest to oldest and stop at the first
    // non-win; `bestWinStreak` scans the whole history.
    //
    // The previous implementation used a `trackingCurrent` flag that was set to
    // false on the first non-win and NEVER restored — so if the most recent trade
    // was a loss (or breakeven), `consecutiveWins` was permanently pinned to 0 no
    // matter how many wins followed. That is why the card always read "0 trades".
    let currentWinStreak = 0;
    let bestWinStreak = 0;
    let tempWinStreak = 0;
    let currentStreakClosed = false;

    sortedTrades.forEach((t) => {
      const pnl = getPnL(t);

      // Breakeven (pnl === 0) breaks the streak: it is not a win, and from a
      // discipline perspective it stops the winning run.
      if (pnl > 0) {
        tempWinStreak++;
        if (tempWinStreak > bestWinStreak) bestWinStreak = tempWinStreak;
        if (!currentStreakClosed) currentWinStreak = tempWinStreak;
      } else {
        // Loss or breakeven: the current streak has ended (remember its length and
        // never update it again), but keep scanning for `bestWinStreak`.
        currentStreakClosed = true;
        tempWinStreak = 0;
      }
    });

    this.consecutiveWins = currentWinStreak;
    this.bestConsecutiveWins = bestWinStreak;

    // Plan Adherence:
    // Capital.com sync produces close_reason values:
    //   "Manual close"     → Trader chose to close manually (good adherence)
    //   "Stop Loss"        → Hit SL, trade went against plan (poor adherence)
    //   "Take Profit"      → Hit TP, trade followed the plan (good adherence)
    //   undefined/empty    → No close reason data (assume neutral)
    //
    // Adherence scoring:
    //   "Take Profit"      → 100%  (followed the plan perfectly)
    //   "Manual close"     → 80%   (followed the plan, closed manually)
    //   "Stop Loss"        → 30%   (did not follow the plan, SL was hit)
    //   undefined/empty    → 50%   (unknown, neutral)
    //
    // Portfolio average: weighted average of all closed trades

    const tradesWithCloseReason = closedTrades.filter((t) => {
      const reason = getData(t, 'close_reason');
      // Exclude "Still open" as it's a placeholder for open trades, not actual close reason
      return reason !== null && reason !== undefined && reason !== '' &&
             !reason.toLowerCase().includes('still open');
    });

    if (tradesWithCloseReason.length > 0) {
      let totalAdherenceScore = 0;
      tradesWithCloseReason.forEach((t) => {
        const reason = (getData(t, 'close_reason') || '').toLowerCase();
        if (reason.includes('take profit') || reason === 'tp') {
          totalAdherenceScore += 100;
        } else if (reason.includes('manual') || reason.includes('user')) {
          totalAdherenceScore += 80;
        } else if (reason.includes('stop loss') || reason === 'sl') {
          totalAdherenceScore += 30;
        } else {
          totalAdherenceScore += 50; // unknown reason
        }
      });
      this.planAdherence = Math.round(totalAdherenceScore / tradesWithCloseReason.length);
    } else if (closedTrades.length > 0) {
      // Trades exist but none have close_reason — assume neutral
      this.planAdherence = 50;
    } else {
      // No trades at all
      this.planAdherence = 100;
    }

    // Discipline score (composite: win rate weight + plan adherence weight)
    // If user is profitable AND follows the plan → high score
    // If user is profitable but doesn't follow the plan → medium score
    // If user loses money and doesn't follow the plan → low score
    const winRateScore = this.overallWinRate; // 0-100
    const adherenceScore = this.planAdherence; // 0-100
    const tradeCountBonus = Math.min(this.totalTradesCount * 2, 20); // up to +20 for having many trades
    this.disciplineScore = Math.min(Math.round(winRateScore * 0.4 + adherenceScore * 0.4 + tradeCountBonus), 100);

    // Mentor stats (uses same sortedTrades and getPnL)
    // NOTE: this repeated the same `trackingCurrent` defect as the discipline
    // streak above; fixed identically so the two cards cannot disagree.
    let currentStreak = 0;
    let bestStreak = 0;
    let tempStreak = 0;
    let mentorStreakClosed = false;

    sortedTrades.forEach((t) => {
      const pnl = getPnL(t);
      if (pnl > 0) {
        tempStreak++;
        if (tempStreak > bestStreak) bestStreak = tempStreak;
        if (!mentorStreakClosed) currentStreak = tempStreak;
      } else {
        // Loss or breakeven breaks the current run; keep scanning for the best one.
        mentorStreakClosed = true;
        tempStreak = 0;
      }
    });

    this.mentorStats = {
      totalAnalyses: this.totalTradesCount,
      approvedRate: this.overallWinRate,
      avgWinRate: this.overallWinRate,
      streaks: {
        current: currentStreak,
        best: bestStreak,
      },
    };
  }

  // ============================================================
  // AGENT PIPELINE
  //   1. Detect intent
  //   2. Build payload with account context
  //   3. Call backend → fetches Capital.com data → feeds LLM
  //   4. Parse structured JSON → update UI panels
  // ============================================================
  private generateMentorResponse(question: string) {
    const intent = this.detectIntent(question.toLowerCase());
    // Every instrument named in the message (e.g. "CRUDE OIL SPOT and BRENT OIL
    // SPOT"). Sent so the backend can fetch live data for ALL of them.
    const mentionedPairs = this.extractPairsFromQuery(question.toLowerCase());

    const payload: any = {
      userId: 'current-user',
      message: question,
      intent: {
        ...intent,
        // Prefer the full list; fall back to the single detected pair.
        pairs: mentionedPairs.length > 0 ? mentionedPairs : (intent.pair ? [intent.pair] : []),
      },
      context: {
        // Backend now fetches the real account balance from Capital.com
        // These values are still provided for the backend to combine with its own data
        recentTradesSummary: this.getRecentTradesSummary(),
        disciplineScore: this.disciplineScore,
        dailyTradeCount: this.dailyTrades,
        dailyMaxTrades: this.maxDailyTrades,
      },
      // Send current state so backend saves it after analysis
      chatHistory: this.chatMessages,
      setupEvaluations: this.setups,
    };

    this.agentService.analyze(payload).subscribe({
      next: (response: AgentResponse) => {
        this.handleAgentResponse(response);
        this.isAnalyzing = false;

        // Refresh trade stats after analysis (in case a trade was executed/closed
        // via the AI Trader while the mentor was analyzing)
        const accountType = this.authService.getCurrentAccountType();
        const filterAccountType = accountType === 'all' ? 'all' : accountType;
        this.fetchAndCalculateTrades(filterAccountType);

        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('[Mentor] API error:', err);
        if (err.error && err.error.analysis) {
          // Backend returned a structured error message (e.g., "configure your settings")
          this.addMentorMessage(err.error.analysis);
        } else {
          this.addMentorMessage(
            'I\'m having trouble connecting to the server. Please check:\n\n' +
            '• The Strapi backend is running (`npm run develop`)\n' +
            '• Your Capital.com API credentials are configured in Settings\n' +
            '• Your AI API key is set in Settings\n\n' +
            '👉 [Go to Settings](/journal/settings)'
          );
        }
        this.isAnalyzing = false;
        this.cdr.detectChanges();
      },
    });
  }

  /** Handle the structured response from the LLM agent */
  private handleAgentResponse(response: AgentResponse) {
    // Build the mentor message from all available fields
    let message = response.analysis || '';

    if (response.technicalSummary) {
      message += `\n\n📊 Technical Summary:\n${response.technicalSummary}`;
    }

    if (response.calculatedRiskPercentage !== null && response.calculatedRiskPercentage !== undefined) {
      message += `\n\n⚠️ Risk: ${response.calculatedRiskPercentage.toFixed(1)}% of account`;
      if (response.calculatedRiskPercentage > 1) {
        message += ' ❌ **Exceeds 1% max risk!**';
      }
    }

    if (response.mentorFeedback) {
      message += `\n\n💬 Mentor Feedback:\n${response.mentorFeedback}`;
    }

    if (response.actionItems && response.actionItems.length > 0) {
      message += `\n\n📋 Action Items:\n`;
      response.actionItems.forEach((item: string, i: number) => {
        message += `  ${i + 1}. ${item}\n`;
      });
    }

    this.addMentorMessage(message);

    // If the agent evaluated a setup, update the setups panel
    if (response.setupData) {
      const existingIndex = this.setups.findIndex(
        (s) => s.pair === response.setupData?.pair && s.timeframe === response.setupData?.timeframe
      );
      if (existingIndex >= 0) {
        this.setups[existingIndex] = response.setupData;
      } else {
        this.setups.unshift(response.setupData);
      }
      this.cdr.detectChanges();
    }
  }

  // ============================================================
  // INTENT DETECTION — Classifies user query
  // The LLM receives this intent + live market data to respond
  //
  // Now supports ANY financial instrument, not just 4 hardcoded pairs.
  // Uses regex to detect common pair patterns like:
  //   - Standard: EUR/USD, BTC/USD, ADA/USD, SOL/USD, ETH/USD
  //   - Without slash: EURUSD, BTCUSD, ADAUSD
  //   - Named: "bitcoin", "cardano", "ethereum", "gold", "silver"
  //   - Commodities: XAU/USD, XAG/USD, GOLD, SILVER
  //   - Indices: US500, UK100, GER40
  // ============================================================
  private detectIntent(query: string): AnalysisIntent {
    // Step 1: Try to extract any pair name from the query
    // Patterns to detect:
    //   - "xxx/yyy" format (EUR/USD, BTC/USD, ADA/USD, etc.)
    //   - "xxxusd", "xxxeur", "xxxgbp" format (BTCUSD, ADAUSD, etc.)
    //   - Named currencies (bitcoin, ethereum, cardano, gold, silver)
    const pairMatch = this.extractPairFromQuery(query);

    // Common timeframe/analysis keywords
    const wantsAnalysis = query.includes('analyze') || query.includes('analysis') || 
                          query.includes('check') || query.includes('what about') ||
                          query.includes('look at') || query.includes('scan') ||
                          query.includes('how is') || query.includes('price');

    // If we detected a specific pair → market_analysis
    if (pairMatch) {
      return { 
        type: 'market_analysis', 
        pair: pairMatch, 
        timeframe: this.extractTimeframe(query), 
        userThesis: query 
      };
    }

    // Step 2: Intent-based classification (no specific pair detected)
    if (query.includes('setup') || query.includes('evaluate') || query.includes('good trade') || query.includes('should i')) {
      return { type: 'setup_evaluation', pair: null, timeframe: null, userThesis: query };
    }
    if (query.includes('risk') || query.includes('account') || query.includes('position size') || query.includes('lot size')) {
      return { type: 'risk_assessment', pair: null, timeframe: null, userThesis: query };
    }
    if (query.includes('discipline') || query.includes('score') || query.includes('review') || query.includes('how am i doing')) {
      return { type: 'discipline_review', pair: null, timeframe: null, userThesis: query };
    }
    if (query.includes('performance') || query.includes('stats') || query.includes('win rate') || query.includes('how am i')) {
      return { type: 'performance_report', pair: null, timeframe: null, userThesis: query };
    }

    // Step 3: If the user mentions wanting analysis but no specific pair was detected,
    // still send as market_analysis with null pair so LLM can ask what they want
    if (wantsAnalysis) {
      return { type: 'market_analysis', pair: null, timeframe: this.extractTimeframe(query), userThesis: query };
    }

    return { type: 'help', pair: null, timeframe: null, userThesis: query };
  }

  /**
   * Extract any financial pair name from a user query.
   * Supports multiple formats:
   *   - Standard pairs: ADA/USD, BTC/USD, EUR/USD, XAU/USD
   *   - Without slash: ADAUSD, BTCUSD, EURUSD
   *   - Named: "cardano", "bitcoin", "ethereum", "gold", "silver"
   *   - Capital.com format: CS.D.BTCUSD.TODAY.IP
   */
  private extractPairFromQuery(query: string): string | null {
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

    // 3. Named cryptocurrencies (map common names to their standard pair)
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
      'xau': 'XAU/USD',
      'silver': 'XAG/USD',
      'xag': 'XAG/USD',
      'platinum': 'XPT/USD',
      'palladium': 'XPD/USD',
      'copper': 'COPPER',
      // Energy — Capital.com names these "… SPOT"/"… FUTURES"; the backend
      // resolveEpic() handles the display name, so we pass a human name through.
      'brent': 'BRENT OIL SPOT',
      'crude oil': 'CRUDE OIL SPOT',
      'crude': 'CRUDE OIL SPOT',
      'wti': 'CRUDE OIL SPOT',
      'us oil': 'CRUDE OIL SPOT',
      'uk oil': 'BRENT OIL SPOT',
      'natural gas': 'NATURAL GAS',
      'nat gas': 'NATURAL GAS',
      'gas': 'NATURAL GAS',
    };

    // Return the LONGEST matching name so "crude oil" wins over "oil", and
    // "natural gas" over "gas". Longest-first avoids partial-word false hits.
    const commodityNames = Object.keys(commodityMap).sort((a, b) => b.length - a.length);
    for (const name of commodityNames) {
      if (query.includes(name)) {
        return commodityMap[name];
      }
    }

    // 5. Indices (cash indices — Capital.com names them "US 500", "UK 100", …)
    const indexMap: Record<string, string> = {
      'us 500': 'US 500',
      'us500': 'US 500',
      's&p': 'US 500',
      'sp500': 'US 500',
      'nasdaq': 'US TECH 100',
      'us tech': 'US TECH 100',
      'uk 100': 'UK 100',
      'uk100': 'UK 100',
      'ftse': 'UK 100',
      'ger 40': 'GERMANY 40',
      'ger40': 'GERMANY 40',
      'dax': 'GERMANY 40',
    };
    const indexNames = Object.keys(indexMap).sort((a, b) => b.length - a.length);
    for (const name of indexNames) {
      if (query.includes(name)) {
        return indexMap[name];
      }
    }

    return null;
  }

  /**
   * Extract EVERY instrument mentioned in a query (not just the first one).
   * Sentences like "analyse CRUDE OIL SPOT and BRENT OIL SPOT" name two
   * instruments, and can also mix a classic pair with a named commodity.
   * Returns a de-duplicated, upper-cased list preserving the order found.
   */
  private extractPairsFromQuery(query: string): string[] {
    const found: string[] = [];
    const add = (p: string | null) => {
      if (p && !found.includes(p)) found.push(p);
    };

    // Standard "XXX/YYY" pairs (all occurrences)
    for (const m of query.matchAll(/\b([A-Za-z]{2,6})\/([A-Za-z]{2,6})\b/g)) {
      add(m[0].toUpperCase());
    }

    // "XXXUSD"-style tickers (all occurrences)
    for (const m of query.matchAll(/\b([A-Za-z]{2,6})(USD|EUR|GBP|JPY|AUD|NZD|CAD|CHF|USDT|BUSD|DAI)\b/gi)) {
      add(`${m[1].toUpperCase()}/${m[2].toUpperCase()}`);
    }

    // Named instruments — reuse the single-pair resolver so the two stay in sync.
    // We scan name-by-name so multiple named instruments in one query are all caught.
    const namedMap: Record<string, string> = {
      bitcoin: 'BTC/USD', ethereum: 'ETH/USD', cardano: 'ADA/USD', solana: 'SOL/USD',
      ripple: 'XRP/USD', polkadot: 'DOT/USD', dogecoin: 'DOGE/USD', avalanche: 'AVAX/USD',
      chainlink: 'LINK/USD', polygon: 'MATIC/USD', litecoin: 'LTC/USD',
      gold: 'XAU/USD', silver: 'XAG/USD', platinum: 'XPT/USD', palladium: 'XPD/USD',
      copper: 'COPPER',
      brent: 'BRENT OIL SPOT', 'crude oil': 'CRUDE OIL SPOT', crude: 'CRUDE OIL SPOT',
      wti: 'CRUDE OIL SPOT', 'us oil': 'CRUDE OIL SPOT', 'uk oil': 'BRENT OIL SPOT',
      'natural gas': 'NATURAL GAS', 'nat gas': 'NATURAL GAS',
      'us 500': 'US 500', nasdaq: 'US TECH 100', 'uk 100': 'UK 100', 'ger 40': 'GERMANY 40',
    };

    // Sort names longest-first so "crude oil" beats "crude"; among same-length
    // matches, keep the order they appear in the query for a stable result.
    const namedMatches: { pair: string; at: number }[] = [];
    for (const name of Object.keys(namedMap)) {
      const at = query.indexOf(name);
      if (at !== -1) namedMatches.push({ pair: namedMap[name], at });
    }
    namedMatches.sort((a, b) => a.at - b.at);
    for (const m of namedMatches) add(m.pair);

    return found;
  }

  private extractTimeframe(query: string): string {
    if (query.includes('5m') || query.includes('5 min') || query.includes('5min')) return '5m';
    if (query.includes('15m') || query.includes('15 min') || query.includes('15min')) return '15m';
    if (query.includes('4h') || query.includes('4 hour') || query.includes('4hour')) return '4H';
    if (query.includes('1h') || query.includes('1 hour') || query.includes('1hour')) return '1H';
    if (query.includes('daily') || query.includes('1d') || query.includes('1 day')) return '1D';
    return '4H';
  }

  private getRecentTradesSummary(): string {
    return `Win rate: ${this.overallWinRate}%. Total P&L: $${this.overallPnL.toFixed(2)}. Discipline: ${this.disciplineScore}/100. Consecutive wins: ${this.consecutiveWins}.`;
  }

  // ==============================
  // SETUP EXPAND TOGGLE
  // ==============================
  toggleSetup(index: number) {
    this.activeSetupIndex = this.activeSetupIndex === index ? null : index;
  }

  /**
   * Delete a single setup evaluation (from UI + DB)
   */
  deleteSetup(event: Event, index: number) {
    event.stopPropagation();
    this.setups.splice(index, 1);
    if (this.activeSetupIndex === index) {
      this.activeSetupIndex = null;
    } else if (this.activeSetupIndex !== null && index < this.activeSetupIndex) {
      this.activeSetupIndex--;
    }
    this.persistSetupsAndChat();
    this.cdr.detectChanges();
  }

  /**
   * Clear all setup evaluations (from UI + DB)
   */
  clearAllSetups() {
    if (this.setups.length === 0) return;
    
    // Clear frontend
    this.setups = [];
    this.activeSetupIndex = null;
    
    // Clear backend
    this.agentService.clearSetups().subscribe({
      error: (err) => {
        console.warn('[Analytics] Failed to clear setups from DB:', err);
        // Still save empty array locally even if backend fails
        this.persistSetupsAndChat();
      }
    });
    
    this.cdr.detectChanges();
  }

  /** Persist only setups + chat messages (no trading style) */
  private persistSetupsAndChat() {
    this.agentService.saveChatData({
      messages: this.chatMessages,
      setups: this.setups,
    }).subscribe({
      error: () => {},
    });
  }

  // ============================================================
  // ALERT FROM NOTIFICATION BELL — Convert MonitorAlert → SetupEvaluation
  //
  // When a user without AI Trader access clicks on a notification bell alert,
  // the notification bell routes them to /analytics and passes the alert data
  // via AnalyticsAlertService. This method converts the alert into a SetupEvaluation
  // card that displays in the "Setup Evaluations" section.
  //
  // Alert-originated cards show full setup info but WITHOUT execute/dismiss buttons
  // (unlike the AI Trader page). They can still be deleted individually (X button)
  // or cleared all (Clear All button), which are already implemented.
  // ============================================================

  /**
   * Convert a MonitorAlert from the notification bell into a SetupEvaluation
   * and add it to the setups list. The card will show all the available
   * trade setup details (pair, direction, entry zone, SL, TP, reasoning, etc.)
   * and will be marked with an "Alert" badge.
   */
  private handleAlertFromNotificationBell(alert: MonitorAlert) {
    // Build a mentor message so the user sees it in chat too
    const msg = `📨 **Alert from AI Monitor:** ${alert.direction} signal detected on ${alert.pair} (${alert.timeframe}).\n\n` +
      (alert.entryZone ? `Entry Zone: ${alert.entryZone}\n` : '') +
      (alert.stopLoss ? `Stop Loss: ${alert.stopLoss}\n` : '') +
      (alert.takeProfit ? `Take Profit: ${alert.takeProfit}\n` : '') +
      (alert.reasoning ? `\n${alert.reasoning}` : '');

    this.chatMessages.push({ role: 'mentor', text: msg });

    // Convert the alert to a SetupEvaluation and add to the setups list
    const setup: SetupEvaluation = {
      type: `Alert: ${alert.direction} ${alert.pair}`,
      pair: alert.pair,
      timeframe: alert.timeframe,
      direction: alert.direction,
      status: 'pending', // Alert-originated setups show as pending — no approval decision yet
      confidence: alert.confidence || 50,
      reasoning: alert.reasoning || 'AI Monitor detected a potential setup. Please ask the mentor for a detailed evaluation.',
      riskLevel: 'medium',
      entryZone: alert.entryZone || undefined,
      stopLoss: alert.stopLoss || undefined,
      takeProfit: alert.takeProfit || undefined,
      suggestedSize: alert.suggestedSize || undefined,
      riskAmount: alert.riskAmount || undefined,
      fromAlert: true, // Mark as originating from notification bell
    };

    // Check if we already have a setup for this pair+timeframe — if so, update it
    const existingIndex = this.setups.findIndex(
      (s) => s.pair === alert.pair && s.timeframe === alert.timeframe
    );
    if (existingIndex >= 0) {
      this.setups[existingIndex] = setup;
      this.activeSetupIndex = existingIndex;
    } else {
      this.setups.unshift(setup);
      this.activeSetupIndex = 0; // Auto-expand the new alert card
    }

    // Track that this setup originated from an alert
    this.alertOriginatedSetups.add(alert.id);

    // Scroll to top of the setups section to show the new card
    this.cdr.detectChanges();
  }

  /**
   * Check if a setup at the given index originated from a notification bell alert.
   * Used to show an "Alert" badge on cards that came from the notification bell.
   */
  isAlertOriginated(alertId: number | undefined): boolean {
    if (alertId === undefined) return false;
    return this.alertOriginatedSetups.has(alertId);
  }

  // ==============================
  // DISPLAY HELPERS
  // ==============================
  getTrendIcon(trend: string): string {
    switch (trend) {
      case 'bullish': return 'fa-solid fa-arrow-trend-up';
      case 'bearish': return 'fa-solid fa-arrow-trend-down';
      default: return 'fa-solid fa-minus';
    }
  }

  getTrendColor(trend: string): string {
    switch (trend) {
      case 'bullish': return '#10b981';
      case 'bearish': return '#ef4444';
      default: return '#6b7280';
    }
  }

  getSignalClass(signal: string): string {
    switch (signal) {
      case 'buy': return 'signal-buy';
      case 'sell': return 'signal-sell';
      default: return 'signal-wait';
    }
  }

  /** Check if any market is currently open */
  isAnyMarketOpen(): boolean {
    return this.markets.some(m => m.status === 'open');
  }

  getStatusClass(status: string): string {
    switch (status) {
      case 'approved': return 'status-approved';
      case 'rejected': return 'status-rejected';
      default: return 'status-pending';
    }
  }

  getRiskClass(level: string | undefined | null): string {
    switch (level) {
      case 'low': return 'risk-low';
      case 'medium': return 'risk-medium';
      case 'high': return 'risk-high';
      default: return '';
    }
  }
}

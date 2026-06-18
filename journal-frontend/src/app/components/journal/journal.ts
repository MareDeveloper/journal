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
  viewMode: 'list' | 'calendar' = 'list';
  searchQuery: string = '';
  private accountTypeSub?: Subscription;
  private currentAccountType: string = 'all';

  toggleView() {
    this.viewMode = this.viewMode === 'list' ? 'calendar' : 'list';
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
      this.loadTrades();
    });
  }

  ngOnDestroy() {
    if (this.accountTypeSub) {
      this.accountTypeSub.unsubscribe();
    }
  }

  loadTrades() {
    this.tradeService.getTrades(1, 100, this.currentAccountType).subscribe({
      next: (response) => {
        this.trades = response.data;
        this.filteredTrades = [...this.trades];
        this.calculateMetrics();
        this.applySearchFilter();
        this.cdr.detectChanges();
      },
      error: (err) => console.error('Error loading trades', err)
    });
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

  calculateMetrics() {
    if (this.trades.length === 0) return;

    this.totalTrades = this.trades.length;

    let grossProfit = 0;
    let grossLoss = 0;

    this.trades.forEach(t => {
      const pnl = Number(this.tradeService.getTradeData(t, 'profit_loss') || 0);
      if (pnl > 0) {
        grossProfit += pnl;
      } else {
        grossLoss += Math.abs(pnl);
      }
    });

    this.totalPnL = grossProfit - grossLoss;
    this.profitFactor = grossLoss === 0 ? grossProfit : (grossProfit / grossLoss);

    const winningTrades = this.trades.filter(t => Number(this.tradeService.getTradeData(t, 'profit_loss')) > 0);
    this.winRate = (winningTrades.length / this.totalTrades) * 100;

    // Determine the best trade
    this.theBestTrade = this.trades.reduce<Trade | null>((best, current) => {
      const currentPnL = Number(this.tradeService.getTradeData(current, 'profit_loss') || 0);
      const bestPnL = best ? Number(this.tradeService.getTradeData(best, 'profit_loss') || 0) : -Infinity;
      return currentPnL > bestPnL ? current : best;
    }, null);

    if (this.theBestTrade) {
      this.theBestTradeInstrument = this.tradeService.getTradeData(this.theBestTrade, 'instrument_name') || '';
    }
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
      error: (error) => {
        console.error('AI analysis failed:', error);
        this.aiAnalysisResult = 'Failed to analyze trades. Please ensure your API key is configured in Settings and try again.';
        this.aiAnalyzing = false;
        this.cdr.detectChanges();
      }
    });
  }
}

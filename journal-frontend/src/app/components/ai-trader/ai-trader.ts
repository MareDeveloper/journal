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
import { SocketService, PriceEngineLogEvent } from '../../core/services/socket.service';
import { Subscription } from 'rxjs';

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
  private readonly MAX_ENGINE_LOGS = 50;
  private engineLogSub: Subscription | null = null;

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

  // Auto-refresh interval for today's trade log (every 60 seconds)
  private readonly TRADE_LOG_REFRESH_INTERVAL = 60000;
  private tradeLogRefreshTimer: any = null;

  constructor(
    private authService: AuthService,
    private agentService: AgentService,
    private aiTraderService: AiTraderService,
    private tradeService: TradeService,
    private aiMonitorService: AiMonitorService,
    private alertService: AiTraderAlertService,
    private socketService: SocketService,
    private renderer: Renderer2,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    this.isOwner = this.authService.isOwner();

    // Check if user has AI Trader access (owner always has access)
    if (!this.authService.hasAiTraderAccess()) {
      this.errorMessage = 'You do not have access to the AI Trader. Contact the app owner to request access.';
      return;
    }

    // Load settings first — they contain the environment (demo/real)
    // Account info and positions are loaded after settings are received
    this.loadUserSettings();
    this.loadMonitorPairs();
    this.loadMarketData();

    // Set initial CSS variable for left column width (avoids Angular binding reflow)
    const layoutEl = document.querySelector('.ai-trader-layout') as HTMLElement;
    if (layoutEl) {
      layoutEl.style.setProperty('--left-col-width', `${this.leftColumnWidth}px`);
    }
    this.loadTodaysLog();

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
      // Keep only the latest entries
      if (this.engineLogs.length > this.MAX_ENGINE_LOGS) {
        this.engineLogs.pop();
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

    // Auto-refresh today's trade log every 60 seconds so closed trades
    // (synced via Trade Sync CRON) appear without requiring a manual page refresh.
    this.tradeLogRefreshTimer = setInterval(() => {
      this.loadTodaysLog();
    }, this.TRADE_LOG_REFRESH_INTERVAL);
  }

  ngOnDestroy() {
    if (this.alertSub) {
      this.alertSub.unsubscribe();
    }
    if (this.engineLogSub) {
      this.engineLogSub.unsubscribe();
    }
    if (this.tradeLogRefreshTimer) {
      clearInterval(this.tradeLogRefreshTimer);
      this.tradeLogRefreshTimer = null;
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

  loadUserSettings() {
    // Load user settings first, then fetch account info with correct environment
    this.authService.getCurrentUser().subscribe({
      next: (user) => {
        if (user.ai_trader_environment !== undefined) {
          this.settings.environment = user.ai_trader_environment;
        }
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
        // Now load account and positions with the correct environment
        this.loadAccountInfo();
        this.loadOpenPositions();
      },
      error: () => {
        // On error, load with default (demo)
        this.loadAccountInfo();
        this.loadOpenPositions();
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

    this.aiTraderService.getAccountInfo(this.settings.environment).subscribe({
      next: (response) => {
        this.accountInfo = response.data;
        this.loadingAccount = false;
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.loadingAccount = false;
        this.accountError = 'Could not fetch account info. Check your Capital.com API credentials.';
        this.cdr.detectChanges();
      },
    });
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

    // Maximum allowed position size based on account environment.
    // Demo accounts allow larger sizes for testing; real accounts are more conservative.
    // This prevents absurd sizes from the backend's theoretical calculation
    // (which doesn't account for market entry price drift).
    const maxSize = this.accountInfo?.environment === 'demo' ? 10 : 1;

    // Use the backend-calculated suggestedSize if available, otherwise calculate here
    let calculatedSize = alert.suggestedSize || 0;
    let actualRiskAmount = alert.riskAmount || 0;
    let actualRiskPercent = balance > 0 ? (actualRiskAmount / balance) * 100 : 0;

    // Fallback calculation if backend didn't provide the values (legacy alerts)
    if (calculatedSize <= 0) {
      const riskDec = riskPercentSetting / 100;
      const riskAmount = balance * riskDec;
      const priceRisk = Math.abs(entryPrice - sl);
      calculatedSize = priceRisk > 0 
        ? Math.round((riskAmount / priceRisk) * 100) / 100 
        : 0;
      actualRiskAmount = calculatedSize * priceRisk;
      actualRiskPercent = balance > 0 ? (actualRiskAmount / balance) * 100 : 0;
    }

    // ALWAYS apply the maxSize cap, even when suggestedSize came from the backend.
    // The backend calculates suggestedSize based on the theoretical entry price
    // from the AI analysis (e.g. 1.1362), but the actual market entry can differ.
    // Without this cap, absurd sizes like 100 lots can be sent to Capital.com.
    if (calculatedSize > maxSize) {
      const priceRisk = Math.abs(entryPrice - sl);
      calculatedSize = maxSize;
      actualRiskAmount = calculatedSize * priceRisk;
      actualRiskPercent = balance > 0 ? (actualRiskAmount / balance) * 100 : 0;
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
        ? Math.round((riskAmount / priceRisk) * 100) / 100 
        : 0;

      const maxSize = this.accountInfo?.environment === 'demo' ? 10 : 1;
      finalSize = Math.min(finalSize, maxSize);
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
      ? Math.round((riskAmount / priceRisk) * 100) / 100 
      : 0;

    const maxSize = this.accountInfo?.environment === 'demo' ? 10 : 1;
    const finalSize = Math.min(calculatedSize, maxSize);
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
      environment: this.settings.environment,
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

    this.aiTraderService.getOpenPositions(this.settings.environment).subscribe({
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

    this.aiTraderService.closePosition(positionId, this.settings.environment).subscribe({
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
    this.authService.getCurrentUser().subscribe({
      next: () => {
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
      },
      error: () => {
        this.todayTradeCount = 0;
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
      default: return 'fa-circle';
    }
  }

  /**
   * Get status icon (check/cross/pending) for a phase log entry.
   */
  getEngineLogStatusIcon(log: PriceEngineLogEvent): string {
    const successStatuses = ['price_in_zone', 'passed', 'candle_in_zone', 'active', 'llm_confirmed', 'trade_executed'];
    const failStatuses = ['failed', 'candle_outside_zone', 'inactive', 'llm_rejected', 'execution_failed'];

    if (successStatuses.includes(log.status)) return 'fa-circle-check';
    if (failStatuses.includes(log.status)) return 'fa-circle-xmark';
    if (log.status === 'llm_calling') return 'fa-spinner fa-spin';
    return 'fa-circle';
  }

  /**
   * Get CSS status class for a phase log entry.
   */
  getEngineLogStatusClass(log: PriceEngineLogEvent): string {
    const successStatuses = ['price_in_zone', 'passed', 'candle_in_zone', 'active', 'llm_confirmed', 'trade_executed'];
    const failStatuses = ['failed', 'candle_outside_zone', 'inactive', 'llm_rejected', 'execution_failed'];

    if (successStatuses.includes(log.status)) return 'log-success';
    if (failStatuses.includes(log.status)) return 'log-fail';
    if (log.status === 'llm_calling') return 'log-pending';
    if (log.status === 'active' && log.phase === 'cooldown') return 'log-warning';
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
   * Clear engine logs
   */
  clearEngineLogs() {
    this.engineLogs = [];
    this.priceLevelLogsSeen.clear();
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

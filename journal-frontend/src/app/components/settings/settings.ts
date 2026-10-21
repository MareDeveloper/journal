import { Component, OnInit, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Navbar } from '../navbar/navbar';
import { AuthService } from '../../core/services/auth.service';
import { ThemeService, ThemeMode } from '../../core/services/theme.service';
import { AiMonitorService, MonitorSettings } from '../../core/services/ai-monitor.service';
import { AiTraderService, AvailablePair } from '../../core/services/ai-trader.service';
import { Subject, debounceTime, distinctUntilChanged } from 'rxjs';

@Component({
  selector: 'app-settings',
  imports: [CommonModule, RouterModule, Navbar, FormsModule],
  templateUrl: './settings.html',
  styleUrl: './settings.scss',
  standalone: true
})
export class Settings implements OnInit {
  user: any = {};
  activeSection: string = 'profile';
  
  // Super admin / owner check
  isOwner: boolean = false;
  /** Whether user has AI Trader page access (owner always has it) */
  hasAiTraderAccess: boolean = false;

  // Broker Settings
  trading_provider: string = 'None';
  api_key: string = '';
  api_identifier: string = '';
  api_password: string = '';
  account_type: string = 'all';

  // AI Settings
  ai_provider: string = 'gemini';
  ai_api_key: string = '';
  /** Whether user has an API key stored (backend returns hasApiKey) */
  hasAiApiKey: boolean = false;
  /** Whether user has valid Capital.com API credentials configured */
  hasCapitalCredentials: boolean = false;
  /** Static placeholder - no getter to avoid ExpressionChangedAfterItHasBeenCheckedError */
  aiApiKeyPlaceholder: string = 'Enter your Gemini or DeepSeek API Key';

  saveStatus: string = '';

  // Theme
  themeMode: ThemeMode = 'system';
  isDarkModeNow: boolean = false;

  // Trading Settings (AI Trader)
  traderRiskPercent: number = 1.0;
  traderMaxDailyTrades: number = 3;
  traderEnvironment: 'demo' | 'real' = 'demo';
  /** Whether user has Auto-Trade approval (controls visibility of the toggle) */
  hasAutoTradeAccess: boolean = false;
  /** Whether the auto-trader should keep running when the user is logged out */
  autoTraderRunsLoggedOut: boolean = true;

  // News Guard
  /** Block automated entries (PE / Auto-Trader / AI Monitor) around high-impact economic news */
  newsGuardEnabled: boolean = false;
  /** Comma-separated high-impact event filter (e.g. "FOMC, NFP, CPI"). Empty = all high-impact events. */
  newsGuardEventsText: string = '';
  /** Whether the server has a news provider (Finnhub) key configured. */
  newsGuardConfigured: boolean = true;

  // AI Monitor Settings
  monitorSettings: MonitorSettings = {
    enabled: false,
    interval: 30,
    pairs: [],
    timeframe: '15m',
    soundEnabled: true,
    autoExecute: true,
  };

  // Pair management
  /** All available pairs fetched from Capital.com */
  allPairs: string[] = ['EUR/USD', 'GBP/USD', 'XAU/USD', 'USD/JPY'];
  /** Raw pairs data from API (for search/picker) */
  availablePairs: AvailablePair[] = [];
  /** Whether we're loading pairs from Capital */
  loadingPairs: boolean = false;
  /** Error message if pairs fetch failed */
  pairsError: string = '';
  /** Search text for the pair picker dropdown */
  pairSearchText: string = '';
  /** Filtered available pairs for the search dropdown */
  filteredAvailablePairs: AvailablePair[] = [];
  /** Whether the pair picker dropdown is open */
  pairPickerOpen: boolean = false;
  /** Debounced search subject */
  private pairSearchSubject = new Subject<string>();

  // User's custom added pairs (non-default)
  customPairs: string[] = [];

  saveTradingStatus: string = '';
  /**
   * Detail for the save result. The status alone hid failures: the message used to
   * disappear after 3s and never named the value that was (not) stored, so a rejected
   * risk % looked identical to a successful save.
   */
  saveTradingMessage: string = '';

  // Auto-execute user management (owner only)
  /** All registered users fetched from backend */
  allUsers: any[] = [];
  /** IDs of users who are allowed auto-execute */
  autoExecuteUserIds: number[] = [];
  /** IDs of users who have AI Trader access */
  aiTraderAccessUserIds: number[] = [];
  /** IDs of users who have Auto-Trade approval */
  autoTradeAccessUserIds: number[] = [];
  /** Whether users are being loaded */
  loadingUsers: boolean = false;
  /** Error message */
  usersError: string = '';
  
  // Pagination for users table
  usersPage: number = 1;
  usersPageSize: number = 10;
  usersTotalPages: number = 1;

  constructor(
    private authService: AuthService,
    private themeService: ThemeService,
    private aiMonitorService: AiMonitorService,
    private aiTraderService: AiTraderService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    // Ne oslanjaj se na localStorage za isOwner — može biti stale
    // (npr. ako se owner prethodno logovao na ovom browser-u).
    // Uvek čekamo server odgovor u loadUserProfile().
    this.isOwner = false;
    this.hasAiTraderAccess = false;
    this.hasAutoTradeAccess = this.authService.hasAutoTradeAccess();
    this.loadUserProfile();
    this.loadMonitorSettings();
    this.loadAvailablePairs();
    this.themeMode = this.themeService.currentMode;
    this.updateIsDark();

    // Listen for AI Trader access changes (e.g., when owner toggles it)
    this.authService.aiTraderAccess$.subscribe(hasAccess => {
      this.hasAiTraderAccess = hasAccess;
      this.cdr.detectChanges();
    });

    // Listen for Auto-Trade access changes (e.g., when owner approves/revokes it)
    this.authService.autoTradeAccess$.subscribe(hasAccess => {
      this.hasAutoTradeAccess = hasAccess;
      this.cdr.detectChanges();
    });

    // Debounced search for pair picker
    this.pairSearchSubject.pipe(
      debounceTime(200),
      distinctUntilChanged()
    ).subscribe(search => {
      this.filterAvailablePairs(search);
    });
  }

  setTheme(mode: ThemeMode) {
    this.themeMode = mode;
    this.themeService.setThemeMode(mode);
    this.updateIsDark();
  }

  toggleDarkMode() {
    if (this.themeMode === 'system') return;
    const newMode: ThemeMode = this.themeMode === 'dark' ? 'light' : 'dark';
    this.setTheme(newMode);
  }

  private updateIsDark() {
    this.isDarkModeNow = this.themeService.isDark();
  }

  loadUserProfile() {
    this.authService.getCurrentUser().subscribe({
      next: (user) => {
        this.user = user;
        this.trading_provider = user.trading_provider || 'None';
        this.account_type = user.account_type || 'all';
        this.ai_provider = user.ai_provider || 'gemini';
        this.hasAiApiKey = user.hasApiKey || false;
        this.hasCapitalCredentials = user.hasCapitalCredentials || false;

        // Load AI Trader settings
        if (user.ai_trader_risk_percent !== undefined) {
          this.traderRiskPercent = user.ai_trader_risk_percent;
        }
        if (user.ai_trader_max_daily_trades !== undefined) {
          this.traderMaxDailyTrades = user.ai_trader_max_daily_trades;
        }
        if (user.ai_trader_environment !== undefined) {
          this.traderEnvironment = user.ai_trader_environment;
        }
        if (user.auto_trade_runs_logged_out !== undefined) {
          this.autoTraderRunsLoggedOut = user.auto_trade_runs_logged_out;
        }
        if (user.news_guard_enabled !== undefined) {
          this.newsGuardEnabled = user.news_guard_enabled;
        }
        if (user.news_guard_events !== undefined) {
          this.newsGuardEventsText = this.normalizeEventList(user.news_guard_events).join(', ');
        }
        if (user.newsGuardConfigured !== undefined) {
          this.newsGuardConfigured = user.newsGuardConfigured;
        }
        this.hasAutoTradeAccess = user.hasAutoTradeAccess || false;

        // Fetch AI config to check role and API key status
        this.authService.getAiConfig().subscribe({
          next: (config) => {
            // Update owner flag from ai-config response
            this.isOwner = this.authService.isOwner();
            this.hasAiTraderAccess = this.authService.hasAiTraderAccess();
            this.hasAiApiKey = config.hasApiKey;
            this.ai_provider = config.provider || this.ai_provider;
            // Update placeholder to show if key is already stored
            this.aiApiKeyPlaceholder = config.hasApiKey 
              ? 'API key saved (enter new value to change)'
              : 'Enter your Gemini or DeepSeek API Key';
          },
          error: () => {
            // Silent fail - use defaults
          }
        });
      },
    });
  }

  /**
   * Defensive: da li je par futures/wallet kripto varijanta (BTCF/USD, BTCW/USD)?
   * Spot varijanta (BTC/USD) prolazi. Ogledalo backend filtera — ne koristi
   * naivan regex, da ne bi lažno odbacio prave kovanice (npr. WIF/USD, FIL/USD).
   */
  private isFuturesOrWalletCrypto(name: string, epic?: string): boolean {
    const n = String(name || '').toUpperCase().replace(/\s/g, '');
    const ep = String(epic || '').toUpperCase();
    if (n.includes('(WALLET)') || n.includes('WALLET') || n.includes('(FUTURES)') || n.includes('FUTURES')) {
      return true;
    }
    const knownBases = new Set([
      'BTC', 'ETH', 'LTC', 'XRP', 'ADA', 'SOL', 'DOT', 'LINK', 'DOGE', 'AVAX',
      'MATIC', 'XLM', 'TRX', 'XMR', 'EOS', 'DASH', 'XTZ', 'NEO', 'IOTA', 'VET',
      'ALGO', 'UNI', 'PEPE', 'APT', 'SUI', 'ARB', 'OP', 'NEAR', 'ATOM', 'FIL',
      'AAVE', 'CRV', 'SHIB', 'WBTC', 'BCH', 'ETC', 'BTT', 'GTC', 'WIF', 'FLOW',
    ]);
    const quotes = ['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'NZD', 'CAD', 'CHF', 'USDT', 'BUSD', 'DAI'];
    const isFwVariant = (candidate: string): boolean => {
      if (!candidate) return false;
      for (const q of quotes) {
        if (!candidate.endsWith(q)) continue;
        const base = candidate.slice(0, -q.length);
        if (base.length < 3) continue;
        const last = base.slice(-1);
        if (last !== 'F' && last !== 'W') continue;
        if (knownBases.has(base.slice(0, -1))) return true;
      }
      return false;
    };
    const tickerFromName = n.split('/')[0];
    const epCore = ep.replace(/^CS\.D\./, '').replace(/\.(TODAY|SPOT|WEEKLY|MONTHLY)\..*$/, '');
    return isFwVariant(tickerFromName) || isFwVariant(epCore);
  }

  loadAvailablePairs() {
    this.loadingPairs = true;
    this.pairsError = '';

    this.aiTraderService.getAvailablePairs(this.traderEnvironment).subscribe({
      next: (response) => {
        // Defensive filter: ukloni futures/wallet kripto varijante (BTCF/USD,
        // BTCW/USD, ...) čak i ako backend iz bilo kog razloga vrati stari keš.
        // Spot varijante (BTC/USD) prolaze.
        this.availablePairs = (response.data || []).filter(p => !this.isFuturesOrWalletCrypto(p.name, p.epic));
        // Build allPairs string list from available pairs
        this.allPairs = this.availablePairs.map(p => p.name);
        this.loadingPairs = false;
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.loadingPairs = false;
        this.pairsError = 'Could not load pairs from broker. Using defaults.';
        // Keep defaults (already set in declaration)
        this.cdr.detectChanges();
      }
    });
  }

  loadMonitorSettings() {
    this.aiMonitorService.getSettings().subscribe({
      next: (response: { data: MonitorSettings }) => {
        this.monitorSettings = {
          ...response.data,
          autoExecute: this.monitorSettings.autoExecute, // keep existing until user profile loads
        };
      },
      error: () => {
        // Use defaults
      },
    });

    // Also load autoExecute from user profile
    this.authService.getCurrentUser().subscribe({
      next: (user) => {
        if (user.ai_monitor_auto_execute !== undefined) {
          this.monitorSettings.autoExecute = user.ai_monitor_auto_execute;
        }
        this.cdr.detectChanges();
      },
      error: () => {
        // Use defaults
      },
    });
  }

  toggleMonitorPair(event: any, pair: string) {
    if (event.target.checked) {
      this.monitorSettings.pairs = [...this.monitorSettings.pairs, pair];
    } else {
      this.monitorSettings.pairs = this.monitorSettings.pairs.filter((p: string) => p !== pair);
    }
  }

  /**
   * Open the pair picker dropdown
   */
  openPairPicker() {
    this.pairPickerOpen = true;
    this.pairSearchText = '';
    this.filteredAvailablePairs = this.availablePairs;
    this.cdr.detectChanges();
  }

  /**
   * Close the pair picker dropdown
   */
  closePairPicker() {
    this.pairPickerOpen = false;
    this.cdr.detectChanges();
  }

  /**
   * Handle search input in pair picker
   */
  onPairSearchInput(value: string) {
    this.pairSearchSubject.next(value);
  }

  /**
   * Filter available pairs by search text
   */
  filterAvailablePairs(search: string) {
    if (!search) {
      this.filteredAvailablePairs = this.availablePairs;
    } else {
      const q = search.toLowerCase();
      this.filteredAvailablePairs = this.availablePairs.filter(p =>
        p.name.toLowerCase().includes(q) ||
        p.epic.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        (p.displayName && p.displayName.toLowerCase().includes(q))
      );
    }
    this.cdr.detectChanges();
  }

  /**
   * Add a pair from the picker to the monitor list
   */
  addPairFromPicker(pair: AvailablePair) {
    const name = pair.name;

    // Check if already in the list
    if (this.monitorSettings.pairs.includes(name)) {
      this.closePairPicker();
      return;
    }

    // Add to monitor pairs and auto-check it
    this.monitorSettings.pairs = [...this.monitorSettings.pairs, name];

    // Also add to allPairs if it's not there
    if (!this.allPairs.includes(name)) {
      this.allPairs = [...this.allPairs, name];
      this.allPairs.sort();
    }

    this.closePairPicker();
  }

  /**
   * Add a custom pair that is not in the dropdown.
   * Searches Capital.com for the correct ticker name before saving.
   * For example, if user types "Bitcoin/USD", it tries to find "BTC/USD".
   * 
   * Now with backwards-compatible display name mapping:
   * - "BTC/USD" -> already in normalized ticker format, but may not be in dropdown
   *   because the dropdown uses Capital.com names like "Bitcoin / US Dollar"
   *   (but now the backend normalizes them to "BTC/USD"! So it should work.)
   * - "BITCOIN/USD" -> full name, search Capital.com -> "BTC/USD"
   * - "Bitcoin / US Dollar" -> Capital.com display name, search Capital.com -> "BTC/USD"
   */
  addCustomPair(customName: string) {
    const raw = customName.trim().toUpperCase();
    if (!raw || this.monitorSettings.pairs.includes(raw)) return;

    // Odbij futures/wallet kripto varijante (BTCF/USD, BTCW/USD, ...) — koristi
    // spot par (npr. BTC/USD umesto BTCF/USD).
    if (this.isFuturesOrWalletCrypto(raw)) {
      this.pairsError = `"${raw}" is a futures/wallet crypto pair — use the spot pair instead (e.g. BTC/USD), not BTCF/BTCW.`;
      return;
    }

    // Normalize the input first: try to match against already-loaded availablePairs
    // This handles the case where the user types "BTC/USD" and it already exists
    // in our pairs list (because the backend now normalizes names)
    const cleanInput = raw.replace(/\s*\/\s*/g, '/');
    
    // Check if we already have this pair in our loaded available pairs
    const existingMatch = this.availablePairs.find(p => 
      p.name === cleanInput || 
      p.name.replace('/', '') === cleanInput.replace('/', '') ||
      p.epic.toLowerCase() === cleanInput.replace('/', '').toLowerCase()
    );
    
    if (existingMatch) {
      // Already in the list — just add it
      const pairName = existingMatch.name;
      if (!this.monitorSettings.pairs.includes(pairName)) {
        this.monitorSettings.pairs = [...this.monitorSettings.pairs, pairName];
        if (!this.allPairs.includes(pairName)) {
          this.allPairs = [...this.allPairs, pairName];
          this.allPairs.sort();
        }
      }
      this.pairSearchText = '';
      this.closePairPicker();
      return;
    }

    // Check if this looks like a "full name" pair (e.g., "BITCOIN/USD", "GOLD/USD")
    // vs a ticker pair (e.g., "BTC/USD", "ETH/USD", "WBTC/USD").
    const parts = cleanInput.split('/');
    const baseName = parts[0];
    
    const isFullName = baseName.length > 5 || 
      ['BITCOIN', 'ETHEREUM', 'LITECOIN', 'RIPPLE', 'CARDANO', 'POLKADOT', 'CHAINLINK', 
       'SOLANA', 'AVALANCHE', 'POLYGON', 'STELLAR', 'TRON', 'MONERO', 'EOS', 'DASH',
       'TEZOS', 'NEO', 'IOTA', 'VECHAIN', 'ALGORAND', 'FTX', 'UNISWAP', 'PEPE',
       'DOGECOIN', 'SHIBA', 'LIDO', 'APECOIN', 'NEAR', 'ARBITRUM', 'OPTIMISM',
       'BITCOIN CASH', 'BITCOIN SV', 'GOLD', 'SILVER', 'PLATINUM', 'PALLADIUM',
       'S&P', 'NASDAQ', 'DOW', 'RUSSELL', 'DAX', 'FTSE', 'NIKKEI', 'HANG SENG',
       'EURO', 'BRITISH', 'JAPANESE', 'AUSTRALIAN', 'CANADIAN', 'SWISS', 'NEW ZEALAND',
       'APPLE', 'TESLA', 'MICROSOFT', 'AMAZON', 'GOOGLE', 'META', 'NETFLIX',
       'DXY', 'VIX'].some(name => baseName.includes(name) || name.includes(baseName));

    if (isFullName) {
      // Try to find the correct ticker on Capital.com
      this.aiTraderService.getAvailablePairs(this.traderEnvironment, raw, '').subscribe({
        next: (response) => {
          const found = response.data;
          if (found && found.length > 0) {
            const bestMatch = found[0];
            const matchName = bestMatch.name;
            
            if (!this.monitorSettings.pairs.includes(matchName)) {
              this.monitorSettings.pairs = [...this.monitorSettings.pairs, matchName];
              if (!this.allPairs.includes(matchName)) {
                this.allPairs = [...this.allPairs, matchName];
                this.allPairs.sort();
              }
            }
          } else {
            // No match found — save as-is (user may be adding an exotic pair)
            this.monitorSettings.pairs = [...this.monitorSettings.pairs, cleanInput];
            if (!this.allPairs.includes(cleanInput)) {
              this.allPairs = [...this.allPairs, cleanInput];
              this.allPairs.sort();
            }
          }
          this.pairSearchText = '';
          this.closePairPicker();
        },
        error: () => {
          // Fallback: save as-is if API fails
          this.monitorSettings.pairs = [...this.monitorSettings.pairs, cleanInput];
          if (!this.allPairs.includes(cleanInput)) {
            this.allPairs = [...this.allPairs, cleanInput];
            this.allPairs.sort();
          }
          this.pairSearchText = '';
          this.closePairPicker();
        },
      });
    } else {
      // Looks like a valid ticker (e.g., "BTC/USD", "ETH/USD")
      // Save directly — the backend's improved resolveEpic() will find it
      this.monitorSettings.pairs = [...this.monitorSettings.pairs, cleanInput];
      if (!this.allPairs.includes(cleanInput)) {
        this.allPairs = [...this.allPairs, cleanInput];
        this.allPairs.sort();
      }
      this.pairSearchText = '';
      this.closePairPicker();
    }
  }

  /**
   * Remove a pair from the monitor list entirely
   */
  removeMonitorPair(pair: string) {
    this.monitorSettings.pairs = this.monitorSettings.pairs.filter((p: string) => p !== pair);

    // Don't remove from allPairs — it can always be re-enabled
  }

  setSection(section: string) {
    // Only allow AI section if user is the owner
    if (section === 'ai' && !this.isOwner) {
      return;
    }
    this.activeSection = section;
  }

  saveChanges() {
    this.saveStatus = 'saving';
    this.cdr.detectChanges();

    const updateData: any = {
      trading_provider: this.trading_provider,
      account_type: this.account_type,
    };

    // Only send broker credentials if not empty (to avoid overwriting with empty string)
    if (this.api_key) updateData.api_key = this.api_key;
    if (this.api_identifier) updateData.api_identifier = this.api_identifier;
    if (this.api_password) updateData.api_password = this.api_password;

    // AI fields are ONLY sent when the AI Settings section is active (owner only).
    // When saving from Broker Settings (profile section), they are intentionally excluded
    // to prevent non-owner users from hitting the "Only the app owner can update
    // AI settings" error.
    if (this.activeSection === 'ai') {
      if (this.ai_provider !== undefined) updateData.ai_provider = this.ai_provider;
      if (this.ai_api_key) updateData.ai_api_key = this.ai_api_key;
    }

    this.authService.updateProfile(updateData).subscribe({
      next: () => {
        this.saveStatus = 'success';
        
        // Update hasApiKey if we sent an API key
        if (this.ai_api_key) {
          this.hasAiApiKey = true;
          this.ai_api_key = ''; // Clear only if we sent it (safe to do here)
        }
        this.api_key = '';
        this.api_identifier = '';
        this.api_password = '';
        
        // Update local values for dropdowns
        this.user.trading_provider = this.trading_provider;
        this.user.account_type = this.account_type;
        this.user.ai_provider = this.ai_provider;

        // Update placeholder to show key is stored
        this.aiApiKeyPlaceholder = 'API key saved (enter new value to change)';
        
        // Use setTimeout for status message only (not for data changes)
        setTimeout(() => {
          this.saveStatus = '';
          this.cdr.detectChanges();
        }, 3000);
      },
      error: () => {
        this.saveStatus = 'error';
        this.cdr.detectChanges();
        setTimeout(() => {
          this.saveStatus = '';
          this.cdr.detectChanges();
        }, 3000);
      }
    });
  }

  /**
   * Normalize a news-guard event list into an uppercase string array.
   * Accepts a value from the server (array | JSON-encoded array | comma-separated
   * string) or the raw text from the input field. Never throws.
   */
  private normalizeEventList(raw: any): string[] {
    if (raw === null || raw === undefined) return [];
    let list: any[] = [];
    if (Array.isArray(raw)) {
      list = raw;
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return [];
      try {
        const parsed = JSON.parse(trimmed);
        list = Array.isArray(parsed) ? parsed : String(parsed).split(',');
      } catch {
        // Not JSON → treat as a comma-separated list.
        list = trimmed.split(',');
      }
    }
    return list.map((e) => String(e).trim().toUpperCase()).filter(Boolean);
  }

  saveTradingSettings() {
    this.saveTradingStatus = 'saving';
    this.saveTradingMessage = '';
    this.cdr.detectChanges();

    // Save AI Trader settings + autoExecute via user profile
    const updateData: any = {
      ai_trader_risk_percent: this.traderRiskPercent,
      ai_trader_max_daily_trades: this.traderMaxDailyTrades,
      ai_trader_environment: this.traderEnvironment,
      ai_monitor_auto_execute: this.monitorSettings.autoExecute,
      auto_trade_runs_logged_out: this.autoTraderRunsLoggedOut,
      // News Guard (high-impact economic news filter)
      news_guard_enabled: this.newsGuardEnabled,
      news_guard_events: this.normalizeEventList(this.newsGuardEventsText),
    };

    // Save monitor settings via monitor API
    this.aiMonitorService.updateSettings(this.monitorSettings).subscribe({
      next: () => {
        // Also save AI Trader settings + autoExecute
        this.authService.updateProfile(updateData).subscribe({
          next: () => {
            // ⚠️ Do NOT trust the form values — re-read what the server actually stored.
            // A silently failed save used to leave the UI showing one risk % while the
            // engines sized positions from another (1% shown, 1.5% stored).
            this.loadUserProfile();
            this.saveTradingStatus = 'success';
            this.saveTradingMessage = `Saved. Risk per trade: ${this.traderRiskPercent}%`;
            setTimeout(() => {
              this.saveTradingStatus = '';
              this.saveTradingMessage = '';
              this.cdr.detectChanges();
            }, 8000);
          },
          error: (err) => {
            // Round 1 (monitor settings) succeeded; be explicit that Trading Settings did not.
            this.saveTradingStatus = 'error';
            this.saveTradingMessage =
              'Trading Settings were NOT saved: ' +
              (err?.error?.error?.message || err?.error?.message || err?.message || 'unknown error');
            this.cdr.detectChanges();
            setTimeout(() => {
              this.saveTradingStatus = '';
              this.saveTradingMessage = '';
              this.cdr.detectChanges();
            }, 8000);
          }
        });
      },
      error: (err) => {
        this.saveTradingStatus = 'error';
        this.saveTradingMessage =
          'Trade monitor settings were NOT saved: ' +
          (err?.error?.error?.message || err?.error?.message || err?.message || 'unknown error');
        this.cdr.detectChanges();
        setTimeout(() => {
          this.saveTradingStatus = '';
          this.saveTradingMessage = '';
          this.cdr.detectChanges();
        }, 8000);
      },
    });
  }

  // ===== Auto-Execute User Management (Owner only) =====

  loadUsers() {
    if (!this.isOwner) return;
    this.loadingUsers = true;
    this.usersError = '';

    this.authService.getAllUsers().subscribe({
      next: (response) => {
        this.allUsers = response.data || [];
        this.loadingUsers = false;
        this.usersTotalPages = Math.max(1, Math.ceil(this.allUsers.length / this.usersPageSize));
        this.usersPage = 1;
        // Fetch current access lists
        this.authService.getCurrentUser().subscribe({
          next: (ownerUser) => {
            if (ownerUser.ai_monitor_auto_execute_users) {
              this.autoExecuteUserIds = ownerUser.ai_monitor_auto_execute_users;
            }
            if (ownerUser.ai_trader_access_users) {
              this.aiTraderAccessUserIds = ownerUser.ai_trader_access_users;
            }
            if (ownerUser.ai_auto_trade_users) {
              this.autoTradeAccessUserIds = ownerUser.ai_auto_trade_users;
            }
            this.cdr.detectChanges();
          },
          error: () => {
            this.cdr.detectChanges();
          }
        });
      },
      error: (err) => {
        this.loadingUsers = false;
        this.usersError = 'Failed to load users: ' + (err.message || 'Unknown error');
        this.cdr.detectChanges();
      }
    });
  }

  isAutoExecuteEnabled(user: any): boolean {
    return this.autoExecuteUserIds.includes(user.id);
  }

  toggleUserAutoExecute(user: any, event: any) {
    const allow = event.target.checked;
    this.authService.toggleAutoExecute(user.id, allow).subscribe({
      next: (response) => {
        this.autoExecuteUserIds = response.allowedUsers || [];
        this.cdr.detectChanges();
      },
      error: (err) => {
        // Revert the checkbox
        event.target.checked = !allow;
        this.usersError = 'Failed to update: ' + (err.message || 'Unknown error');
        this.cdr.detectChanges();
      }
    });
  }

  // ===== AI Trader Access Management (Owner only) =====

  isAiTraderAccessEnabled(user: any): boolean {
    return this.aiTraderAccessUserIds.includes(user.id);
  }

  toggleUserAiTraderAccess(user: any, event: any) {
    const allow = event.target.checked;
    this.authService.toggleAiTraderAccess(user.id, allow).subscribe({
      next: (response) => {
        this.aiTraderAccessUserIds = response.accessUsers || [];
        this.cdr.detectChanges();
      },
      error: (err) => {
        // Revert the checkbox
        event.target.checked = !allow;
        this.usersError = 'Failed to update: ' + (err.message || 'Unknown error');
        this.cdr.detectChanges();
      }
    });
  }

  // ===== Auto-Trade Access Management (Owner only) =====

  isAutoTradeEnabled(user: any): boolean {
    return this.autoTradeAccessUserIds.includes(user.id);
  }

  toggleUserAutoTrade(user: any, event: any) {
    const allow = event.target.checked;
    this.authService.toggleAutoTradeAccess(user.id, allow).subscribe({
      next: (response) => {
        this.autoTradeAccessUserIds = response.autoTradeUsers || [];
        this.cdr.detectChanges();
      },
      error: (err) => {
        // Revert the checkbox
        event.target.checked = !allow;
        this.usersError = 'Failed to update: ' + (err.message || 'Unknown error');
        this.cdr.detectChanges();
      }
    });
  }

  // ===== Pagination =====

  get paginatedUsers(): any[] {
    if (this.allUsers.length === 0) return [];
    const start = (this.usersPage - 1) * this.usersPageSize;
    const end = start + this.usersPageSize;
    return this.allUsers.slice(start, end);
  }

  get usersPaginationPages(): number[] {
    const pages: number[] = [];
    for (let i = 1; i <= this.usersTotalPages; i++) {
      pages.push(i);
    }
    return pages;
  }

  goToUsersPage(page: number) {
    if (page < 1 || page > this.usersTotalPages) return;
    this.usersPage = page;
    this.cdr.detectChanges();
  }

  prevUsersPage() {
    this.goToUsersPage(this.usersPage - 1);
  }

  nextUsersPage() {
    this.goToUsersPage(this.usersPage + 1);
  }
}


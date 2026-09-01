import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, BehaviorSubject } from 'rxjs';
import { environment } from '../../../environments/environment';

// ==============================
// MODELS — Learned Pattern (Playbook / Anti-Patterns)
// ==============================

export type PatternType = 'winning_setup' | 'anti_pattern' | 'trade_rule';
export type PatternSeverity = 'warning' | 'block';
export type PatternSource = 'historical' | 'ai_review_extract' | 'backtest' | 'user_feedback';
export type PatternActor = 'ai' | 'user';
export type PatternStatus = 'pending' | 'approved' | 'rejected';

export interface LearnedPattern {
  id: number | string;
  documentId?: string;
  pattern_type?: PatternType;
  title: string;
  description?: string;
  category?: string;
  conditions?: any;
  status?: PatternStatus;
  meta?: {
    source?: string;
    count?: number;
    winRate?: number;
    avgR?: number;
    avgRR?: number;
    totalPnl?: number;
    lastFive?: number[];
    avgPnl?: number;
    pair?: string;
    timeframe?: string;
    patterns?: Array<{ sig?: SetupSignature; key?: string; reason?: string; when?: string }>;
  } & Record<string, any>;
  source?: PatternSource;
  severity?: PatternSeverity;
  enabled?: boolean;
  lastTriggeredAt?: string;
  actor?: PatternActor;
  createdAt?: string;
  updatedAt?: string;
}

export interface LearningProfile {
  estimatedWinRate?: number;
  historicalAvgR?: number;
  sampleSize?: number;
  sessionPnl?: Record<string, any>;
  topRecurringMistake?: string | null;
  lastUpdated?: number;
  learningSummary?: string;
}

export interface RefreshResult {
  profile?: LearningProfile;
  winningSetups?: number;
  antiPatterns?: number;
}

// ==============================
// MODELS — Backtest
// ==============================

export interface SetupSignature {
  strategy: string;
  pair: string;
  timeframe: string;
  direction: 'BUY' | 'SELL';
  lookbackBars: number;
  paPattern: string;
  volumeRatio: number;
  atrPercent: number;
  trend: 'bullish' | 'bearish' | 'neutral';
  context?: string;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  riskReward: number;
  note?: string;
}

export interface BacktestSignal {
  entryTime: number;
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  rMultiple: number;
  partialHit: boolean;
  partialTpUsed: boolean;
  heldBars: number;
  outcome: 'TP' | 'SL' | 'BE' | 'open';
  signature?: SetupSignature;
  reason?: string;
  signatureKey?: string;
  riskAmountUsd?: number;
  positionSize?: number;
  pnlUsd?: number;
  entryReason?: string;
  exitPrice?: number;
  maxFavorableR?: number;
  maxAdverseR?: number;
  touchedPartialFirst?: boolean;
}

export interface BacktestStats {
  strategy: string;
  pair: string;
  timeframe: string;
  days: number;
  trades: number;
  winRate: number;
  avgR: number;
  expectancy: number;
  profitFactor: number;
  maxDrawdown: number;
  avgHoldingBars: number;
  partialTpEnabled: boolean;
  signals: BacktestSignal[];
  accountBalance?: number;
  riskPercent?: number;
  netPnlUsd?: number;
  endingBalance?: number;
}

export interface BacktestResult {
  runAt: number;
  pair: string;
  timeframe: string;
  strategy: string;
  stats: BacktestStats;
}

export interface BacktestStatusEvent {
  status: 'running' | 'done' | 'error' | 'stopping' | 'stopped';
  pair?: string;
  timeframe?: string;
  error?: string;
}

/** Lightweight summary of a pattern awaiting user approval (used by the bell). */
export interface PendingPatternSummary {
  id: number | string;
  documentId?: string;
  pattern_type?: PatternType;
  title: string;
  category?: string;
  source?: string;
  severity?: string;
  createdAt?: string;
}

@Injectable({
  providedIn: 'root',
})
export class PlaybookService {
  private apiUrl = environment.apiUrl;

  /** Patterns awaiting user approval (for the notification bell). */
  private pendingPatternsSource = new BehaviorSubject<PendingPatternSummary[]>([]);
  pendingPatterns$ = this.pendingPatternsSource.asObservable();

  constructor(private http: HttpClient) {}

  // ===== Learned Patterns =====

  /** GET /learned-pattern/pending — lightweight pending-approval list for the bell. */
  getPendingPatterns(): Observable<{ data: PendingPatternSummary[]; count: number }> {
    return this.http.get<{ data: PendingPatternSummary[]; count: number }>(
      `${this.apiUrl}/learned-pattern/pending`
    );
  }

  /** Refresh the in-memory pending-patterns list used by the notification bell. */
  refreshPendingPatterns() {
    this.getPendingPatterns().subscribe({
      next: (res) => {
        this.pendingPatternsSource.next(res.data || []);
      },
      error: () => {
        this.pendingPatternsSource.next([]);
      },
    });
  }

  /** GET /learned-pattern/mine — list user's patterns (optionally filtered) */
  listPatterns(params?: { type?: PatternType; enabled?: boolean }): Observable<{ data: LearnedPattern[] }> {
    let url = `${this.apiUrl}/learned-pattern/mine`;
    const qs: string[] = [];
    if (params?.type) qs.push(`type=${params.type}`);
    if (params?.enabled !== undefined) qs.push(`enabled=${params.enabled}`);
    if (qs.length) url += '?' + qs.join('&');
    return this.http.get<{ data: LearnedPattern[] }>(url);
  }

  /** POST /learned-pattern — create / upsert a pattern (e.g. manual trade rule) */
  createPattern(payload: Partial<LearnedPattern>): Observable<{ data: LearnedPattern }> {
    return this.http.post<{ data: LearnedPattern }>(`${this.apiUrl}/learned-pattern`, payload);
  }

  /** PUT /learned-pattern/:id — update a pattern (enable/disable, severity, meta) */
  updatePattern(id: string | number, payload: Partial<LearnedPattern>): Observable<{ data: LearnedPattern }> {
    return this.http.put<{ data: LearnedPattern }>(`${this.apiUrl}/learned-pattern/${id}`, payload);
  }

  /**
   * DELETE /learned-pattern/:id — delete a single pattern.
   */
  deletePattern(id: string | number): Observable<{ ok: boolean }> {
    return this.http.delete<{ ok: boolean }>(`${this.apiUrl}/learned-pattern/${id}`);
  }

  /** DELETE /learned-pattern/reset — clear all patterns / learning memory */
  resetMemory(): Observable<{ ok: boolean; message?: string }> {
    return this.http.delete<{ ok: boolean; message?: string }>(`${this.apiUrl}/learned-pattern/reset`);
  }

  /** POST /learned-pattern/refresh — recompute learning profile + mine patterns from journal */
  refreshMemory(): Observable<{ data: RefreshResult }> {
    return this.http.post<{ data: RefreshResult }>(`${this.apiUrl}/learned-pattern/refresh`, {});
  }

  // ===== Learning Profile =====

  /** The learning_profile JSON is persisted on the user via getCurrentUser() in AuthService. */
  parseProfile(raw: any): LearningProfile {
    if (!raw) return {};
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch {
        return {};
      }
    }
    return raw as LearningProfile;
  }

  // ===== Backtest =====

  /** GET /backtest/pairs — user's monitored pairs (max 2) */
  getPairs(): Observable<{ data: string[]; max: number }> {
    return this.http.get<{ data: string[]; max: number }>(`${this.apiUrl}/backtest/pairs`);
  }

  /** GET /backtest/result — last saved backtest result */
  getResult(): Observable<{ data: BacktestResult | null }> {
    return this.http.get<{ data: BacktestResult | null }>(`${this.apiUrl}/backtest/result`);
  }

  /** POST /backtest/run — run a backtest for a pair + strategy */
  runBacktest(payload: { pair: string; timeframe: string; strategyId: string }): Observable<{ data: BacktestStats | null; stopped?: boolean }> {
    return this.http.post<{ data: BacktestStats | null; stopped?: boolean }>(`${this.apiUrl}/backtest/run`, payload);
  }

  /** POST /backtest/stop — ask the running backtest to abort (mutual-exclusion release) */
  stopBacktest(): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.apiUrl}/backtest/stop`, {});
  }

  /** GET /backtest/live-status — whether live auto-trading is active / paused. */
  getLiveStatus(): Observable<{
    ok: boolean;
    liveActive: boolean;
    priceEngineActive: boolean;
    autoTraderRunning: boolean;
    userPaused: boolean;
    pauseReason: string | null;
    backtestRunning: boolean;
  }> {
    return this.http.get<any>(`${this.apiUrl}/backtest/live-status`);
  }

  /** POST /backtest/pause-live — pause live auto-trading so a backtest can run. */
  pauseLive(): Observable<{ ok: boolean; userPaused: boolean }> {
    return this.http.post<{ ok: boolean; userPaused: boolean }>(`${this.apiUrl}/backtest/pause-live`, {});
  }

  /** POST /backtest/resume-live — resume live auto-trading after pausing it. */
  resumeLive(): Observable<{ ok: boolean; userPaused: boolean }> {
    return this.http.post<{ ok: boolean; userPaused: boolean }>(`${this.apiUrl}/backtest/resume-live`, {});
  }
}

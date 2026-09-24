import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';

/** Jedna zona u AI nacrtu — uvek sa objašnjenjem na kom nivou leži. */
export interface ScoutZone {
  min: number;
  max: number;
  direction: 'BUY' | 'SELL';
  why: string;
}

/** Gate-ovi (trade-quality filteri) koje nacrt predlaže. */
export interface ScoutGates {
  trendMode?: 'strict' | 'soft' | 'off';
  avoidRangingMarket?: boolean;
  requireConfirmationCandle?: boolean;
  inactiveSessions?: string[];
}

/** Snapshot tržišta u trenutku generisanja — dokaz ZAŠTO je nacrt predložen. */
export interface ScoutMarketSnapshot {
  price?: number;
  trend?: string;
  higherTrend?: string;
  higherTimeframe?: string;
  ema20?: number;
  ema50?: number;
  vwap?: number;
  rsi14?: number;
  atr?: number;
  atrPercent?: number;
  volatility?: 'low' | 'normal' | 'high';
  supplyZones?: { min: number; max: number; strength?: string }[];
  demandZones?: { min: number; max: number; strength?: string }[];
  supportLevels?: number[];
  resistanceLevels?: number[];
}

export interface ScoutDraft {
  id: number;
  pair: string;
  timeframe: string;
  bias: 'BUY' | 'SELL' | 'NO_SETUP';
  title: string;
  description: string;
  /** 'inherited' = AI je sačuvao traderov opis procesa; 'generated' = AI ga je napisao */
  descriptionSource: 'inherited' | 'generated';
  summary: string;
  confidence: number;
  riskRewardRatio: number | null;
  style: string;
  gates: ScoutGates;
  invalidations: string[];
  zones: ScoutZone[];
  marketSnapshot: ScoutMarketSnapshot;
  generatedAt: string;
  expiresAt: string;
  tradingDay: string;
  status: 'pending' | 'accepted' | 'discarded' | 'expired' | 'rejected';
  /** Da li je nacrt istekao (stale zone se ne smeju prihvatiti) */
  expired: boolean;
  decidedAt?: string;
  retestOutcome?: 'not_retested' | 'retested_held' | 'retested_failed' | 'pending';
  validationProblems: string[];
}

export interface ScoutStatus {
  tradingDay: string;
  /** Dugme je otključano (posle 07:00 UTC) */
  unlocked: boolean;
  nextUnlockAt: string;
  hasDraftsToday: boolean;
  pendingCount: number;
  expiresAt: string | null;
  pairsMonitored: number;
  shadowMode: boolean;
}

export interface ScoutStats {
  windowDays: number;
  total: number;
  accepted: number;
  discarded: number;
  expired: number;
  rejected: number;
  decided: number;
  /** % prihvaćenih od odlučenih — null ako još nema odluka */
  acceptRate: number | null;
  retestChecked: number;
  /** % zona koje su držale pri retestu */
  retestHeldRate: number | null;
  shadowMode: boolean;
}

export interface ScoutGenerateResult {
  drafts: ScoutDraft[];
  skipped: { pair: string; reason: string; draftId?: number }[];
  errors: { pair: string; problems: string[] }[];
}

@Injectable({ providedIn: 'root' })
export class ZoneScoutService {
  private apiUrl = environment.apiUrl;

  constructor(private http: HttpClient) {}

  /** Stanje dugmeta + broj nacrta koji čekaju odluku. */
  getStatus(): Observable<ScoutStatus> {
    return this.http
      .get<{ data: ScoutStatus }>(`${this.apiUrl}/zone-scout/status`)
      .pipe(map(res => res.data));
  }

  /** Nacrti za tekući trading dan. */
  getDrafts(includeHistory = false): Observable<{ tradingDay: string; drafts: ScoutDraft[] }> {
    const params = new HttpParams().set('history', String(includeHistory));
    return this.http
      .get<{ data: { tradingDay: string; drafts: ScoutDraft[] } }>(`${this.apiUrl}/zone-scout/drafts`, { params })
      .pipe(map(res => res.data));
  }

  /** Generiše nacrte za sve nadgledane parove (jedan klik = jedan dan). */
  generate(environment: 'demo' | 'real' = 'demo', force = false): Observable<ScoutGenerateResult> {
    return this.http
      .post<{ data: ScoutGenerateResult }>(`${this.apiUrl}/zone-scout/generate`, { environment, force })
      .pipe(map(res => res.data));
  }

  /**
   * Accept / Discard.
   * U shadow režimu ovo samo beleži odluku — ne piše u trading plan.
   */
  decide(draftId: number, decision: 'accept' | 'discard'): Observable<{ draft: ScoutDraft; shadow: boolean; wroteToPlan: boolean }> {
    return this.http
      .post<{ data: { draft: ScoutDraft; shadow: boolean; wroteToPlan: boolean } }>(
        `${this.apiUrl}/zone-scout/drafts/${draftId}/decide`,
        { decision },
      )
      .pipe(map(res => res.data));
  }

  /** Merenje shadow faze: accept rate + ishod retesta. */
  getStats(days = 7): Observable<ScoutStats> {
    const params = new HttpParams().set('days', String(days));
    return this.http
      .get<{ data: ScoutStats }>(`${this.apiUrl}/zone-scout/stats`, { params })
      .pipe(map(res => res.data));
  }

  /** Proverava da li je cena vratila u zone starijih nacrta (24h prozor). */
  checkRetests(environment: 'demo' | 'real' = 'demo'): Observable<{ checked: any[]; errors: any[]; shadowMode: boolean }> {
    return this.http
      .post<{ data: { checked: any[]; errors: any[]; shadowMode: boolean } }>(
        `${this.apiUrl}/zone-scout/check-retests`,
        { environment },
      )
      .pipe(map(res => res.data));
  }
}

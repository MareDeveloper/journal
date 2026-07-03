import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface CheckListItem {
  text: string;
  checked: boolean;
}

export interface Tag {
  id: string;
  name: string;
}

export interface Strategy {
  id: string;
  title: string;
  description: string;
  imageUrl?: string;
  imageId?: number;
  tagIds: string[];
  active?: boolean; // Active = AI follows this strategy, inactive = AI skips it
  /** Koje parove ova strategija prati (npr. ["EUR/USD", "GBP/USD"]). Ako je prazno, koriste se globalni sa Settings. */
  pairs?: string[];
  /** Timeframe za candle monitoring: "5m", "15m", "1H", "4H", "1D" */
  timeframe?: string;
  /** Donja granica entry zone (opciono — ako nije setovana, strategija je samo opisna) */
  entryZoneMin?: number;
  /** Gornja granica entry zone (opciono — ako nije setovana, strategija je samo opisna) */
  entryZoneMax?: number;
  /**
   * Ručno postavljen Risk:Reward ratio (opciono).
   * Ako je 0 ili undefined → Price Engine dinamički računa RR.
   * Ako je postavljen (npr. 3.0 = 1:3) → koristi se fiksno bez AI kalkulacije.
   * Primeri: 2.0 = 1:2, 3.0 = 1:3, 1.5 = 1:1.5
   */
  riskRewardRatio?: number;
}

export interface TradingPlan {
  checklistItems: CheckListItem[];
  tags: Tag[];
  strategies: Strategy[];
}

export interface PlanAnalysis {
  overallAssessment: string;
  strengths: string[];
  weaknesses: string[];
  checklistSuggestions: string[];
  strategySuggestions: string[];
  missingElements: string[];
  score: number;
  rawResponse?: string;
}

@Injectable({
  providedIn: 'root',
})
export class TradingPlanService {
  private apiUrl = environment.apiUrl;

  constructor(private http: HttpClient) {}

  /** Get current user's trading plan */
  getMine(): Observable<TradingPlan> {
    return this.http.get<{ data: TradingPlan }>(`${this.apiUrl}/trading-plan/mine`).pipe(
      map(res => res.data || {
        checklistItems: [],
        tags: [],
        strategies: [],
      })
    );
  }

  /** Save current user's trading plan */
  saveMine(plan: Partial<TradingPlan>): Observable<any> {
    return this.http.put(`${this.apiUrl}/trading-plan/mine`, plan);
  }

  /** AI analyze the trading plan */
  analyze(): Observable<PlanAnalysis> {
    return this.http.post<{ data: PlanAnalysis }>(`${this.apiUrl}/trading-plan/analyze`, {}).pipe(
      map(res => res.data)
    );
  }

  /** Upload an image to Strapi media library (max 2MB) */
  uploadImage(file: File): Observable<any> {
    const formData = new FormData();
    formData.append('files', file);
    return this.http.post(`${environment.strapiUrl}/api/upload`, formData);
  }

  /** Get the base strapi URL without /api suffix */
  getStrapiBaseUrl(): string {
    return environment.strapiUrl;
  }
}


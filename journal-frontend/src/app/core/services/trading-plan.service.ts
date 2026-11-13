import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface CheckListItem {
  text: string;
  checked: boolean;
}

/**
 * Preset po trading stilu — dolazi sa backend-a (`GET /trading-plan/style-presets`),
 * tako da UI auto-fill i backend runtime koriste ISTE vrednosti.
 */
export interface StylePreset {
  style: 'scalping' | 'day_trading' | 's_and_r' | 's_and_d' | 'combined' | 'swing';
  timeframe: string;
  riskRewardRatio: number;
  enforceTargetRR: boolean;
  avoidRangingMarket: boolean;
  requireConfirmationCandle: boolean;
  trendMode: 'strict' | 'soft' | 'off';
  partialTpEnabled: boolean;
  /**
   * Sessions the STYLE never trades (scalping → Asia, Australia).
   *
   * ⚠️ Display only. Never copy into `strategyFormInactiveSessions` — that array is the
   * user's own choice and is persisted on the strategy. Copying it here made the session
   * checkboxes look ticked for sessions the user never selected.
   */
  styleBlockedSessions?: string[];
  /**
   * `true` = the style session window is a hard veto the user cannot override.
   * `false`/absent = it is only a DEFAULT (advisory); the user's own session
   * checkboxes win. Scalping recommends London + NY but no longer locks them in.
   */
  styleSessionWindowMandatory?: boolean;
  /** @deprecated No longer sent by the backend. */
  inactiveSessions?: string[];
  /** Šta profil znači u runtime-u (SL cap, spread floor, cost, cooldown, izlaz). */
  summary: string;
}

/** Odgovor endpoint-a /trading-plan/draft-strategy. */
export interface StrategyDraft {
  title: string;
  description: string;
  source: 'ai' | 'fallback';
  /** Zašto AI nije upotrebljen (nema ključa ili je tekst odbijen validacijom). */
  fallbackReason?: string;
}

export interface Tag {
  id: string;
  name: string;
}

export interface StrategyZone {
  min: number;
  max: number;
}

/** AI zone analysis for a single zone within a strategy */
export interface ZoneAnalysisItem {
  min: number;
  max: number;
  /** Ocena: A = savršeno, B = blizu, C = loše */
  rating: 'A' | 'B' | 'C';
  /** Da li je zona usklađena sa stvarnim tržišnim nivoima */
  aligned: boolean;
  /** Predlog nove donje granice (opciono) */
  suggestedMin?: number;
  /** Predlog nove gornje granice (opciono) */
  suggestedMax?: number;
  /** Objašnjenje zašto je zona dobra/loša */
  reasoning: string;
}

/** Complete AI zone analysis result attached to a strategy */
export interface AiZoneAnalysis {
  /** Timestamp (ms) kada je analiza urađena */
  lastAnalyzed: number;
  /** Ukupna ocena svih zona (0-100) */
  overallScore: number;
  /** Analiza pojedinačnih zona */
  zones: ZoneAnalysisItem[];
  /** Detektovani stil trgovanja iz opisa strategije */
  styleDetected: 'swing' | 'day_trading' | 'scalping' | 's_and_r' | 's_and_d' | 'combined' | 'unknown';
  /** Kratak sažetak analize */
  summary: string;
}

export interface Strategy {
  id: string;
  title: string;
  description: string;
  imageUrl?: string;
  imageId?: number;
  tagIds: string[];
  active?: boolean; // Active = AI follows this strategy, inactive = AI skips it
  /** Trading style — korisnik bira, LLM ne pogađa */
  style?: 'swing' | 'day_trading' | 'scalping' | 's_and_r' | 's_and_d' | 'combined';
  /** Koje parove ova strategija prati (npr. ["EUR/USD", "GBP/USD"]). Ako je prazno, koriste se globalni sa Settings. */
  pairs?: string[];
  /** Timeframe za candle monitoring: "5m", "15m", "1H", "4H", "1D" */
  timeframe?: string;
  /** Entry zone boundaries (optional). Multiple zones per strategy supported. */
  zones?: StrategyZone[];
  /**
   * @deprecated Use `zones` array instead. Kept for backward compatibility.
   * Donja granica entry zone (opciono — ako nije setovana, strategija je samo opisna).
   */
  entryZoneMin?: number;
  /**
   * @deprecated Use `zones` array instead. Kept for backward compatibility.
   * Gornja granica entry zone (opciono — ako nije setovana, strategija je samo opisna).
   */
  entryZoneMax?: number;
  /**
   * Ručno postavljen Risk:Reward ratio (opciono).
   * Ako je 0 ili undefined → Price Engine dinamički računa RR.
   * Ako je postavljen (npr. 3.0 = 1:3) → koristi se fiksno bez AI kalkulacije.
   * Primeri: 2.0 = 1:2, 3.0 = 1:3, 1.5 = 1:1.5
   */
  riskRewardRatio?: number;
  /**
   * Da li AI može automatski da ažurira zone kada pronađe bolje nivoe.
   * Korisnik mora eksplicitno da uključi (opt-in).
   */
  autoUpdateZones?: boolean;
  /**
   * Da li je auto-trade uključen za ovu strategiju.
   * Samo jedna strategija može imati ovo uključeno istovremeno.
   */
  autoTradeEnabled?: boolean;
  /** Per-strategy: odbij ako actualRR < riskRewardRatio (strogi minimum RR). */
  enforceTargetRR?: boolean;
  /** Per-strategy: trend-following only — odbij counter-trend ulaze. */
  /**
   * Koliko strogo se primenjuje trend-following (trading timeframe).
   * 'strict' = traži eksplicitno usklađen trend (neutral pada);
   * 'soft'   = odbija samo ako je trading-timeframe trend PROTIV (neutral prolazi) — default;
   * 'off'    = trend ne odbija (samo utiče na confidence).
   *
   * Viši timeframe NIKADA ne odbija — on je kontekst za definisanje zona i može
   * samo da snizi confidence.
   */
  trendMode?: 'strict' | 'soft' | 'off';
  /**
   * @deprecated Koristi `trendMode`. `true` bez `trendMode` = 'soft'.
   */
  trendFollowingOnly?: boolean;
  /** Per-strategy: zahtevaj confirmation candle pre ulaska. */
  requireConfirmationCandle?: boolean;
  /** Per-strategy: odbij ulaz kada tržište rangira / je choppy. */
  avoidRangingMarket?: boolean;
  /**
   * Da li je partial TP + SL-to-breakeven uključen za ovu strategiju.
   *
   * Kada je `true`: pri prvom targetu (1R) zatvara se 50% pozicije i SL se pomera na
   * entry (breakeven). Kada je NEDEFINISANO, strategija se ne izjašnjava i izlaznu
   * politiku bira profil stila (scalping = 100% na 1R, ostali = 50% + BE).
   */
  partialTpEnabled?: boolean;
  /** Da li je korisnik tu opciju stvarno izabrao (inače profil stila odlučuje). */
  partialTpExplicit?: boolean;
  /** Trading sessioni (UTC) tokom kojih je strategija NEAKTIVNA (soft gate). */
  inactiveSessions?: string[];
  /**
   * Rezultat AI analize zona (Phase 0) — keširan da ne pozivamo LLM opet.
   * Popunjava se nakon što LLM validira zone.
   */
  aiZoneAnalysis?: AiZoneAnalysis;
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
  /**
   * Preseti po trading stilu (RR, gates, izlaz, sesije).
   *
   * Izvor je backend (`style-profile.ts`), pa forma nikad ne može da predloži vrednost
   * koju engine zapravo ne poštuje.
   */
  getStylePresets(): Observable<StylePreset[]> {
    return this.http
      .get<{ data: { presets: StylePreset[] } }>(`${this.apiUrl}/trading-plan/style-presets`)
      .pipe(map((res) => res?.data?.presets || []));
  }

  /**
   * AI predlog naslova i opisa strategije za izabrani stil.
   *
   * Opis se u engine-u koristi kao kriterijum odobravanja/odbijanja, pa backend
   * generiše tekst iz istog profila stila koji engine primenjuje. Korisnik ga posle
   * može slobodno menjati.
   */
  /**
   * AI napiše OPIS strategije iz naslova (naslov ostaje korisnikov).
   * `fallbackReason` kaže zašto AI nije upotrebljen (nema ključa / odbijen tekst).
   */
  draftStrategy(req: {
    title: string;
    style: string;
    timeframe?: string;
    pairs?: string[];
    riskRewardRatio?: number | null;
  }): Observable<StrategyDraft> {
    return this.http
      .post<{ data: StrategyDraft }>(`${this.apiUrl}/trading-plan/draft-strategy`, req)
      .pipe(map((res) => res?.data as StrategyDraft));
  }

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

  /** Trigger AI zone validation for all strategies (or a specific one) */
  validateZones(strategyId?: string): Observable<{ ok: boolean; message: string; data: { strategies: Strategy[] } }> {
    const body = strategyId ? { strategyId } : {};
    return this.http.post<{ ok: boolean; message: string; data: { strategies: Strategy[] } }>(
      `${this.apiUrl}/trading-plan/validate-zones`,
      body
    );
  }

  /** Upload an image to Strapi media library (max 2MB) */
  uploadImage(file: File): Observable<any> {
    const formData = new FormData();
    formData.append('files', file);
    // Normalizujemo base URL da izbegnemo dupli slash (npr. "...com//api/upload")
    const base = this.getStrapiBaseUrl();
    return this.http.post(`${base}/api/upload`, formData);
  }

  /** Get the base strapi URL without /api suffix */
  getStrapiBaseUrl(): string {
    // Ukloni eventualni trailing slash da ne bi nastao '//api' u konkatenaciji
    return environment.strapiUrl.replace(/\/+$/, '');
  }
}


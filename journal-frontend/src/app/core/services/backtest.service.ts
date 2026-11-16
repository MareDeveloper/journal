import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';

/**
 * Backtest Replay — klijent za backend candle API.
 *
 * Backend daje SAMO sveće (`GET /backtest/candles`). Simulacija, crteži i
 * statistika žive u browseru (LocalStorage) — nema server-side stanja, pa nema
 * ni "save" poziva u Koraku 2.
 */

/** Jedna sveća u formatu koji `lightweight-charts` očekuje. */
export interface ReplayCandle {
  /** UNIX SEKUNDE (ne ms) — lightweight-charts zahteva sekunde. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CandleResponse {
  pair: string;
  epic: string;
  timeframe: string;
  resolution: string;
  days: number;
  /** Koliko dana Capital dozvoljava za ovaj timeframe (UI prikazuje limit). */
  maxDays: number;
  /** True kada je traženo više dana nego što Capital daje. */
  truncated: boolean;
  candles: ReplayCandle[];
  meta: {
    count: number;
    cached: number;
    fetched: number;
    apiRequests: number;
    /** True kada je odgovor došao iz keša — 0 API poziva. */
    servedFromCache: boolean;
    /** Koliko još klijent treba da čeka pre novog Capital poziva. */
    cooldownMs: number;
  };
}

export interface TimeframeCapability {
  timeframe: string;
  resolution: string;
  maxDays: number;
  approxCandles: number;
}

export interface CapabilitiesResponse {
  timeframes: TimeframeCapability[];
}

export interface InstrumentInfo {
  pair: string;
  epic: string;
  category: string;
}

export interface InstrumentsResponse {
  pairs: string[];
  /** Isti izvor kao Trading Settings (`ai-trader.availablePairs`). */
  instruments?: InstrumentInfo[];
  timeframes: string[];
  defaultTimeframe: string;
}

@Injectable({ providedIn: 'root' })
export class BacktestService {
  private apiUrl = environment.apiUrl;

  constructor(private http: HttpClient) {}

  /** Koliko dana po timeframe-u Capital dozvoljava. */
  getCapabilities(): Observable<CapabilitiesResponse> {
    return this.http
      .get<{ data: CapabilitiesResponse }>(`${this.apiUrl}/backtest/capabilities`)
      .pipe(map((r) => r.data));
  }

  /** Parovi dostupni za replay (+ korisnikovi monitored parovi). */
  getInstruments(): Observable<InstrumentsResponse> {
    return this.http
      .get<{ data: InstrumentsResponse }>(`${this.apiUrl}/backtest/instruments`)
      .pipe(map((r) => r.data));
  }

  /**
   * Sveće za replay.
   *
   * `days` se clamp-uje na serveru (Capital limit); `truncated` u odgovoru kaže
   * da li je zahtev bio veći od mogućeg.
   */
  /**
   * Sveće za replay.
   *
   * `epic` je OBAVEZAN argument u praksi: instrument lista ga već ima, a bez njega
   * backend mora da ga izvodi iz naziva — što za egzotiku ne može da uspe
   * ("ADA/BIT" iz liste nije `ADABIT` kao EPIC, pa Capital `/prices` vrati 404 i
   * chart ostane prazan). Kada se prosledi, backend ga koristi doslovno.
   */
  getCandles(pair: string, timeframe: string, days?: number, epic?: string): Observable<CandleResponse> {
    let params = new HttpParams()
      .set('pair', pair)
      .set('timeframe', timeframe);
    if (days && days > 0) params = params.set('days', String(Math.floor(days)));
    if (epic) params = params.set('epic', epic);

    return this.http
      .get<{ data: CandleResponse }>(`${this.apiUrl}/backtest/candles`, { params })
      .pipe(map((r) => r.data));
  }
}
import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface AccountInfo {
  balance: number;
  available: number;
  deposit: number;
  profitLoss: number;
  currency: string;
  environment: 'demo' | 'real';
}

export interface TradeExecutionRequest {
  pair: string;
  direction: 'BUY' | 'SELL';
  size: number;
  entryPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  environment: 'demo' | 'real';
}

export interface TradeExecutionResult {
  dealReference: string;
  positionId?: string;
  status: string;
  reason?: string;
}

export interface OpenPosition {
  positionId: string;
  pair: string;
  direction: string;
  size: number;
  entryLevel: number;
  stopLoss?: number;
  takeProfit?: number;
  pnl: number;
  pnlPercent: number;
  currency: string;
  createdDate: string;
}

export interface ClosePositionResult {
  dealReference: string;
  status: string;
  reason?: string;
}

export interface ModifyPositionResult {
  status: string;
  reason?: string;
}

export interface AvailablePair {
  epic: string;
  name: string;
  category: string;
  currency?: string;
  displayName?: string;
}

export interface ApiResponse<T> {
  data: T;
}

/** Server-persisted engine logs + AI reasoning for one user. */
export interface EngineLogBundle {
  engine: any[];
  reasoning: any[];
}

@Injectable({
  providedIn: 'root',
})
export class AiTraderService {
  private apiUrl = environment.apiUrl;

  constructor(private http: HttpClient) {}

  /**
   * Get account information (balance, available funds, currency)
   */
  getAccountInfo(environment: 'demo' | 'real' = 'demo'): Observable<ApiResponse<AccountInfo>> {
    return this.http.get<ApiResponse<AccountInfo>>(`${this.apiUrl}/ai-trader/account-info`, {
      params: { environment },
    });
  }

  /**
   * Execute a trade (market order) with optional SL and TP
   */
  executeTrade(request: TradeExecutionRequest): Observable<ApiResponse<TradeExecutionResult>> {
    return this.http.post<ApiResponse<TradeExecutionResult>>(`${this.apiUrl}/ai-trader/execute`, request);
  }

  /**
   * Get currently open positions
   */
  getOpenPositions(environment: 'demo' | 'real' = 'demo'): Observable<ApiResponse<OpenPosition[]>> {
    return this.http.get<ApiResponse<OpenPosition[]>>(`${this.apiUrl}/ai-trader/positions`, {
      params: { environment },
    });
  }

  /**
   * Close an open position
   */
  closePosition(positionId: string, environment: 'demo' | 'real' = 'demo'): Observable<ApiResponse<ClosePositionResult>> {
    return this.http.post<ApiResponse<ClosePositionResult>>(`${this.apiUrl}/ai-trader/close/${positionId}`, {
      environment,
    });
  }

  /**
   * Modify SL/TP on an open position
   */
  modifyPosition(
    positionId: string,
    params: { stopLoss?: number; takeProfit?: number },
    environment: 'demo' | 'real' = 'demo'
  ): Observable<ApiResponse<ModifyPositionResult>> {
    return this.http.put<ApiResponse<ModifyPositionResult>>(
      `${this.apiUrl}/ai-trader/modify/${positionId}`,
      { ...params, environment }
    );
  }

  /**
   * Get available trading pairs from Capital.com
   */
  getAvailablePairs(
    environment: 'demo' | 'real' = 'demo',
    search?: string,
    category?: string
  ): Observable<ApiResponse<AvailablePair[]>> {
    let params: any = { environment };
    if (search) params.search = search;
    if (category) params.category = category;
    return this.http.get<ApiResponse<AvailablePair[]>>(`${this.apiUrl}/ai-trader/available-pairs`, { params });
  }

  /**
   * Server-persisted engine logs + AI reasoning for the current user.
   * Recorded by the engines themselves, so the history is available even when the
   * user was logged out / not on the page.
   */
  getEngineLogs(): Observable<ApiResponse<EngineLogBundle>> {
    return this.http.get<ApiResponse<EngineLogBundle>>(`${this.apiUrl}/agent/engine-logs`);
  }

  /** Clear the server-persisted engine logs + AI reasoning for the current user. */
  clearEngineLogs(): Observable<{ message: string }> {
    return this.http.delete<{ message: string }>(`${this.apiUrl}/agent/engine-logs`);
  }
}


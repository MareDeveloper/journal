import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { TradeRule, CreateRuleFromTradeRequest } from '../models/trade-rule.model';

// Re-exported so consumers can import the type from either module.
// `export type` is required because the compiler runs with isolatedModules.
export type { TradeRule, CreateRuleFromTradeRequest };

/**
 * Trade Rules API client.
 *
 * Rules constrain future entries. They are enforced server-side by the engines, so
 * this service is only for listing and managing them from the Discipline page.
 */
@Injectable({
  providedIn: 'root',
})
export class TradeRulesService {
  private apiUrl = environment.apiUrl;

  constructor(private http: HttpClient) {}

  /** List the current user's rules (newest first). */
  list(): Observable<{ data: TradeRule[] }> {
    return this.http.get<{ data: TradeRule[] }>(`${this.apiUrl}/trade-rules`);
  }

  /** Create a rule from a trade ("don't approve this setup again"). */
  createFromTrade(req: CreateRuleFromTradeRequest): Observable<{ data: TradeRule }> {
    return this.http.post<{ data: TradeRule }>(`${this.apiUrl}/trade-rules/from-trade`, req);
  }

  /** Enable / disable a rule without deleting it. */
  setEnabled(id: number | string, enabled: boolean): Observable<{ data: any }> {
    return this.http.patch<{ data: any }>(`${this.apiUrl}/trade-rules/${id}`, { enabled });
  }

  /** Delete a rule permanently. */
  remove(id: number | string): Observable<{ data: any }> {
    return this.http.delete<{ data: any }>(`${this.apiUrl}/trade-rules/${id}`);
  }
}

import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { map, switchMap } from 'rxjs/operators';
import { environment } from '../../../environments/environment';
import { AuthService } from './auth.service';
import { TradeResponse, Trade, TradeChatThread, ChatRuleScope } from '../models/trade.model';
import { TradeRule } from '../models/trade-rule.model';
import { catchError, throwError, tap } from 'rxjs';

@Injectable({
  providedIn: 'root'
})
export class TradeService {
  private apiUrl = environment.apiUrl;

  constructor(
    private http: HttpClient,
    private authService: AuthService,
  ) {}

  getTrades(page: number = 1, pageSize: number = 100, accountType?: string): Observable<TradeResponse> {
    // Fetch trades sorted by entry_time descending
    // Opcioni filter za account_type (demo/real/all)
    let url = `${this.apiUrl}/trades?sort=entry_time:desc&pagination[page]=${page}&pagination[pageSize]=${pageSize}&populate=*`;
    if (accountType && accountType !== 'all') {
      url += `&filters[account_type][$eq]=${accountType}`;
    }

    return this.http.get<TradeResponse>(url);
  }

  // ============================================================
  // PER-TRADE AI CHAT
  // ============================================================

  /** Fetch the stored AI conversation for one trade (plus provenance). */
  getTradeChat(id: string): Observable<{ data: TradeChatThread }> {
    return this.http.get<{ data: TradeChatThread }>(`${this.apiUrl}/trades/${id}/chat`);
  }

  /** Send a message to the trade's AI and receive its reply. */
  sendTradeChatMessage(id: string, message: string): Observable<{ data: TradeChatThread }> {
    return this.http.post<{ data: TradeChatThread }>(`${this.apiUrl}/trades/${id}/chat`, {
      message,
    });
  }

  /**
   * Activate a rule from THIS trade ("don't do this again").
   *
   * The backend builds the rule from the trade itself (its setup signature, or — for
   * hand-opened trades — its pair + direction + entry-candle context), saves it as an
   * active Trade Rule and returns it. It is then enforced by the engines on future
   * entries and listed on the Discipline page.
   */
  createTradeRule(
    id: string,
    scope: ChatRuleScope = 'setup',
    severity: 'block' | 'warning' = 'block'
  ): Observable<{ data: TradeRule }> {
    return this.http.post<{ data: TradeRule }>(`${this.apiUrl}/trades/${id}/rule`, {
      scope,
      severity,
    });
  }

  getTradeById(id: string): Observable<Trade> {
    // Detektujemo da li je ID numerički ili UUID (documentId)
    const isNumeric = /^\d+$/.test(id);
    
    if (isNumeric) {
      // Strapi 5 NE dozvoljava /api/trades/:numericId direktno.
      // Mora se koristiti filters[id] za numericki ID.
      const url = `${this.apiUrl}/trades?filters[id][$eq]=${id}&populate=*`;
      return this.http.get<any>(url).pipe(
        map(response => {
          const result = response.data;
          const trade = Array.isArray(result) ? result[0] : result;
          if (trade) {
          }
          return trade;
        }),
        catchError(err => {
          console.error('Error in getTradeById (numeric):', err);
          return throwError(() => err);
        })
      );
    } else {
      // Ako je UUID/documentId, koristimo direktan endpoint /api/trades/:documentId
      // Strapi 5 po defaultu vraća published verziju (koju naša backend update metoda
      // ažurira i odmah publikuje, tako da su podaci uvek konzistentni).
      return this.http.get<any>(`${this.apiUrl}/trades/${id}?populate=*`).pipe(
        map(response => {
          // response.data je direktno objekat { id, documentId, ... }
          return response.data;
        }),
        catchError(err => {
          return throwError(() => err);
        })
      );
    }
  }

  uploadScreenshot(tradeId: string, file: File): Observable<any> {
    const formData = new FormData();
    
    // Strapi 5 upload plugin i dalje koristi NUMERICKI ID (id) za related_id u bazi,
    // a ne documentId. Zato saljemo trade.id (numericki).
    formData.append('ref', 'api::trade.trade');
    formData.append('refId', tradeId);
    formData.append('field', 'screenshots');

    formData.append('files', file, file.name);

    return this.http.post<any[]>(`${this.apiUrl}/upload`, formData);
  }

  updateTrade(documentId: string, payload: any): Observable<any> {    
    const update$ = /^\d+$/.test(documentId)
      ? this.getTradeById(documentId).pipe(
          switchMap(trade => {
            if (!trade) {
              console.error('Cannot find trade with numeric ID:', documentId);
              return throwError(() => new Error('Trade not found'));
            }
            const realDocId = trade.documentId;
            return this.http.put<any>(`${this.apiUrl}/trades/${realDocId}`, payload);
          })
        )
      : this.http.put<any>(`${this.apiUrl}/trades/${documentId}`, payload);

    return update$.pipe(
      tap((response: any) => {}),
      catchError(err => {
        return throwError(() => err);
      })
    );
  }

  getTradeData(trade: any, field: string) {
    if (!trade) {
      return null;
    }
    return trade[field] ?? trade[field];
  }

  getTradeDate(trade: any): Date {
    const dateStr = this.getTradeData(trade, 'entry_time') || this.getTradeData(trade, 'createdAt');
    return new Date(dateStr);
  }

  getSymbolIcon(symbol: string): string {
    if (!symbol) return 'show_chart';

    const s = symbol.toUpperCase();

    if (s.includes('BTC') || s.includes('BITCOIN')) return 'currency_bitcoin';
    if (s.includes('ETH') || s.includes('ETHEREUM')) return 'currency_eth';
    if (s.includes('USD') || s.includes('EUR') || s.includes('GBP')) return 'payments';
    if (s.includes('GOLD') || s.includes('XAU')) return 'toll';
    if (s.includes('WALL STREET') || s.includes('US30') || s.includes('GER40')) return 'leaderboard';

    return 'show_chart';
  }

  getEmotionEmoji(emotion: string): string {
    if (!emotion) return '😐';
    
    // Čistimo string: pretvaramo u mala slova i skidamo razmake
    const e = emotion.toLowerCase().trim();

    // --- Pre-Trade Emotions ---
    if (e.includes('fomo')) return '🚀';
    if (e.includes('fear of loss') || e.includes('hesitation') || e.includes('anxious')) return '😨';
    if (e.includes('calm')) return '🧘';
    if (e.includes('excited')) return '🤩';
    if (e.includes('greed')) return '🤑';
    if (e.includes('impatience')) return '⏳';
    if (e.includes('overconfidence')) return '🦾';
    if (e.includes('boredom')) return '🥱';
    if (e.includes('desperation')) return '🆘';

    // --- Post-Trade Emotions (Novo) ---
    if (e.includes('regret')) return '🤦‍♂️';
    if (e.includes('anger')) return '😡';
    if (e.includes('frustration')) return '😤';
    if (e.includes('fear')) return '😰';
    if (e.includes('revenge')) return '🤺';
    if (e.includes('denial')) return '🙈';
    if (e.includes('shame')) return '😳';
    if (e.includes('guilt')) return '😔';
    if (e.includes('despair')) return '😩';
    if (e.includes('hopelessness')) return '🏚️';

    return '😐'; // Default emoji ako ništa ne odgovara
  }

  // ---- Tags API ----

  getTags(): Observable<any[]> {
    return this.http.get<any>(`${this.apiUrl}/tags?populate=*&sort=name:asc`).pipe(
      map(response => {
        if (response && response.data) {
          return response.data.map((item: any) => {
            if (item.attributes) {
              return { id: item.id, documentId: item.documentId, ...item.attributes };
            }
            return item;
          });
        }
        return [];
      })
    );
  }

  /** Kreira novi tag */
  createTag(name: string): Observable<any> {
    return this.http.post<any>(`${this.apiUrl}/tags`, {
      data: { name }
    }).pipe(
      map(response => {
        if (response && response.data) {
          const item = response.data;
          if (item.attributes) {
            return { id: item.id, documentId: item.documentId, ...item.attributes };
          }
          return item;
        }
        return response;
      })
    );
  }
}

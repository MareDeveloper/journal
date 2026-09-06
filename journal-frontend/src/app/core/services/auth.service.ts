import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, BehaviorSubject, of } from 'rxjs';
import { tap } from 'rxjs/operators';
import { Router } from '@angular/router';
import { environment } from '../../../environments/environment';
// import { environment } from '../../../environments/environment.prod';

export interface AiConfigResponse {
  provider: string;
  /** @deprecated API key is no longer sent to front-end for security reasons. Use backend proxy instead. */
  apiKey: string;
  hasApiKey: boolean;
  isOwner?: boolean;
  role?: {
    id: number;
    name: string;
    type: string;
  } | null;
}

@Injectable({
  providedIn: 'root'
})
export class AuthService {

  private apiUrl = environment.apiUrl || 'https://journal-h1la.onrender.com/api';

  // BehaviorSubject za pracenje account_type stanja – init from localStorage
  private accountTypeSubject = new BehaviorSubject<string>(
    localStorage.getItem('account_type') || 'all'
  );
  public accountType$ = this.accountTypeSubject.asObservable();

  // BehaviorSubject za korisničku ulogu
  private userRoleSubject = new BehaviorSubject<string>(
    localStorage.getItem('user_role') || 'authenticated'
  );
  public userRole$ = this.userRoleSubject.asObservable();

  // BehaviorSubject za owner status
  private isOwnerSubject = new BehaviorSubject<boolean>(
    localStorage.getItem('is_owner') === 'true'
  );
  public isOwner$ = this.isOwnerSubject.asObservable();

  // BehaviorSubject za AI Trader access status
  private aiTraderAccessSubject = new BehaviorSubject<boolean>(
    localStorage.getItem('ai_trader_access') === 'true'
  );
  public aiTraderAccess$ = this.aiTraderAccessSubject.asObservable();

  // BehaviorSubject za Auto-Trade access status
  private autoTradeAccessSubject = new BehaviorSubject<boolean>(
    localStorage.getItem('auto_trade_access') === 'true'
  );
  public autoTradeAccess$ = this.autoTradeAccessSubject.asObservable();

  // BehaviorSubject za Learning Engine access status
  private learningAccessSubject = new BehaviorSubject<boolean>(
    localStorage.getItem('learning_access') === 'true'
  );
  public learningAccess$ = this.learningAccessSubject.asObservable();

  // ===== /user-settings/me bandwidth cache =====
  // getCurrentUser() vraća pun red korisnika iz baze i poziva se sa više mesta
  // (SocketService, Analytics, AutoTraderUi...) praktično istovremeno. Da bismo
  // izbegli gomilu identičnih HTTP rountrip-ova ka Renderu, keširamo poslednji
  // uspešno učitani user i vraćamo ga bez HTTP poziva dok je svež (TTL window).
  private cachedUserSubject = new BehaviorSubject<any>(null);
  private lastUserFetchTime: number = 0;
  private readonly USER_CACHE_TTL_MS = 60_000; // 60s

  constructor(private http: HttpClient, private router: Router) {
    // Pokrećemo async potvrdu sa servera, ali localStorage već drži poslednju vrednost
    this.loadInitialAccountType();
  }

  register(userData: any): Observable<any> {
    return this.http.post(`${this.apiUrl}/auth/local/register`, userData);
  }

  login(credentials: any): Observable<any> {
    return this.http.post(`${this.apiUrl}/auth/local`, credentials).pipe(
      tap((response: any) => {
        this.storeToken(response.jwt);
        // Posle logovanja, učitaj account_type sa servera
        this.loadAccountTypeFromServer();
      })
    );
  }

  logout(): void {
    // Clear ALL app-related localStorage items
    localStorage.removeItem('jwt_token');
    localStorage.removeItem('account_type');
    localStorage.removeItem('user_role');
    localStorage.removeItem('is_owner');
    localStorage.removeItem('ai_trader_access');
    localStorage.removeItem('auto_trade_access');
    localStorage.removeItem('learning_access');
    localStorage.removeItem('mentor_trading_style');
    localStorage.removeItem('journal_theme_mode');

    // Reset all BehaviorSubjects
    this.accountTypeSubject.next('all');
    this.userRoleSubject.next('authenticated');
    this.isOwnerSubject.next(false);
    this.aiTraderAccessSubject.next(false);
    this.autoTradeAccessSubject.next(false);
    this.learningAccessSubject.next(false);

    this.invalidateUserCache();
    this.router.navigate(['/login']);
  }

  /** Prazni bandwidth keš user-a (poziva se na logout). */
  invalidateUserCache(): void {
    this.cachedUserSubject.next(null);
    this.lastUserFetchTime = 0;
  }

  getToken(): string | null {
    return localStorage.getItem('jwt_token');
  }

  isLoggedIn(): boolean {
    return !!this.getToken();
  }

  /** Proverava da li je korisnik Super Admin */
  isSuperAdmin(): boolean {
    return this.userRoleSubject.getValue() === 'super-admin';
  }

  /** Proverava da li je korisnik vlasnik aplikacije (owner) */
  isOwner(): boolean {
    return this.isOwnerSubject.getValue();
  }

  /** Proverava da li korisnik ima AI Trader pristup */
  hasAiTraderAccess(): boolean {
    // Owner i ostali - svi moraju biti u ai_trader_access_users listi
    return this.aiTraderAccessSubject.getValue();
  }

  /** Proverava da li korisnik ima Auto-Trade approval (može da uključi auto-trade na strategijama) */
  hasAutoTradeAccess(): boolean {
    // Owner i ostali - svi moraju biti u ai_auto_trade_users listi (BezExeption)
    return this.autoTradeAccessSubject.getValue();
  }

  /** Proverava da li korisnik ima pristup Learning Engine funkcijama (Backtest, Playbook, signature matching) */
  hasLearningAccess(): boolean {
    // Owner i ostali - svi moraju biti u ai_learning_users listi
    return this.learningAccessSubject.getValue();
  }

  /** Vraća trenutnu ulogu korisnika */
  getCurrentRole(): string {
    return this.userRoleSubject.getValue();
  }

  getCurrentUser(): Observable<any> {
    // Bandwidth cache: ako imamo svež keš (učitano pre manje od TTL), vrati ga
    // odmah bez HTTP poziva. Svi BehaviorSubjects (account_type, role, owner,
    // access flags) su već ažurirani iz te iste poslednje uspešne fetche.
    const now = Date.now();
    const cached = this.cachedUserSubject.getValue();
    if (cached && now - this.lastUserFetchTime < this.USER_CACHE_TTL_MS) {
      return of(cached);
    }

    // Inače: koristimo custom endpoint /api/user-settings/me umesto Strapi-jevog
    // /api/users/me jer Strapi v5 sanitize output za /users/me uklanja sve custom
    // field-ove (trading_provider, account_type, ai_provider, itd.)
    return this.http.get(`${this.apiUrl}/user-settings/me`).pipe(
      tap((user: any) => {
        if (user && user.account_type) {
          // Only update if value actually changed to avoid infinite re-triggers
          const currentVal = this.accountTypeSubject.getValue();
          if (user.account_type !== currentVal) {
            this.accountTypeSubject.next(user.account_type);
            localStorage.setItem('account_type', user.account_type);
          }
        }
        // Also store role from the response
        if (user && user.role && user.role.type) {
          this.userRoleSubject.next(user.role.type);
          localStorage.setItem('user_role', user.role.type);
        }
        // Store owner status
        if (user && user.isOwner !== undefined) {
          this.isOwnerSubject.next(user.isOwner);
          localStorage.setItem('is_owner', String(user.isOwner));
        }
        // Store AI Trader access
        if (user && user.hasAiTraderAccess !== undefined) {
          this.aiTraderAccessSubject.next(user.hasAiTraderAccess);
          localStorage.setItem('ai_trader_access', String(user.hasAiTraderAccess));
        }
        // Store Auto-Trade access
        if (user && user.hasAutoTradeAccess !== undefined) {
          this.autoTradeAccessSubject.next(user.hasAutoTradeAccess);
          localStorage.setItem('auto_trade_access', String(user.hasAutoTradeAccess));
        }
        // Store Learning Engine access
        if (user && user.hasLearningAccess !== undefined) {
          this.learningAccessSubject.next(user.hasLearningAccess);
          localStorage.setItem('learning_access', String(user.hasLearningAccess));
        }
        // Popuni bandwidth cache
        this.cachedUserSubject.next(user);
        this.lastUserFetchTime = Date.now();
      })
    );
  }

  getCurrentAccountType(): string {
    return this.accountTypeSubject.getValue();
  }

  updateProfile(userData: any): Observable<any> {
    const previousValue = this.accountTypeSubject.getValue();
    
    // Optimistički ažuriraj lokalni state + localStorage
    if (userData.account_type) {
      this.accountTypeSubject.next(userData.account_type);
      localStorage.setItem('account_type', userData.account_type);
    }

    return this.http.put(`${this.apiUrl}/user-settings/me`, userData).pipe(
      tap({
        next: () => {
          // Invalidate /user-settings/me cache so the next getCurrentUser()
          // fetches the freshly-updated profile row.
          this.cachedUserSubject.next(null);
          this.lastUserFetchTime = 0;
        },
        error: () => {
          this.accountTypeSubject.next(previousValue);
          localStorage.setItem('account_type', previousValue);
        }
      })
    );
  }

  /** Vraca AI konfiguraciju (samo provider + hasApiKey status) sa backenda.
   *  API key se NIKADA ne salje frontendu - backend proxy-juje sve AI zahteve. */
  getAiConfig(): Observable<AiConfigResponse> {
    return this.http.get<AiConfigResponse>(`${this.apiUrl}/ai-config/me`).pipe(
      tap({
        next: (config) => {
          // Store user role from the response
          if (config.role && config.role.type) {
            const roleType = config.role.type;
            this.userRoleSubject.next(roleType);
            localStorage.setItem('user_role', roleType);
          }
          // Store owner status
          if (config.isOwner !== undefined) {
            this.isOwnerSubject.next(config.isOwner);
            localStorage.setItem('is_owner', String(config.isOwner));
          }
        },

        error: () => {}
      })
    );
  }

  /** GET /user-settings/users — returns all registered users (owner only) */
  getAllUsers(): Observable<any> {
    return this.http.get(`${this.apiUrl}/user-settings/users`);
  }

  /** POST /user-settings/toggle-auto-execute — toggle auto-execute for a user (owner only) */
  toggleAutoExecute(userId: number, allow: boolean): Observable<any> {
    return this.http.post(`${this.apiUrl}/user-settings/toggle-auto-execute`, { userId, allow });
  }

  /** POST /user-settings/toggle-ai-trader-access - toggle AI Trader page access for a user (owner only) */
  toggleAiTraderAccess(userId: number, allow: boolean): Observable<any> {
    return this.http.post(`${this.apiUrl}/user-settings/toggle-ai-trader-access`, { userId, allow });
  }

  /** GET auto-trade users from owner's profile — returns the ai_auto_trade_users list */
  getAutoTradeUsers(): Observable<any> {
    return this.http.get(`${this.apiUrl}/user-settings/me`).pipe(
      tap((user: any) => {
        if (user && user.ai_auto_trade_users) {
          // Also update the BehaviorSubject if the data includes hasAutoTradeAccess
          if (user.hasAutoTradeAccess !== undefined) {
            this.autoTradeAccessSubject.next(user.hasAutoTradeAccess);
            localStorage.setItem('auto_trade_access', String(user.hasAutoTradeAccess));
          }
        }
      })
    );
  }

  /** POST /user-settings/toggle-auto-trade-access - toggle Auto-Trade approval for a user (owner only) */
  toggleAutoTradeAccess(userId: number, allow: boolean): Observable<any> {
    return this.http.post(`${this.apiUrl}/user-settings/toggle-auto-trade-access`, { userId, allow });
  }

  /** POST /user-settings/toggle-learning-engine-access - grant/revoke Learning Engine features for a user (owner only) */
  toggleLearningEngineAccess(userId: number, allow: boolean): Observable<any> {
    return this.http.post(`${this.apiUrl}/user-settings/toggle-learning-engine-access`, { userId, allow });
  }

  private loadAccountTypeFromServer(): void {
    this.getCurrentUser().subscribe({
      next: () => {
        // Role and account_type are now handled inside getCurrentUser() tap
      },
      error: () => {
        // Ako ne možemo da dobijemo podatke, zadrži trenutnu vrednost
        // Could not load account_type from server, keeping current value
      }
    });
  }

  private loadInitialAccountType(): void {
    if (this.isLoggedIn()) {
      this.loadAccountTypeFromServer();
    }
  }

  private storeToken(token: string): void {
    localStorage.setItem('jwt_token', token);
  }
}

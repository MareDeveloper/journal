import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, BehaviorSubject, of } from 'rxjs';
import { tap, switchMap, map, catchError } from 'rxjs/operators';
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

    // Multi-tab sync: if the user logs out in another tab, reflect it here.
    window.addEventListener('storage', (e) => {
      if (e.key === 'jwt_token' && !e.newValue) {
        this.clearSession();
        if (!this.router.url.startsWith('/login')) this.router.navigate(['/login']);
      }
    });
  }

  register(userData: any): Observable<any> {
    return this.http.post(`${this.apiUrl}/auth/local/register`, userData);
  }

  /** POST /auth/forgot-password — Strapi emails a reset link with a `code`. */
  forgotPassword(payload: any): Observable<any> {
    return this.http.post(`${this.apiUrl}/auth/forgot-password`, payload);
  }

  /** POST /auth/reset-password — completes the reset using the emailed `code`. */
  resetPassword(payload: any): Observable<any> {
    return this.http.post(`${this.apiUrl}/auth/reset-password`, payload);
  }

  /** GET /auth/email-confirmation — confirms the address using the emailed token. */
  confirmEmail(confirmation: string): Observable<any> {
    return this.http.get(`${this.apiUrl}/auth/email-confirmation`, {
      params: { confirmation }
    });
  }

  /** POST /auth/send-email-confirmation — resends the confirmation link. */
  resendConfirmation(email: string, captchaToken?: string): Observable<any> {
    const payload: any = { email };
    if (captchaToken) payload.captchaToken = captchaToken;
    return this.http.post(`${this.apiUrl}/auth/send-email-confirmation`, payload);
  }

  /**
   * Log in. When `rememberMe` is true, also requests a long-lived refresh token
   * so the session survives up to REFRESH_TOKEN_EXPIRES_IN days (server-side).
   */
  login(credentials: any, rememberMe: boolean = false): Observable<any> {
    return this.http.post(`${this.apiUrl}/auth/local`, credentials).pipe(
      switchMap((response: any) => {
        this.storeToken(response.jwt);
        // Posle logovanja, učitaj account_type sa servera
        this.loadAccountTypeFromServer();
        // Capture the browser timezone for the current session.
        this.syncTimezone();

        if (!rememberMe) {
          this.clearRefreshToken();
          return of(response);
        }

        // Remember me: a failure here must NOT block the login itself.
        return this.http.post<any>(`${this.apiUrl}/auth-ext/remember`, {}).pipe(
          tap((res: any) => this.storeRefreshToken(res?.data?.refreshToken, res?.data?.expiresAt)),
          map(() => response),
          catchError(() => of(response))
        );
      })
    );
  }

  /**
   * Restore a session from the stored refresh token (rolling 1-day access token).
   * Emits true on success.
   */
  refreshSession(): Observable<boolean> {
    const token = this.getRefreshToken();
    if (!token) return of(false);

    return this.http.post<any>(`${this.apiUrl}/auth-ext/refresh`, { refreshToken: token }).pipe(
      tap((res: any) => {
        const jwt = res?.data?.jwt;
        if (jwt) this.storeToken(jwt);
        this.storeRefreshToken(res?.data?.refreshToken, res?.data?.expiresAt);
        this.loadAccountTypeFromServer();
        this.syncTimezone();
      }),
      map(() => true),
      catchError(() => {
        this.clearRefreshToken();
        return of(false);
      })
    );
  }

  /**
   * Ensures a usable access token. Returns an observable that emits true when the
   * session is usable — restoring it from the refresh token when necessary.
   */
  ensureSession(): Observable<boolean> {
    const token = this.getToken();
    if (token && !this.isTokenExpired(token)) return of(true);
    if (this.hasRefreshToken()) return this.refreshSession();
    return of(false);
  }

  logout(): void {
    const refreshToken = this.getRefreshToken();

    // Best-effort server-side revocation of the refresh token — never block the
    // local logout on the network.
    if (refreshToken) {
      this.http.post(`${this.apiUrl}/auth-ext/logout`, { refreshToken })
        .subscribe({ error: () => {} });
    }

    this.clearSession();
    this.router.navigate(['/login']);
  }

  /** Invalidates every session/device for this user (bumps token_version). */
  signOutAll(): Observable<any> {
    return this.http.post(`${this.apiUrl}/auth-ext/sign-out-all`, {}).pipe(
      tap(() => {
        this.clearSession();
        this.router.navigate(['/login']);
      })
    );
  }

  /** Clears all local session state and resets the shared subjects. */
  clearSession(): void {
    // Clear ALL app-related localStorage items
    localStorage.removeItem('jwt_token');
    localStorage.removeItem('refresh_token');
    localStorage.removeItem('refresh_token_expires_at');
    localStorage.removeItem('account_type');
    localStorage.removeItem('user_role');
    localStorage.removeItem('is_owner');
    localStorage.removeItem('ai_trader_access');
    localStorage.removeItem('auto_trade_access');
    localStorage.removeItem('mentor_trading_style');
    localStorage.removeItem('journal_theme_mode');

    // Reset all BehaviorSubjects
    this.accountTypeSubject.next('all');
    this.userRoleSubject.next('authenticated');
    this.isOwnerSubject.next(false);
    this.aiTraderAccessSubject.next(false);
    this.autoTradeAccessSubject.next(false);

    this.invalidateUserCache();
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
    const token = this.getToken();
    return !!token && !this.isTokenExpired(token);
  }

  getRefreshToken(): string | null {
    return localStorage.getItem('refresh_token');
  }

  /** True when a usable (non-expired) refresh token is stored — enables "Remember me". */
  hasRefreshToken(): boolean {
    const token = this.getRefreshToken();
    if (!token) return false;
    const expiresAt = localStorage.getItem('refresh_token_expires_at');
    if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
      this.clearRefreshToken();
      return false;
    }
    return true;
  }

  /** Decodes the JWT payload and reports whether it is past its `exp`. */
  private isTokenExpired(token: string): boolean {
    try {
      const payload = JSON.parse(
        atob((token.split('.')[1] || '').replace(/-/g, '+').replace(/_/g, '/'))
      );
      return typeof payload?.exp === 'number' ? payload.exp * 1000 <= Date.now() : false;
    } catch {
      return true;
    }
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

  /** Vraća trenutnu ulogu korisnika */
  getCurrentRole(): string {
    return this.userRoleSubject.getValue();
  }

  getCurrentUser(forceRefresh: boolean = false): Observable<any> {
    // Bandwidth cache: ako imamo svež keš (učitano pre manje od TTL), vrati ga
    // odmah bez HTTP poziva. Svi BehaviorSubjects (account_type, role, owner,
    // access flags) su već ažurirani iz te iste poslednje uspešne fetche.
    //
    // `forceRefresh` zaobilazi keš — koristi se pri ulasku na stranicu koja zavisi
    // od `ai_trader_environment` (demo/real), jer bi 60s keš inače mogao da vrati
    // STARI environment i pomeša demo/real podatke.
    const now = Date.now();
    const cached = this.cachedUserSubject.getValue();
    if (!forceRefresh && cached && now - this.lastUserFetchTime < this.USER_CACHE_TTL_MS) {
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

  /**
   * GET /user-settings/sessions — session windows (UTC + local) plus the list of
   * strategies currently paused by an inactive session (`activeGate`). Lets the UI
   * show the "paused" banner deterministically on load.
   */
  getSessionStatus(): Observable<{
    timeZone: string | null;
    activeGate: Array<{ strategyId: string; strategyName: string; sessionNames: string; resumeAt: string; resumeAtUtc: string; timeZone: string | null }>;
  }> {
    return this.http.get<any>(`${this.apiUrl}/user-settings/sessions`);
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
      // Capture the browser's IANA timezone on every app load (first visit / refresh)
      // so a device/timezone change is picked up without an explicit re-login.
      this.syncTimezone();
    }
  }

  /**
   * POST the browser's IANA timezone to the backend so the session gate can be
   * evaluated/displayed in the user's LOCAL time. Called on app load and after
   * login/refresh. Best-effort — never blocks or throws.
   *
   * NOTE: `Intl...timeZone` reflects the DEVICE zone, so moving to another country
   * (new zone) is picked up automatically on the next app load.
   */
  syncTimezone(force: boolean = false): void {
    if (!this.isLoggedIn()) return;
    let tz: string | undefined;
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      tz = undefined;
    }
    if (!tz) return;

    // Skip ONLY when unchanged since the last successful sync AND not forced.
    // `force` is used when we learn the server has no timezone (e.g. the banner
    // showed UTC because `user.timezone` was empty), so a stale localStorage marker
    // can never permanently prevent the server from learning the zone.
    if (!force && localStorage.getItem('synced_timezone') === tz) return;

    this.http.post(`${this.apiUrl}/user-settings/timezone`, { timezone: tz }).subscribe({
      next: () => localStorage.setItem('synced_timezone', tz!),
      error: () => {
        // Non-fatal — the server keeps its previous value (or UTC fallback).
      },
    });
  }

  private storeToken(token: string): void {
    localStorage.setItem('jwt_token', token);
  }

  private storeRefreshToken(token?: string, expiresAt?: string): void {
    if (token) localStorage.setItem('refresh_token', token);
    if (expiresAt) localStorage.setItem('refresh_token_expires_at', expiresAt);
  }

  private clearRefreshToken(): void {
    localStorage.removeItem('refresh_token');
    localStorage.removeItem('refresh_token_expires_at');
  }
}

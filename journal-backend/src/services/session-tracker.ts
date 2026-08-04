/**
 * Session Tracker
 *
 * Globalni tracker aktivnih korisničkih sesija preko Socket.io konekcija.
 * Price Engine koristi ovo da preskoči LLM analizu i trade execution
 * za korisnike koji nemaju aktivnu sesiju (izlogovani su).
 *
 * Mehanizam:
 *   1. Socket.io `join-user` događaj → registruje user-a kao aktivan
 *   2. Socket.io `disconnect` → uklanja user-a
 *   3. PriceEngine proverava `hasActiveUsers()` pre Faze 3 i 4
 *
 * Problem: Kod `polling` transport-a, Socket.io može izgubiti sesiju između
 * heartbeat-ova (svakih ~25s). Zato koristimo vremenski buffer od 60s —
 * ako je bilo koja sesija bila aktivna u poslednjih 60s, smatramo da je
 * korisnik i dalje aktivan.
 */

type SessionCallback = (activeCount: number) => void;

export class SessionTracker {
  private static activeUsers: Set<number> = new Set();
  private static callbacks: SessionCallback[] = [];

  /** Vreme poslednje aktivnosti bilo kog korisnika (ms) */
  private static lastActivityTime: number = 0;

  /** Koliko dugo smatramo korisnika aktivnim nakon poslednje aktivnosti (ms) */
  private static readonly ACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minuta (bilo je 60s)

  /** Registruj korisnika kao aktivan (poziva se na `join-user` Socket.io događaj) */
  static onUserConnected(userId: number): void {
    const wasEmpty = SessionTracker.activeUsers.size === 0;
    SessionTracker.activeUsers.add(userId);
    SessionTracker.lastActivityTime = Date.now();
    if (wasEmpty && SessionTracker.activeUsers.size === 1) {
      SessionTracker.log(`👤 First user connected (ID: ${userId}) — resuming services`);
    }
    SessionTracker.notify();
  }

  /** Ukloni korisnika (poziva se na Socket.io `disconnect`) */
  static onUserDisconnected(userId: number): void {
    SessionTracker.activeUsers.delete(userId);
    SessionTracker.lastActivityTime = Date.now();
    if (SessionTracker.activeUsers.size === 0) {
      SessionTracker.log('👤 All users disconnected — pausing services');
    }
    SessionTracker.notify();
  }

  /**
   * Obeleži aktivnost (poziva se na svaki HTTP zahtev od frontenda).
   * Ovo omogućava da SessionTracker zna da je frontend i dalje aktivan
   * čak i ako Socket.io sesija privremeno nije detektovana.
   */
  static onActivity(): void {
    SessionTracker.lastActivityTime = Date.now();
  }

  /** Broj trenutno aktivnih korisnika */
  static getActiveCount(): number {
    return SessionTracker.activeUsers.size;
  }

  /**
   * Da li je konkretan korisnik trenutno aktivan (ima aktivnu Socket.io sesiju)?
   *
   * Auto-Trader koristi ovo da proveri da li user sme da trguje dok je izlogovan.
   * Kada je `auto_trade_runs_logged_out` true, Auto-Trader NE zove ovaj metod
   * i radi nezavisno od sesije.
   */
  static hasUserActive(userId: number): boolean {
    return SessionTracker.activeUsers.has(userId);
  }

  /**
   * Da li postoji bar jedan aktivan korisnik?
   *
   * Koristi vremenski buffer: ako je bilo aktivnosti u poslednjih 60s,
   * smatramo da je korisnik i dalje aktivan (čak i ako je Socket.io
   * sesija izgubljena između heartbeat-ova).
   */
  static hasActiveUsers(): boolean {
    if (SessionTracker.activeUsers.size > 0) return true;

    // Ako nema aktivnih sesija, ali je bilo aktivnosti u poslednjih 60s
    const timeSinceLastActivity = Date.now() - SessionTracker.lastActivityTime;
    return timeSinceLastActivity < SessionTracker.ACTIVITY_TIMEOUT_MS;
  }

  /** Resetuj sve sesije (poziva se na restart servera) */
  static reset(): void {
    SessionTracker.activeUsers.clear();
    SessionTracker.callbacks = [];
    SessionTracker.lastActivityTime = 0;
  }

  /**
   * Subscribe na promene broja aktivnih korisnika.
   * Vraća unsubscribe funkciju.
   */
  static onChange(cb: SessionCallback): () => void {
    SessionTracker.callbacks.push(cb);
    return () => {
      SessionTracker.callbacks = SessionTracker.callbacks.filter(c => c !== cb);
    };
  }

  private static notify(): void {
    const count = SessionTracker.activeUsers.size;
    for (const cb of SessionTracker.callbacks) {
      try { cb(count); } catch { /* ignore */ }
    }
  }

  private static log(message: string): void {
    try {
      // eslint-disable-next-line no-console
    } catch {
      // ignore
    }
  }
}

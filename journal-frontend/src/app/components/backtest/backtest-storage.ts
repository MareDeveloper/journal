/**
 * Backtest Storage — čuvanje replay sesija u LocalStorage.
 *
 * Bez Angular DI i bez direktnog `window` pristupa: `Storage` se prosleđuje, pa
 * se modul može testirati sa in-memory implementacijom (i u Node-u gde nema
 * localStorage).
 *
 * ŠTA SE ČUVA
 * -----------
 * Samo KORISNIKOV RAD — nikad sveće. Sveće se ponovo dohvate sa backenda (i to iz
 * keša, 0 API poziva). Zato sesija ostaje mala (~nekoliko KB) i nikad ne može da
 * probije LocalStorage kvotu od ~5 MB.
 *
 *   {
 *     version: 1,
 *     pair, timeframe,
 *     cursor,          // gde je replay stao
 *     formStopLoss, formTakeProfit,   // poslednji uneti nivoi
 *     trades: [...],   // zatvoreni + eventualno otvoren
 *   }
 *
 * VERZIJA
 * -------
 * `version` postoji da bi buduće izmene formata mogle da odbace stare zapise
 * umesto da aplikacija pukne na njima.
 */

import type { SimTrade } from './trade-simulator';
import type { Drawing } from './drawing-model';

/** Prefiks za sve ključeve — da ne kolidira sa drugim app podacima. */
const KEY_PREFIX = 'journal.backtest.session.';
/** Maksimalan broj sačuvanih sesija (najstarije se brišu). */
const MAX_SESSIONS = 20;
const SCHEMA_VERSION = 1;

export interface StoredSession {
  id: string;
  name: string;
  pair: string;
  timeframe: string;
  /** Indeks poslednje vidljive sveće u trenutku čuvanja. */
  cursor: number;
  formStopLoss: number | null;
  formTakeProfit: number | null;
  /** Svi trejdovi (otvoreni je onaj sa outcome === null). */
  trades: SimTrade[];
  /** Crteži na chartu (zone, trendovi, trouglovi, nivoi). Opciono za stare zapise. */
  drawings?: Drawing[];
  /** UNIX ms — za sortiranje liste. */
  savedAt: number;
}

/** Minimalni `Storage` ugovor (localStorage ga ispunjava). */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

/** In-memory zamena za testove (i fallback kad localStorage nije dostupan). */
export function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
    key: (i) => Array.from(map.keys())[i] ?? null,
    get length() { return map.size; },
  };
}

/** Da li je zapis strukturno validan (štiti od ručno pokvarenog LS-a). */
export function isValidSession(value: any): value is StoredSession {
  if (!value || typeof value !== 'object') return false;
  if (value.version !== SCHEMA_VERSION) return false;
  if (typeof value.id !== 'string' || !value.id) return false;
  if (typeof value.pair !== 'string' || !value.pair) return false;
  if (typeof value.timeframe !== 'string' || !value.timeframe) return false;
  if (!Array.isArray(value.trades)) return false;
  if (!Number.isFinite(value.cursor) || value.cursor < -1) return false;
  return true;
}

export class BacktestStorage {
  constructor(private storage: StorageLike) {}

  /** Ključ za dati id sesije. */
  private key(id: string): string {
    return `${KEY_PREFIX}${id}`;
  }

  /** Sačuvaj sesiju. Vraća false ako je zapis prevelik ili storage pun. */
  save(session: Omit<StoredSession, 'savedAt'> & { savedAt?: number }): boolean {
    const record = {
      ...session,
      version: SCHEMA_VERSION,
      savedAt: session.savedAt ?? Date.now(),
    };
    try {
      this.storage.setItem(this.key(session.id), JSON.stringify(record));
      this.pruneOldSessions();
      return true;
    } catch {
      // QuotaExceededError ili storage onemogućen — ne rušimo stranicu.
      return false;
    }
  }

  /** Učitaj jednu sesiju (ili null ako ne postoji / nije validna). */
  load(id: string): StoredSession | null {
    try {
      const raw = this.storage.getItem(this.key(id));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!isValidSession(parsed)) return null;
      return parsed as StoredSession;
    } catch {
      return null;
    }
  }

  /** Obriši sesiju. */
  remove(id: string): void {
    try {
      this.storage.removeItem(this.key(id));
    } catch { /* ignore */ }
  }

  /** Sve sačuvane sesije, najnovije prvo. */
  list(): StoredSession[] {
    const out: StoredSession[] = [];
    try {
      for (let i = 0; i < this.storage.length; i++) {
        const k = this.storage.key(i);
        if (!k || !k.startsWith(KEY_PREFIX)) continue;
        const raw = this.storage.getItem(k);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw);
          if (isValidSession(parsed)) out.push(parsed as StoredSession);
        } catch { /* preskoči pokvaren zapis */ }
      }
    } catch { /* storage nedostupan */ }
    return out.sort((a, b) => b.savedAt - a.savedAt);
  }

  /** Obriši sve backtest sesije (ne dira druge app podatke). */
  clearAll(): void {
    for (const s of this.list()) this.remove(s.id);
  }

  /** Zadrži samo najnovijih `MAX_SESSIONS`. */
  private pruneOldSessions(): void {
    const all = this.list();
    if (all.length <= MAX_SESSIONS) return;
    for (const old of all.slice(MAX_SESSIONS)) this.remove(old.id);
  }
}
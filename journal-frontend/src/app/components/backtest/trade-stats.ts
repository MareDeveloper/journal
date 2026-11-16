/**
 * Trade Statistics — agregacija zatvorenih trejdova.
 *
 * Čista funkcija nad nizom `SimTrade`: nema stanja, nema DOM-a. Zato se svaki broj
 * (win rate, avg R, po sesiji) može proveriti deterministički.
 *
 * SESIJE
 * ------
 * Sesija se određuje iz VREMENA ULAZA u UTC — ista tabela kao backend
 * (`services/trading-sessions.ts`). Trejd koji uđe u 21:30 UTC pripada New York-u
 * (12:00–21:00) samo ako je close unutar prozora; inače je "outside".
 * Preklapanja: London 07:00–16:00 i New York 12:00–21:00 se preklapaju 12:00–16:00
 * — tada se prijavljuje PRVA sesija po redosledu (London), da zbir po sesijama ne
 * bi premašio broj trejdova.
 */

import type { SimTrade, TradeDirection } from './trade-simulator';

export type SessionId = 'asia' | 'london' | 'newyork' | 'australia' | 'outside';

export interface SessionWindow {
  id: SessionId;
  label: string;
  fromUtc: number;   // minuti od UTC ponoći
  toUtc: number;
  crossesMidnight: boolean;
}

/** Iste granice kao backend `TRADING_SESSIONS`. */
export const SESSION_WINDOWS: SessionWindow[] = [
  { id: 'australia', label: 'Australia', fromUtc: 1260, toUtc: 360, crossesMidnight: true },
  { id: 'asia', label: 'Asia', fromUtc: 0, toUtc: 540, crossesMidnight: false },
  { id: 'london', label: 'London', fromUtc: 420, toUtc: 960, crossesMidnight: false },
  { id: 'newyork', label: 'New York', fromUtc: 720, toUtc: 1260, crossesMidnight: false },
];

/** Redosled provere pri preklapanju (London pre New York-a, kao u backend-u). */
const SESSION_PRIORITY: SessionId[] = ['london', 'newyork', 'asia', 'australia'];

/** Kojoj sesiji pripada dati UNIX timestamp (sekunde)? */
export function sessionForTime(unixSeconds: number): SessionId {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return 'outside';
  const d = new Date(unixSeconds * 1000);
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();

  for (const id of SESSION_PRIORITY) {
    const w = SESSION_WINDOWS.find((x) => x.id === id);
    if (!w) continue;
    const inside = w.crossesMidnight
      ? minutes >= w.fromUtc || minutes < w.toUtc
      : minutes >= w.fromUtc && minutes < w.toUtc;
    if (inside) return id;
  }
  return 'outside';
}

export function sessionLabel(id: SessionId): string {
  if (id === 'outside') return 'Outside sessions';
  return SESSION_WINDOWS.find((w) => w.id === id)?.label || id;
}

export interface GroupStats {
  trades: number;
  wins: number;
  losses: number;
  /** 0-100, zaokruženo. `null` kada nema trejdova (nikad 0/0 → NaN). */
  winRate: number | null;
  totalR: number;
  avgR: number | null;
}

export interface TradeStats extends GroupStats {
  /** Trejdovi po sesiji ulaska. */
  bySession: Record<SessionId, GroupStats>;
  /** Trejdovi po smeru. */
  byDirection: Record<TradeDirection, GroupStats>;
  bestR: number | null;
  worstR: number | null;
  /** Ručno zatvoreni trejdovi (outcome 'manual'), brojani u sve gore. */
  manual: number;
}

function emptyGroup(): GroupStats {
  return { trades: 0, wins: 0, losses: 0, winRate: null, totalR: 0, avgR: null };
}

/** Saberi grupu iz liste trejdova. */
function sumGroup(trades: SimTrade[]): GroupStats {
  const g = emptyGroup();
  for (const t of trades) {
    const r = t.rMultiple ?? 0;
    g.trades += 1;
    g.totalR += r;
    // `win` = pogodio TP. `loss` i `manual` idu u gubitke za win-rate svrhe, jer
    // manual trejd sa pozitivnim R NIJE "pobeda sistema" — čovek je odlučio da izađe.
    if (t.outcome === 'win') g.wins += 1;
    else g.losses += 1;
  }
  if (g.trades > 0) {
    g.winRate = Math.round((g.wins / g.trades) * 100);
    g.avgR = g.totalR / g.trades;
  }
  return g;
}

/**
 * Izračunaj kompletnu statistiku iz zatvorenih trejdova.
 * Nikad ne vraća NaN — prazna lista daje nule i `null` za izvedene vrednosti.
 */
export function computeStats(trades: SimTrade[]): TradeStats {
  const list = (trades || []).filter((t) => t && t.outcome !== null);
  const base = sumGroup(list);

  const bySession = {} as Record<SessionId, GroupStats>;
  for (const id of [...SESSION_PRIORITY, 'outside' as SessionId]) {
    bySession[id] = sumGroup(list.filter((t) => sessionForTime(t.entryTime) === id));
  }

  const byDirection = {
    BUY: sumGroup(list.filter((t) => t.direction === 'BUY')),
    SELL: sumGroup(list.filter((t) => t.direction === 'SELL')),
  } as Record<TradeDirection, GroupStats>;

  const rs = list.map((t) => t.rMultiple).filter((r): r is number => Number.isFinite(r));

  return {
    ...base,
    bySession,
    byDirection,
    bestR: rs.length ? Math.max(...rs) : null,
    worstR: rs.length ? Math.min(...rs) : null,
    manual: list.filter((t) => t.outcome === 'manual').length,
  };
}
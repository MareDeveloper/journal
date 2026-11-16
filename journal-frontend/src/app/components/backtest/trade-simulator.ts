/**
 * Trade Simulator — state machine jednog simuliranog trejda.
 *
 * Bez Angular DI i bez DOM-a: prima sveće i menja stanje trejda. Zato se P&L i
 * R kalkulacija mogu proveriti deterministički, bez browsera.
 *
 * SL I TP SU RUČNI
 * ----------------
 * Korisnik unosi SL i TP cene PRE ulaska (kao na živom tržištu: prvo vidi setup,
 * pa odredi gde mu je stop i gde cilj). Simulator ih NE pogađa — samo validira i
 * prati da li ih je cena dotakla.
 *
 * ŠTA SE BROJI KAO POGODAK
 * ------------------------
 * Odlučuje se po CLOSE-u sveće, ne po wick-u. `high`/`low` dodiruju nivo stalno
 * (šum unutar sveće), pa bi "touch" pravilo davalo lažne pogotke. Close je ono što
 * korisnik vidi kao izvršenje na kraju sveće i poklapa se sa replay-om koji crta
 * zatvorene sveće.
 *
 * Ako u ISTOJ sveći close preskoči i SL i TP (retko, na velikim svećama), trejd se
 * broji kao LOSS — konzervativna pretpostavka: kad ne znamo šta je bilo prvo, ne
 * smemo sebi da pripisujemo dobitak.
 */

export type TradeDirection = 'BUY' | 'SELL';

/** Kako je trejd zatvoren. */
export type TradeOutcome = 'win' | 'loss' | 'manual';

export interface SimTrade {
  id: number;
  direction: TradeDirection;
  /** Cena ulaza (close sveće na kojoj je trejd otvoren). */
  entry: number;
  /** Korisnikov stop-loss. */
  stopLoss: number;
  /** Korisnikov take-profit. */
  takeProfit: number;
  /** Vreme ulaza — UNIX sekunde. */
  entryTime: number;
  /** Indeks sveće ulaza u replay nizu (za marker). */
  entryIndex: number;
  exitTime: number | null;
  exitIndex: number | null;
  exitPrice: number | null;
  outcome: TradeOutcome | null;
  /** Rezultat u R (1 R = rizik do stopa). Dobitak je +RR, gubitak −1. */
  rMultiple: number | null;
  /** Rezultat u pips/poenima (exit − entry, u smeru trejda). */
  pips: number | null;
}

export interface OpenTradeRequest {
  direction: TradeDirection;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  entryTime: number;
  entryIndex: number;
}

export interface SimulatorResult {
  ok: boolean;
  /** Zašto unos nije prihvaćen (kada `ok === false`). */
  error?: string;
  trade?: SimTrade;
}

/**
 * Validacija unosa SL/TP. Vraća poruku greške ili null.
 *
 *   - BUY : SL < entry < TP
 *   - SELL: TP < entry < SL
 *   - sve tri cene konačne i > 0; rizik mora biti > 0
 */
export function validateLevels(req: OpenTradeRequest): string | null {
  const { direction, entry, stopLoss, takeProfit } = req;
  if (![entry, stopLoss, takeProfit].every((v) => Number.isFinite(v) && v > 0)) {
    return 'Entry, stop-loss and take-profit must all be positive numbers.';
  }
  if (direction === 'BUY') {
    if (!(stopLoss < entry)) return 'For a BUY the stop-loss must be BELOW the entry.';
    if (!(takeProfit > entry)) return 'For a BUY the take-profit must be ABOVE the entry.';
  } else {
    if (!(stopLoss > entry)) return 'For a SELL the stop-loss must be ABOVE the entry.';
    if (!(takeProfit < entry)) return 'For a SELL the take-profit must be BELOW the entry.';
  }
  if (Math.abs(entry - stopLoss) <= 0) return 'Risk distance is zero — move the stop-loss.';
  return null;
}

export class TradeSimulator {
  private nextId = 1;
  private open: SimTrade | null = null;
  private closed: SimTrade[] = [];

  /** Sveće trenutne sesije (postavlja ih komponenta pri učitavanju). */
  private candles: Array<{ time: number; high: number; low: number; close: number }> = [];

  /** Emituje se kad se trejd otvori, zatvori ili mu se promeni P&L. */
  onChange: (() => void) | null = null;

  /** Postavi sveće sesije (poziva se pri load-u podataka). */
  setCandles(candles: Array<{ time: number; high: number; low: number; close: number }>): void {
    this.candles = candles || [];
  }

  /** Resetuj sve (nova sesija / novi instrument). */
  reset(): void {
    this.open = null;
    this.closed = [];
    this.nextId = 1;
    this.emit();
  }

  getOpenTrade(): SimTrade | null {
    return this.open;
  }

  getClosedTrades(): SimTrade[] {
    return [...this.closed];
  }

  /**
   * Vrati stanje iz sačuvane sesije (LocalStorage).
   *
   * Otvoreni trejd (outcome === null) se restaurira kao otvoren, zatvoreni idu u
   * `closed`. `nextId` se pomera iznad najvišeg postojećeg da novi trejdovi ne bi
   * dobili duplikat id.
   */
  restore(trades: SimTrade[] | undefined | null): void {
    const list = Array.isArray(trades) ? trades : [];
    this.closed = [];
    this.open = null;
    let maxId = 0;

    for (const t of list) {
      if (!t || typeof t !== 'object') continue;
      if (Number.isFinite(t.id)) maxId = Math.max(maxId, t.id);
      if (t.outcome === null) {
        // Samo jedan otvoren trejd može postojati; ako ih je više, prvi pobedi.
        if (!this.open) this.open = { ...t };
      } else {
        this.closed.push({ ...t });
      }
    }

    this.nextId = maxId + 1;
    this.emit();
  }

  /** Otvori trejd. Vraća grešku ako je već otvoren ili su nivoi nevalidni. */
  openTrade(req: OpenTradeRequest): SimulatorResult {
    if (this.open) {
      return { ok: false, error: 'A trade is already open. Close it first.' };
    }
    const err = validateLevels(req);
    if (err) return { ok: false, error: err };

    const trade: SimTrade = {
      id: this.nextId++,
      direction: req.direction,
      entry: req.entry,
      stopLoss: req.stopLoss,
      takeProfit: req.takeProfit,
      entryTime: req.entryTime,
      entryIndex: req.entryIndex,
      exitTime: null,
      exitIndex: null,
      exitPrice: null,
      outcome: null,
      rMultiple: null,
      pips: null,
    };
    this.open = trade;
    this.emit();
    return { ok: true, trade };
  }

  /**
   * Proveri da li je sveća na `index` zatvorila trejd.
   * Poziva se za SVAKU sveću koju replay otkrije.
   */
  onCandle(index: number): void {
    const trade = this.open;
    if (!trade || index <= trade.entryIndex) return;
    const c = this.candles[index];
    if (!c) return;

    const hitSl = trade.direction === 'BUY' ? c.close <= trade.stopLoss : c.close >= trade.stopLoss;
    const hitTp = trade.direction === 'BUY' ? c.close >= trade.takeProfit : c.close <= trade.takeProfit;

    if (hitSl && hitTp) {
      // Ista sveća preskočila oba nivoa — konzervativno: LOSS.
      this.closeTrade(trade.stopLoss, c.time, index, 'loss');
      return;
    }
    if (hitTp) {
      this.closeTrade(trade.takeProfit, c.time, index, 'win');
      return;
    }
    if (hitSl) {
      this.closeTrade(trade.stopLoss, c.time, index, 'loss');
      return;
    }
    // Samo P&L se promenio — emituj da UI osveži broj.
    this.emit();
  }

  /** Ručno zatvori trejd na prosleđenoj ceni (npr. close trenutne sveće). */
  closeManually(price: number, time: number, index: number): void {
    if (!this.open) return;
    this.closeTrade(price, time, index, 'manual');
  }

  /** Trenutni (nerealizovani) R za datu cenu. */
  unrealizedR(currentPrice: number): number | null {
    const t = this.open;
    if (!t) return null;
    const risk = Math.abs(t.entry - t.stopLoss);
    if (risk <= 0) return null;
    const move = t.direction === 'BUY' ? currentPrice - t.entry : t.entry - currentPrice;
    return move / risk;
  }

  private closeTrade(price: number, time: number, index: number, outcome: TradeOutcome): void {
    const t = this.open!;
    const risk = Math.abs(t.entry - t.stopLoss);
    const move = t.direction === 'BUY' ? price - t.entry : t.entry - price;

    t.exitPrice = price;
    t.exitTime = time;
    t.exitIndex = index;
    t.outcome = outcome;
    t.rMultiple = risk > 0 ? move / risk : 0;
    t.pips = move;

    this.closed.push(t);
    this.open = null;
    this.emit();
  }

  private emit(): void {
    this.onChange?.();
  }
}
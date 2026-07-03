/**
 * Candle Builder Service
 *
 * Građenje OHLC sveća u realnom vremenu od tick podataka (bid/ask).
 * Svaki par ima svoj CandleBuilder za svaki vremenski okvir (timeframe).
 *
 * Kako radi:
 *   1. Prima tick (bid, ask, timestamp)
 *   2. Ažurira trenutnu (otvorenu) sveću
 *   3. Kada vreme istekne, zatvara sveću i vraća CandleCloseEvent
 *   4. Otvara novu sveću
 *
 * Ovo je čista TypeScript logika — nema spoljnih zavisnosti (Strapi, API, DB).
 */

// ================================================
// TIPOVI
// ================================================

export interface Candle {
  /** Početna cena sveće */
  open: number;
  /** Najviša cena tokom sveće */
  high: number;
  /** Najniža cena tokom sveće */
  low: number;
  /** Zatvarajuća cena sveće */
  close: number;
  /** Volume (broj tick-ova, ne pravi volume — Capital.com stream ne daje volume) */
  volume: number;
  /** Timestamp početka sveće (ms) — kada je sveća otvorena */
  openTime: number;
  /** Timestamp zatvaranja sveće (ms) */
  closeTime: number;
  /** Da li je sveća kompletna (zatvorena) */
  isComplete: boolean;
}

export interface Tick {
  epic: string;
  bid: number;
  ask: number;
  timestamp: number; // ms
}

/**
 * Događaj koji se emituje kada se sveća zatvori.
 * Sadrži kompletnu sveću i informacije o tome da li je close unutar zone.
 */
export interface CandleCloseEvent {
  epic: string;
  resolutionMinutes: number;
  candle: Candle;
  /** Mid price na zatvaranju */
  closeMid: number;
  /** Da li je close cena unutar zadate zone */
  isInZone: boolean;
  /** zoneMin i zoneMax prosleđeni pri proveri */
  zoneMin: number;
  zoneMax: number;
}

// ================================================
// CANDLE BUILDER — jedan po paru + timeframe
// ================================================

export class CandleBuilder {
  private currentCandle: Candle | null = null;
  private resolutionMinutes: number;
  private epic: string;
  private tickCount: number = 0;

  /** Vreme otvaranja poslednje zatvorene sveće — sprečava duplikate */
  private lastClosedCandleOpenTime: number = -1;

  constructor(epic: string, resolutionMinutes: number) {
    this.epic = epic;
    this.resolutionMinutes = resolutionMinutes;
  }

  /**
   * Obradi novi tick i ažurira trenutnu sveću.
   *
   * @returns CandleCloseEvent ako se sveća upravo zatvorila, inače null
   */
  processTick(bid: number, ask: number, timestamp: number): CandleCloseEvent | null {
    const midPrice = (bid + ask) / 2;
    const resolutionMs = this.resolutionMinutes * 60 * 1000;

    // Izračunaj u koju sveću ovaj tick pripada
    const candleOpenTime = Math.floor(timestamp / resolutionMs) * resolutionMs;
    const candleCloseTime = candleOpenTime + resolutionMs;

    // Ako nemamo otvorenu sveću, kreiraj prvu
    if (!this.currentCandle) {
      this.currentCandle = {
        open: midPrice,
        high: midPrice,
        low: midPrice,
        close: midPrice,
        volume: 1,
        openTime: candleOpenTime,
        closeTime: candleCloseTime,
        isComplete: false,
      };
      this.tickCount = 1;
      return null;
    }

    // Ako je tick u okviru trenutne sveće — ažuriraj je
    if (candleOpenTime === this.currentCandle.openTime) {
      this.currentCandle.high = Math.max(this.currentCandle.high, midPrice);
      this.currentCandle.low = Math.min(this.currentCandle.low, midPrice);
      this.currentCandle.close = midPrice;
      this.currentCandle.volume += 1;
      this.tickCount++;
      return null;
    }

    // Ako je tick izvan trenutne sveće — ZATVORI staru, otvori novu
    if (candleOpenTime > this.currentCandle.openTime) {
      // Ne emituj duplikat (isti openTime već emitovan)
      if (this.currentCandle.openTime === this.lastClosedCandleOpenTime) {
        // Samo ažuriraj novu sveću bez emitovanja starog eventa
        if (candleOpenTime > this.currentCandle.openTime) {
          this.currentCandle = {
            open: midPrice,
            high: midPrice,
            low: midPrice,
            close: midPrice,
            volume: 1,
            openTime: candleOpenTime,
            closeTime: candleCloseTime,
            isComplete: false,
          };
          this.tickCount = 1;
        }
        return null;
      }

      // Zatvori staru sveću
      this.currentCandle.isComplete = true;
      this.lastClosedCandleOpenTime = this.currentCandle.openTime;

      // Sačuvaj staru sveću za event
      const closedCandle: Candle = { ...this.currentCandle };

      // Otvori novu sveću
      this.currentCandle = {
        open: midPrice,
        high: midPrice,
        low: midPrice,
        close: midPrice,
        volume: 1,
        openTime: candleOpenTime,
        closeTime: candleCloseTime,
        isComplete: false,
      };
      this.tickCount = 1;

      // Vrati close event (bez zone provere — zona se prosleđuje spolja)
      return {
        epic: this.epic,
        resolutionMinutes: this.resolutionMinutes,
        candle: closedCandle,
        closeMid: closedCandle.close,
        isInZone: false, // Popunjava pozivalac
        zoneMin: 0,
        zoneMax: 0,
      };
    }

    // Ako je timestamp stariji od trenutne sveće (retko, ali moguće) — ignoriši
    return null;
  }

  /**
   * Proveri da li je close cena zatvorene sveće unutar zadate zone.
   * Poziva se NAKON što processTick vrati CandleCloseEvent.
   */
  static isCloseInZone(candle: Candle, zoneMin: number, zoneMax: number): boolean {
    return candle.close >= zoneMin && candle.close <= zoneMax;
  }

  /**
   * Proveri da li je bilo koja cena sveće (high/low) dotakla zonu.
   * Ovo je "softer" provera — cena je bila u zoni tokom sveće, ali se zatvorila van.
   */
  static isTouchInZone(candle: Candle, zoneMin: number, zoneMax: number): boolean {
    return candle.high >= zoneMin && candle.low <= zoneMax;
  }

  /**
   * Vrati trenutnu (otvorenu) sveću.
   */
  getCurrentCandle(): Candle | null {
    return this.currentCandle;
  }

  /**
   * Resetuj builder (npr. kada korisnik promeni timeframe).
   */
  reset(): void {
    this.currentCandle = null;
    this.tickCount = 0;
    this.lastClosedCandleOpenTime = -1;
  }

  /**
   * Broj primljenih tick-ova u trenutnoj sveći.
   */
  getTickCount(): number {
    return this.tickCount;
  }

  /**
   * Konvertuj timeframe string u minute.
   * Podržani: '5m', '15m', '1H' (60), '4H' (240), '1D' (1440)
   */
  static parseTimeframe(timeframe: string): number {
    const match = timeframe.match(/^(\d+)([mHd])$/);
    if (!match) {
      throw new Error(`Invalid timeframe format: "${timeframe}". Use format like "15m", "1H", "4H", "1D"`);
    }

    const value = parseInt(match[1], 10);
    const unit = match[2];

    switch (unit) {
      case 'm': return value;
      case 'H': return value * 60;
      case 'd': return value * 1440;
      default: throw new Error(`Unknown timeframe unit: "${unit}"`);
    }
  }
}

// ================================================
// CANDLE BUILDER MANAGER — upravlja svim builder-ima
// ================================================

export class CandleBuilderManager {
  /** 
   * Map: key = `${epic}:${resolutionMinutes}`, value = CandleBuilder
   * Npr. "EURUSD:15" za EUR/USD na 15-minutnom timeframe-u
   */
  private builders: Map<string, CandleBuilder> = new Map();

  // Statistika
  private totalTicksProcessed: number = 0;
  private totalCandlesClosed: number = 0;

  /**
   * Dobavi ili kreiraj CandleBuilder za dati epic i timeframe.
   *
   * @param epic — Capital.com epic kod (npr. "EURUSD", "GOLD")
   * @param timeframe — vremenski okvir (npr. "15m", "1H", "4H")
   * @returns CandleBuilder instanca
   */
  getOrCreateBuilder(epic: string, timeframe: string): CandleBuilder {
    const resolutionMinutes = CandleBuilder.parseTimeframe(timeframe);
    const key = this.buildKey(epic, resolutionMinutes);

    let builder = this.builders.get(key);
    if (!builder) {
      builder = new CandleBuilder(epic, resolutionMinutes);
      this.builders.set(key, builder);
    }

    return builder;
  }

  /**
   * Obradi tick kroz odgovarajući builder.
   * Ako se sveća zatvorila, proverava da li je close unutar zone.
   *
   * @returns CandleCloseEvent ako se sveća zatvorila, inače null
   */
  processTick(
    epic: string,
    bid: number,
    ask: number,
    timestamp: number,
    timeframe: string,
    zoneMin?: number,
    zoneMax?: number
  ): CandleCloseEvent | null {
    const builder = this.getOrCreateBuilder(epic, timeframe);
    const event = builder.processTick(bid, ask, timestamp);

    this.totalTicksProcessed++;

    if (event) {
      this.totalCandlesClosed++;

      // Dodaj informaciju o zoni ako je prosleđena
      if (zoneMin !== undefined && zoneMax !== undefined) {
        event.zoneMin = zoneMin;
        event.zoneMax = zoneMax;
        event.isInZone = CandleBuilder.isCloseInZone(event.candle, zoneMin, zoneMax);
      }

      return event;
    }

    return null;
  }

  /**
   * Obradi tick za SVE vremenske okvire koje pratimo.
   * Ovo je korisno kada isti tick treba da ažurira i 5m i 15m i 1H sveće.
   *
   * @returns Niz CandleCloseEvent-ova (jedan po timeframe-u koji se zatvorio)
   */
  processTickForAllTimeframes(
    epic: string,
    bid: number,
    ask: number,
    timestamp: number,
    timeframes: string[],
    zoneMin?: number,
    zoneMax?: number
  ): CandleCloseEvent[] {
    const events: CandleCloseEvent[] = [];

    for (const timeframe of timeframes) {
      const event = this.processTick(epic, bid, ask, timestamp, timeframe, zoneMin, zoneMax);
      if (event) {
        events.push(event);
      }
    }

    return events;
  }

  /**
   * Dobavi builder za dati epic i timeframe.
   */
  getBuilder(epic: string, timeframe: string): CandleBuilder | undefined {
    const resolutionMinutes = CandleBuilder.parseTimeframe(timeframe);
    return this.builders.get(this.buildKey(epic, resolutionMinutes));
  }

  /**
   * Ukloni builder (npr. kada korisnik isključi praćenje para).
   */
  removeBuilder(epic: string, timeframe: string): boolean {
    const resolutionMinutes = CandleBuilder.parseTimeframe(timeframe);
    return this.builders.delete(this.buildKey(epic, resolutionMinutes));
  }

  /**
   * Resetuj sve buildere (npr. pri restartu).
   */
  resetAll(): void {
    this.builders.clear();
    this.totalTicksProcessed = 0;
    this.totalCandlesClosed = 0;
  }

  /**
   * Vrati statistiku za monitoring.
   */
  getStats(): { totalBuilders: number; totalTicksProcessed: number; totalCandlesClosed: number } {
    return {
      totalBuilders: this.builders.size,
      totalTicksProcessed: this.totalTicksProcessed,
      totalCandlesClosed: this.totalCandlesClosed,
    };
  }

  /**
   * Generiši ključ za Map-u.
   */
  private buildKey(epic: string, resolutionMinutes: number): string {
    return `${epic}:${resolutionMinutes}`;
  }
}

// ================================================
// POMOĆNE FUNKCIJE
// ================================================

/**
 * Konvertuj Capital.com resolution string u minute.
 * Capital.com koristi: 'MINUTE_5', 'MINUTE_15', 'HOUR', 'DAY'
 */
export function capitalResolutionToMinutes(resolution: string): number {
  switch (resolution) {
    case 'MINUTE': return 1;
    case 'MINUTE_5': return 5;
    case 'MINUTE_10': return 10;
    case 'MINUTE_15': return 15;
    case 'MINUTE_30': return 30;
    case 'HOUR': return 60;
    case 'HOUR_2': return 120;
    case 'HOUR_3': return 180;
    case 'HOUR_4': return 240;
    case 'DAY': return 1440;
    case 'WEEK': return 10080;
    default: {
      // Pokušaj parsiranja 'MINUTE_N' formata
      const match = resolution.match(/^MINUTE_(\d+)$/);
      if (match) return parseInt(match[1], 10);
      
      const matchHour = resolution.match(/^HOUR_(\d+)$/);
      if (matchHour) return parseInt(matchHour[1], 10) * 60;
      
      throw new Error(`Unknown Capital.com resolution: "${resolution}"`);
    }
  }
}

/**
 * Konvertuj minute u Capital.com resolution string.
 */
export function minutesToCapitalResolution(minutes: number): string {
  if (minutes < 60) {
    if (minutes === 1) return 'MINUTE';
    if (minutes === 5) return 'MINUTE_5';
    if (minutes === 10) return 'MINUTE_10';
    if (minutes === 15) return 'MINUTE_15';
    if (minutes === 30) return 'MINUTE_30';
    // Ako nije standardni, vrati MINUTE_N
    return `MINUTE_${minutes}`;
  } else if (minutes < 1440) {
    const hours = minutes / 60;
    if (hours === 1) return 'HOUR';
    if (hours === 2) return 'HOUR_2';
    if (hours === 3) return 'HOUR_3';
    if (hours === 4) return 'HOUR_4';
    return `HOUR_${hours}`;
  } else if (minutes === 1440) {
    return 'DAY';
  } else {
    return 'WEEK';
  }
}

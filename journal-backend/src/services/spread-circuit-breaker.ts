/**
 * SPREAD CIRCUIT BREAKER
 *
 * Real-time detection of abnormal spread widening (news events, low liquidity).
 *
 * Kako radi:
 *   1. Prima svaki tick (bid, ask) za svaki epic
 *   2. Održava EWMA (Exponential Weighted Moving Average) baseline spread-a
 *   3. Ako trenutni spread > TRIGGER_RATIO × baseline → aktivira circuit breaker
 *   4. Dok je breaker aktivan, EWMA baseline se NE ažurira (sprečava "baseline pollution")
 *   5. Breaker ostaje aktivan AUTO_RESET_MS (10 minuta), ili se ranije resetuje
 *      ako spread padne ispod RECOVERY_RATIO × baseline na dovoljno uzastopnih tick-ova
 *   6. RECOVERY_RATIO je niži od TRIGGER_RATIO (npr. 1.5× vs 3.0×) — ovo je hysteresis
 *      koja sprečava oscilaciju (breaker on/off/on/off)
 *
 * EWMA prednost: Sporo prilagođavanje znači da se baseline prirodno adaptira
 * na London/New York open bez hardkodovanih limita.
 *
 * Zaštita od baseline pollution: Dok je breaker aktivan, EWMA se NE ažurira.
 * Ovo sprečava da abnormalni spreadovi tokom news eventa "zagade" baseline,
 * što bi dovelo do lažnog auto-reseta dok je tržište još u haosu.
 *
 * Integracija:
 *   - CapitalStream: poziva circuitBreaker.update() pre onTick callback-a
 *   - PriceEngine: poziva circuitBreaker.isCircuitBroken() na početku processTick()
 *   - Oba nivoa su redundantna zaštita (defense in depth)
 */

// ================================================
// TIPOVI
// ================================================

export interface SpreadStatus {
  epic: string;
  currentSpread: number;
  baselineSpread: number;
  ratio: number;             // current / baseline (npr. 4.2 = 4.2× normal)
  isBroken: boolean;
  brokenSince: number;       // timestamp when breaker tripped (0 if not broken)
  autoResetAt: number;       // timestamp when breaker will auto-reset (0 if not broken)
  ticksSinceLastBreak: number; // koliko tick-ova je prošlo od poslednjeg prekida
}

export interface SpreadCircuitBreakerConfig {
  /** Multiplikator koji okida breaker (3.0 = 3× normal spread) */
  triggerRatio: number;
  /**
   * Multiplikator za siguran povratak u normalu.
   * Mora biti MANJI od triggerRatio da bi se sprečila oscilacija (hysteresis).
   * Npr. triggerRatio=3.0, recoveryRatio=1.5 → breaker se aktivira na 3.0×,
   * ali se resetuje tek kada spread padne ispod 1.5×.
   */
  recoveryRatio: number;
  /** EWMA smoothing faktor (0.0-1.0). Niži = sporije prilagođavanje, stabilniji baseline */
  smoothingFactor: number;
  /** Koliko dugo breaker ostaje aktivan (ms) — default 10 minuta */
  autoResetMs: number;
  /** Minimalan broj tick-ova pre nego što uspostavimo baseline */
  minTicksForBaseline: number;
  /** Koliko uzastopnih normalnih tick-ova (spread < recoveryRatio) pre reset-a */
  stableTicksRequired: number;
  /** Minimalni spread u price poenima — ispod ovoga ignorišemo (premali za detekciju) */
  minSpreadPoints: number;
}

const DEFAULT_CONFIG: SpreadCircuitBreakerConfig = {
  triggerRatio: 3.0,
  recoveryRatio: 1.5,        // Mora biti < triggerRatio za hysteresis
  smoothingFactor: 0.05,     // EWMA alpha = 0.05 (sporo prilagođavanje)
  autoResetMs: 10 * 60 * 1000, // 10 minuta
  minTicksForBaseline: 20,   // treba nam 20 tick-ova pre prvog baseline-a
  stableTicksRequired: 10,   // 10 normalnih tick-ova pre reset-a
  minSpreadPoints: 0.00001,  // 0.1 pip za XAUUSD, 0.01 pip za forex
};

// ================================================
// SPREAD CIRCUIT BREAKER KLASA
// ================================================

export class SpreadCircuitBreaker {
  private config: SpreadCircuitBreakerConfig;

  /** EWMA baseline spread po epic-u */
  private baselines: Map<string, number> = new Map();

  /** Broj tick-ova procesuiran za baseline (pre nego što EWMA postane validan) */
  private tickCounts: Map<string, number> = new Map();

  /** Timestamp kada je breaker aktiviran za epic (undefined = nije aktivan) */
  private brokenSince: Map<string, number> = new Map();

  /** Timestamp auto-reset-a za epic (undefined = nije zakazan) */
  private autoResetTimestamps: Map<string, number> = new Map();

  /** Timer-i za auto-reset (da možemo da ih cancel-ujemo ako se spread rano normalizuje) */
  private autoResetTimers: Map<string, NodeJS.Timeout> = new Map();

  /** Broj uzastopnih normalnih tick-ova (za early reset detekciju) */
  private stableTickCounts: Map<string, number> = new Map();

  /** Da li je globalno isključen (npr. ugašen od strane admina) */
  public enabled: boolean = true;

  /** Statistika */
  private stats = {
    totalBreaks: 0,
    activeBreaks: 0,
    earlyResets: 0,
    autoResets: 0,
  };

  /** Callback za logovanje */
  private onLog: ((level: string, message: string) => void) | null = null;
  /** Callback za Socket.io emitovanje */
  private onBreakerChange: ((epic: string, status: SpreadStatus) => void) | null = null;

  constructor(config?: Partial<SpreadCircuitBreakerConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };

    // Validacija: recoveryRatio MORA biti manji od triggerRatio
    if (this.config.recoveryRatio >= this.config.triggerRatio) {
      throw new Error(
        `SpreadCircuitBreaker: recoveryRatio (${this.config.recoveryRatio}) must be less than ` +
        `triggerRatio (${this.config.triggerRatio}) to prevent oscillation hysteresis.`
      );
    }
  }

  /**
   * Postavi logger callback.
   */
  setLogger(logger: (level: string, message: string) => void): void {
    this.onLog = logger;
  }

  /**
   * Postavi callback za promene breaker statusa (za Socket.io emitovanje).
   */
  setOnBreakerChange(callback: (epic: string, status: SpreadStatus) => void): void {
    this.onBreakerChange = callback;
  }

  /**
   * Ažuriraj spread baseline i proveri da li treba aktivirati breaker.
   *
   * Ovo treba pozvati za SVAKI dolazni tick.
   *
   * Zaštita od baseline pollution:
   *   Dok je breaker aktivan ILI dok je spread abnormalan (ratio >= triggerRatio),
   *   EWMA baseline se NE ažurira. Ovo sprečava da abnormalni spreadovi tokom
   *   news eventa "zagade" baseline.
   *
   * @param epic — Capital.com epic (npr. "EURUSD", "GOLD")
   * @param bid — trenutna bid cena
   * @param ask — trenutna ask cena
   * @returns SpreadStatus — trenutni status breaker-a
   */
  update(epic: string, bid: number, ask: number): SpreadStatus {
    const currentSpread = Math.abs(ask - bid);

    // Ako je spread premali (ili nula), ignoriši — ne bi trebalo da se desi
    if (currentSpread < this.config.minSpreadPoints) {
      return this.getStatus(epic);
    }

    const tickCount = (this.tickCounts.get(epic) || 0) + 1;
    this.tickCounts.set(epic, tickCount);

    const currentBaseline = this.baselines.get(epic);

    // ================================================
    // IZRAČUNAJ TEORETSKI RATIO PRE ažuriranja baseline-a
    // ================================================
    // Ovo je ključno: moramo znati da li je trenutni spread abnormalan
    // PRE nego što ažuriramo baseline, jer bi ažuriranje baseline-a sa
    // abnormalnim spreadom zagadilo EWMA (baseline pollution).
    const theoreticalRatio = currentBaseline && currentBaseline > 0
      ? currentSpread / currentBaseline
      : 1.0;

    const isCurrentlyBroken = this.brokenSince.has(epic);

    // ================================================
    // AŽURIRAJ BASELINE SAMO AKO JE TRŽIŠTE NORMALNO
    // ================================================
    // Uslovi za ažuriranje:
    //   1. Breaker nije aktivan (isCurrentlyBroken === false)
    //   2. Spread nije abnormalan (theoreticalRatio < triggerRatio)
    //
    // Ovo sprečava baseline pollution: abnormalni spreadovi tokom news eventa
    // ne ulaze u EWMA kalkulaciju, čuvajući baseline na normalnom nivou.
    if (!isCurrentlyBroken && theoreticalRatio < this.config.triggerRatio) {
      if (currentBaseline === undefined) {
        // Prvi tick — inicijalizuj baseline
        this.baselines.set(epic, currentSpread);
      } else if (tickCount <= this.config.minTicksForBaseline) {
        // Tokom perioda učenja, koristimo uzastopni prosek
        const prevBaseline = currentBaseline;
        const newBaseline = prevBaseline + (currentSpread - prevBaseline) / tickCount;
        this.baselines.set(epic, newBaseline);
      } else {
        // EWMA: newBaseline = α × currentSpread + (1 - α) × oldBaseline
        const alpha = this.config.smoothingFactor;
        const newBaseline = alpha * currentSpread + (1 - alpha) * currentBaseline;
        this.baselines.set(epic, newBaseline);
      }
    }

    const baselineSpread = this.baselines.get(epic) || currentSpread;
    const ratio = baselineSpread > 0 ? currentSpread / baselineSpread : 1.0;

    // ================================================
    // AKTIVIRAJ BREAKER
    // ================================================
    if (ratio >= this.config.triggerRatio && !isCurrentlyBroken && this.enabled && tickCount > this.config.minTicksForBaseline) {
      const now = Date.now();
      const autoResetAt = now + this.config.autoResetMs;

      this.brokenSince.set(epic, now);
      this.autoResetTimestamps.set(epic, autoResetAt);
      this.stableTickCounts.set(epic, 0);
      this.stats.totalBreaks++;
      this.stats.activeBreaks++;

      // Zakazaži auto-reset timer
      const timer = setTimeout(() => {
        this.autoReset(epic);
      }, this.config.autoResetMs);
      this.autoResetTimers.set(epic, timer);

      this.log('warn',
        `🔒 Circuit BROKEN for ${epic}: ` +
        `spread=${currentSpread.toFixed(5)} vs baseline=${baselineSpread.toFixed(5)} ` +
        `(${ratio.toFixed(1)}×). Auto-reset in ${this.config.autoResetMs / 60000}min`
      );

      const status = this.getFullStatus(epic, bid, ask);
      if (this.onBreakerChange) {
        this.onBreakerChange(epic, status);
      }
      return status;
    }

    // ================================================
    // BREAKER JE AKTIVAN — proveri da li se spread normalizovao
    // ================================================
    if (isCurrentlyBroken) {
      const stableCount = (this.stableTickCounts.get(epic) || 0) + 1;

      // === HYSTERESIS: za reset je potrebno da spread padne ispod recoveryRatio ===
      // Recovery ratio (npr. 1.5×) je NIŽI od trigger ratio (npr. 3.0×).
      // Ovo sprečava oscilaciju gde spread na 3.1× aktivira breaker,
      // zatim padne na 2.9× (i dalje povišen, ali ispod trigger-a) i resetuje ga,
      // pa sledeći tick na 3.1× ponovo aktivira — u beskonačnost.
      if (ratio < this.config.recoveryRatio) {
        this.stableTickCounts.set(epic, stableCount);

        // Ako imamo dovoljno uzastopnih normalnih tick-ova → prevremeni reset
        if (stableCount >= this.config.stableTicksRequired) {
          this.log('info',
            `🔓 Early reset for ${epic}: spread=${currentSpread.toFixed(5)} ` +
            `normal for ${stableCount} ticks (${ratio.toFixed(1)}× of baseline, < ${this.config.recoveryRatio}×)`
          );
          this.resetBreaker(epic);
          this.stats.earlyResets++;
        }
      } else {
        // Spread je ponovo abnormalan (iznad recoveryRatio) — resetuj brojač stabilnih tick-ova
        this.stableTickCounts.set(epic, 0);
      }
    } else {
      // Normalan rad — resetuj brojač stabilnih ako je postojao
      this.stableTickCounts.delete(epic);
    }

    return this.getFullStatus(epic, bid, ask);
  }

  /**
   * Proveri da li je circuit breaker aktiviran za dati epic.
   *
   * Ovo je "hot path" check — poziva se na svakom tick-u u PriceEngine-u.
   * Treba da bude O(1) i bez alokacija.
   */
  isCircuitBroken(epic: string): boolean {
    if (!this.enabled) return false;
    return this.brokenSince.has(epic);
  }

  /**
   * Dobavi detaljan status breaker-a za epic (bez trenutnog spread-a — brži).
   */
  getStatus(epic: string): SpreadStatus {
    const baselineSpread = this.baselines.get(epic) || 0;
    const brokenSinceTs = this.brokenSince.get(epic) || 0;
    const autoResetAtTs = this.autoResetTimestamps.get(epic) || 0;
    const stableCount = this.stableTickCounts.get(epic) || 0;

    return {
      epic,
      currentSpread: 0,
      baselineSpread,
      ratio: baselineSpread > 0 ? 1.0 : 0,
      isBroken: this.brokenSince.has(epic),
      brokenSince: brokenSinceTs,
      autoResetAt: autoResetAtTs,
      ticksSinceLastBreak: stableCount,
    };
  }

  /**
   * Dobavi kompletan status sa trenutnim spreadom.
   * Ovo je sporije (zahteva bid/ask) — koristi se za prikaz, ne za hot path.
   */
  getFullStatus(epic: string, bid: number, ask: number): SpreadStatus {
    const currentSpread = Math.abs(ask - bid);
    const baselineSpread = this.baselines.get(epic) || currentSpread;
    const ratio = baselineSpread > 0 ? currentSpread / baselineSpread : 1.0;
    const brokenSinceTs = this.brokenSince.get(epic) || 0;
    const autoResetAtTs = this.autoResetTimestamps.get(epic) || 0;
    const stableCount = this.stableTickCounts.get(epic) || 0;

    return {
      epic,
      currentSpread,
      baselineSpread,
      ratio,
      isBroken: this.brokenSince.has(epic),
      brokenSince: brokenSinceTs,
      autoResetAt: autoResetAtTs,
      ticksSinceLastBreak: stableCount,
    };
  }

  /**
   * Dobavi baseline spread za epic.
   */
  getBaseline(epic: string): number {
    return this.baselines.get(epic) || 0;
  }

  /**
   * Dobavi statistiku.
   */
  getStats() {
    return {
      ...this.stats,
      trackedEpics: this.baselines.size,
      config: this.config,
      enabled: this.enabled,
    };
  }

  /**
   * Ručno resetuj breaker za epic (admin action).
   */
  manualReset(epic: string): void {
    this.log('info', `🔓 Manual reset for ${epic}`);
    this.resetBreaker(epic);
  }

  /**
   * Omogući/onemogući breaker globalno.
   */
  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;

    if (!enabled) {
      // Resetuj sve aktivne breakere
      const epics = Array.from(this.brokenSince.keys());
      for (const epic of epics) {
        this.resetBreaker(epic);
      }
    }

    this.log('info', `${enabled ? '✅' : '⛔'} Circuit breaker ${enabled ? 'ENABLED' : 'DISABLED'} globally`);
  }

  /**
   * Resetuj sve breakere (npr. pri restartu).
   */
  resetAll(): void {
    const epics = Array.from(this.brokenSince.keys());
    for (const epic of epics) {
      this.resetBreaker(epic);
    }
    this.baselines.clear();
    this.tickCounts.clear();
    this.stableTickCounts.clear();
    this.stats = { totalBreaks: 0, activeBreaks: 0, earlyResets: 0, autoResets: 0 };
    this.log('info', '🔄 All circuit breakers reset');
  }

  // ================================================
  // PRIVATNE METODE
  // ================================================

  /**
   * Auto-reset (poziva se nakon isteka vremena).
   */
  private autoReset(epic: string): void {
    if (!this.brokenSince.has(epic)) return; // Već resetovan

    this.log('info', `🔓 Auto-reset for ${epic}: ${this.config.autoResetMs / 60000}min elapsed`);
    this.resetBreaker(epic);
    this.stats.autoResets++;
  }

  /**
   * Resetuj breaker za epic.
   * Otkazuje timer, čisti state, emituje događaj.
   */
  private resetBreaker(epic: string): void {
    const wasBroken = this.brokenSince.has(epic);

    this.brokenSince.delete(epic);
    this.autoResetTimestamps.delete(epic);
    this.stableTickCounts.delete(epic);

    const timer = this.autoResetTimers.get(epic);
    if (timer) {
      clearTimeout(timer);
      this.autoResetTimers.delete(epic);
    }

    if (wasBroken) {
      this.stats.activeBreaks = Math.max(0, this.stats.activeBreaks - 1);

      if (this.onBreakerChange) {
        this.onBreakerChange(epic, this.getStatus(epic));
      }
    }
  }

  /**
   * Loguj poruku.
   */
  private log(level: string, message: string): void {
    if (this.onLog) {
      this.onLog(level, `[SpreadBreaker] ${message}`);
    } else {
      const prefix = '[SpreadBreaker]';
      switch (level) {
        case 'error': console.error(`${prefix} ${message}`); break;
        case 'warn':  console.warn(`${prefix} ${message}`); break;
        case 'info':  console.log(`${prefix} ${message}`); break;
        case 'debug':
          if (process.env.NODE_ENV === 'development') {
            console.log(`${prefix} ${message}`);
          }
          break;
      }
    }
  }
}

// ================================================
// GLOBALNA INSTANCA
// ================================================

let instance: SpreadCircuitBreaker | null = null;

/**
 * Inicijalizuj globalni SpreadCircuitBreaker.
 */
export function initializeSpreadCircuitBreaker(
  config?: Partial<SpreadCircuitBreakerConfig>
): SpreadCircuitBreaker {
  if (!instance) {
    instance = new SpreadCircuitBreaker(config);
  }
  return instance;
}

/**
 * Dobavi globalnu instancu.
 */
export function getSpreadCircuitBreaker(): SpreadCircuitBreaker | null {
  return instance;
}

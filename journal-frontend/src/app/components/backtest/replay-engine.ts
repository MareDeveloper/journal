/**
 * Replay Engine — čista logika "kretanja kroz istoriju".
 *
 * Bez Angular DI i bez DOM-a: prima niz sveća i pomera se kroz njega. Tako se
 * ponašanje (brzina, pauza, step, kraj) može testirati bez browsera.
 *
 * MODEL
 * -----
 * Sveće se dele na "prošlost" (vidljive) i "budućnost" (skrivene). `cursor` je
 * INDEKS poslednje vidljive sveće. Replay samo povećava `cursor`.
 *
 * BRZINA
 * ------
 * `speed` je broj sveća u sekundi. 1× = 1 sveća/s. Množioci (1,2,5,10,50) su
 * samo prečice; engine radi sa `candlesPerSecond` da bi 50× na 5m i na 1D imalo
 * isto značenje ("50 sveća u sekundi", ne "50 sekundi po sveći").
 */

export type ReplaySpeed = 1 | 2 | 5 | 10 | 50;

export const REPLAY_SPEEDS: ReplaySpeed[] = [1, 2, 5, 10, 50];

export interface ReplayState {
  /** Indeks poslednje VIDLJIVE sveće (-1 = još ništa nije otkriveno). */
  cursor: number;
  playing: boolean;
  speed: ReplaySpeed;
  /** Ukupan broj sveća u sesiji. */
  total: number;
}

export class ReplayEngine {
  private cursor = -1;
  private playing = false;
  private speed: ReplaySpeed = 2;
  private total = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** ms po sveći, izvedeno iz brzine. */
  private intervalMs = 500;
  private readonly minIntervalMs = 16;   // ~60 sveća/s gornja granica

  /** Callback: poziva se kada se `cursor` promeni (za render). */
  onChange: ((state: ReplayState) => void) | null = null;
  /** Callback: replay je stigao do poslednje sveće. */
  onEnd: (() => void) | null = null;

  /** Učitaj nove sveće i resetuj replay na početak. */
  load(total: number): void {
    this.stopTimer();
    this.total = Math.max(0, total);
    // Start sa 1 vidljivom svećom (kao TradingView replay): korisnik vidi
    // kontekst, a ne prazan chart.
    this.cursor = this.total > 0 ? 0 : -1;
    this.playing = false;
    this.emit();
  }

  /** Resetuj na početak bez menjanja sveća. */
  reset(): void {
    this.stopTimer();
    this.cursor = this.total > 0 ? 0 : -1;
    this.playing = false;
    this.emit();
  }

  getState(): ReplayState {
    return {
      cursor: this.cursor,
      playing: this.playing,
      speed: this.speed,
      total: this.total,
    };
  }

  /** Sveće koje su trenutno vidljive (prošlost + trenutna). */
  visibleCount(): number {
    return Math.max(0, this.cursor + 1);
  }

  isAtEnd(): boolean {
    return this.total === 0 || this.cursor >= this.total - 1;
  }

  /**
   * Skoči na dati indeks sveće (za učitavanje sačuvane sesije).
   * Clamp-uje se u granice [0, total-1]; pauzira playback.
   */
  seek(cursor: number): void {
    if (this.total === 0) return;
    this.stopTimer();
    this.playing = false;
    const clamped = Math.max(0, Math.min(Math.floor(cursor), this.total - 1));
    this.cursor = Number.isFinite(clamped) ? clamped : 0;
    this.emit();
  }

  /** Jedna sveća napred (koristi se za step i za timer). */
  step(): void {
    if (this.isAtEnd()) {
      this.stopTimer();
      this.playing = false;
      this.emit();
      this.onEnd?.();
      return;
    }
    this.cursor += 1;
    if (this.isAtEnd()) {
      this.stopTimer();
      this.playing = false;
      this.emit();
      this.onEnd?.();
      return;
    }
    this.emit();
  }

  /** Pomeri se nazad jednu sveću (ručno pregledanje). */
  stepBack(): void {
    if (this.cursor <= 0) return;
    this.cursor -= 1;
    this.emit();
  }

  play(): void {
    if (this.total === 0) return;
    if (this.isAtEnd()) this.reset();   // play na kraju = ponovo od početka
    this.playing = true;
    this.startTimer();
    this.emit();
  }

  pause(): void {
    this.playing = false;
    this.stopTimer();
    this.emit();
  }

  toggle(): void {
    this.playing ? this.pause() : this.play();
  }

  setSpeed(speed: ReplaySpeed): void {
    this.speed = speed;
    this.intervalMs = Math.max(this.minIntervalMs, Math.round(1000 / speed));
    if (this.playing) this.startTimer();   // restart sa novim tempom
    this.emit();
  }

  getSpeed(): ReplaySpeed {
    return this.speed;
  }

  dispose(): void {
    this.stopTimer();
    this.onChange = null;
    this.onEnd = null;
  }

  // ---------------------------------------------------------------
  private startTimer(): void {
    this.stopTimer();
    this.timer = setInterval(() => this.step(), this.intervalMs);
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private emit(): void {
    this.onChange?.(this.getState());
  }
}

/**
 * Koliko sveća staje u replay prozor, za datu širinu charta.
 *
 * ~8px po sveći je čitljivo (vidi se telo i fitilj). Clamp sprečava da na uskom
 * ekranu prozor bude 5 sveća, a na 4K monitoru 1000.
 */
export function replayBarsForWidth(hostWidth: number): number {
  const width = hostWidth > 0 ? hostWidth : 800;
  return Math.max(40, Math.min(400, Math.round(width / 8)));
}

export interface LogicalRange { from: number; to: number }

/**
 * Vidljivi opseg tako da sveća na `cursor` stoji u SREDINI prozora.
 *
 * Zašto ovako: `scrollToRealTime()` gura poslednju sveću na DESNU IVICU. Pri
 * play-u cela serija tada klizne udesno i sveća koja se otvara vidi se tek na
 * kraju charta — korisnik ne vidi šta se formira.
 *
 * Sa kursorom u sredini, opseg se pomera za tačno onoliko koliko kursor naraste:
 * sveće klize ULEVO kroz fiksni prozor, a nova se rađa u centru. Desna polovina
 * prozora je namerno "budućnost" (prazna), pa se vidi kako se sveća formira.
 */
export function centeredLogicalRange(
  cursor: number,
  bars: number,
  total: number,
): LogicalRange | null {
  if (!Number.isFinite(cursor) || cursor < 0) return null;
  const width = Math.max(1, Math.floor(bars));

  // Pre nego što ima dovoljno istorije za pun prozor, ne pomeraj levo od nule —
  // inače bi chart prikazivao prazan prostor levo od prve sveće.
  const offset = Math.floor(width / 2);
  const from = Math.max(0, cursor - offset);

  // Dovoljno prostora desno za "budućnost"; ako je kursor blizu kraja podataka,
  // opseg i dalje ostaje iste širine (prazan desni deo je u redu).
  void total;
  return { from, to: from + width };
}
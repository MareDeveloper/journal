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
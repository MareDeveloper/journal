import {
  Component, OnInit, OnDestroy, ElementRef, ViewChild, ChangeDetectorRef, AfterViewInit,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Navbar } from '../navbar/navbar';
import {
  BacktestService, CandleResponse, ReplayCandle, TimeframeCapability, InstrumentInfo,
} from '../../core/services/backtest.service';
import { ReplayEngine, ReplaySpeed, ReplayState, REPLAY_SPEEDS } from './replay-engine';

// lightweight-charts v5: boje kroz `options`, serije kroz `addSeries(CandlestickSeries, ...)`.
import {
  createChart, CandlestickSeries, ColorType, CrosshairMode,
  type IChartApi, type ISeriesApi, type UTCTimestamp,
} from 'lightweight-charts';

@Component({
  selector: 'app-backtest',
  standalone: true,
  imports: [CommonModule, FormsModule, Navbar],
  templateUrl: './backtest.html',
  styleUrl: './backtest.scss',
})
export class Backtest implements OnInit, AfterViewInit, OnDestroy {
  @ViewChild('chartHost', { static: false }) chartHost?: ElementRef<HTMLDivElement>;

  // --- UI state ---
  pairs: string[] = [];
  /** Grupisano po kategoriji — isti izvor i grupisanje kao Trading Settings. */
  instrumentsByCategory: Array<{ category: string; label: string; items: InstrumentInfo[] }> = [];
  timeframes: TimeframeCapability[] = [];
  selectedPair = '';
  selectedTimeframe = '15m';
  loading = false;
  error = '';
  message = '';

  /** Koliko dana Capital dozvoljava za izabrani timeframe. */
  maxDays = 7;
  totalCandles = 0;
  servedFromCache = false;

  // --- Replay state ---
  replay: ReplayState = { cursor: -1, playing: false, speed: 2, total: 0 };
  readonly speeds: ReplaySpeed[] = REPLAY_SPEEDS;
  currentCandle: ReplayCandle | null = null;

  // --- internals ---
  private engine = new ReplayEngine();
  private candles: ReplayCandle[] = [];
  private chart?: IChartApi;
  private series?: ISeriesApi<'Candlestick'>;
  private resizeObserver?: ResizeObserver;
  private viewReady = false;

  private static readonly UP = '#26a69a';
  private static readonly DOWN = '#ef5350';

  /**
   * Fallback kada `/backtest/instruments` ili `/backtest/capabilities` padnu
   * (npr. 403 zbog nedostajuće permisije, mrežna greška).
   *
   * Bez ovoga je UI bio prazan i NIJEDNA kontrola nije radila — korisnik nije
   * mogao ni da vidi zašto. Sa fallback-om vidi listu i grešku, pa može da
   * prijavi tačan uzrok.
   */
  private static readonly FALLBACK_PAIRS = [
    'EUR/USD', 'GBP/USD', 'USD/JPY', 'XAU/USD', 'XAG/USD',
    'US500', 'OIL', 'BTC/USD', 'ETH/USD',
  ];
  private static readonly FALLBACK_TIMEFRAMES: TimeframeCapability[] = [
    { timeframe: '5m', resolution: 'MINUTE_5', maxDays: 2, approxCandles: 576 },
    { timeframe: '15m', resolution: 'MINUTE_15', maxDays: 7, approxCandles: 672 },
    { timeframe: '1H', resolution: 'HOUR', maxDays: 90, approxCandles: 2160 },
    { timeframe: '4H', resolution: 'HOUR_4', maxDays: 90, approxCandles: 540 },
    { timeframe: '1D', resolution: 'DAY', maxDays: 90, approxCandles: 90 },
  ];

  /** Sve dozvoljene timeframe vrednosti — backend ih validira isto. */
  private allTimeframes: string[] = [];

  constructor(
    private backtest: BacktestService,
    private cdr: ChangeDetectorRef,
  ) {}

  ngOnInit(): void {
    this.engine.onChange = (s) => this.onReplayChange(s);
    this.engine.onEnd = () => this.cdr.detectChanges();

    this.backtest.getInstruments().subscribe({
      next: (r) => {
        this.applyInstruments(r.instruments, r.pairs);
        this.cdr.detectChanges();
      },
      error: (e) => {
        // Fallback: UI mora ostati upotrebljiv i ako /instruments padne.
        this.applyInstruments(undefined, Backtest.FALLBACK_PAIRS);
        this.error = this.humanError(e);
        this.cdr.detectChanges();
      },
    });

    this.backtest.getCapabilities().subscribe({
      next: (r) => {
        this.timeframes = r.timeframes?.length ? r.timeframes : Backtest.FALLBACK_TIMEFRAMES;
        this.allTimeframes = this.timeframes.map((t) => t.timeframe);
        this.applyTimeframeLimit();
        this.cdr.detectChanges();
      },
      error: (e) => {
        // Isto: bez fallback-a bi timeframe dropdown bio prazan ("forbidden").
        this.timeframes = Backtest.FALLBACK_TIMEFRAMES;
        this.allTimeframes = this.timeframes.map((t) => t.timeframe);
        this.applyTimeframeLimit();
        if (!this.error) this.error = this.humanError(e);
        this.cdr.detectChanges();
      },
    });
  }

  ngAfterViewInit(): void {
    this.viewReady = true;
    this.initChart();
    if (this.candles.length > 0) this.render();
  }

  /**
   * Popuni instrumente iz `availablePairs` (isti izvor kao Trading Settings) i
   * grupiši ih po kategoriji — forex prvo, kao u Settings-u.
   *
   * `instruments` može biti `undefined` (fallback put), tada koristimo samo `pairs`.
   */
  private applyInstruments(instruments: InstrumentInfo[] | undefined, pairs: string[] | undefined): void {
    const list = (instruments || []).filter((i) => i.pair && i.epic);
    if (list.length > 0) {
      // Redosled kategorija namerno isti kao `availablePairs` sort.
      const order = ['forex', 'commodities', 'indices', 'shares', 'crypto', 'other'];
      const byCat = new Map<string, InstrumentInfo[]>();
      for (const i of list) {
        const cat = (i.category || 'other').toLowerCase();
        if (!byCat.has(cat)) byCat.set(cat, []);
        byCat.get(cat)!.push(i);
      }
      this.instrumentsByCategory = Array.from(byCat.entries())
        .sort((a, b) => {
          const ai = order.indexOf(a[0]);
          const bi = order.indexOf(b[0]);
          return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
        })
        .map(([category, items]) => ({
          category,
          label: category.charAt(0).toUpperCase() + category.slice(1),
          items: items.sort((x, y) => x.pair.localeCompare(y.pair)),
        }));
      this.pairs = list.map((i) => i.pair);
    } else {
      this.pairs = pairs || [];
      this.instrumentsByCategory = [];
    }

    if (!this.selectedPair || !this.pairs.includes(this.selectedPair)) {
      // Prednost: parovi koje korisnik već prati (Trading Settings), pa prvi iz liste.
      const monitored = this.monitoredPairs();
      const preferred = monitored.find((p) => this.pairs.includes(p));
      this.selectedPair = preferred || this.pairs[0] || '';
    }
  }

  /** Korisnikovi monitored parovi — da replay otvori nešto što ga zanima. */
  private monitoredPairs(): string[] {
    const anyWin = window as any;
    const fromStore = anyWin?.__journalMonitoredPairs;
    return Array.isArray(fromStore) ? fromStore : [];
  }

  ngOnDestroy(): void {
    this.engine.dispose();
    this.resizeObserver?.disconnect();
    this.chart?.remove();
  }

  // ============================================================
  // CHART
  // ============================================================
  private initChart(): void {
    const host = this.chartHost?.nativeElement;
    if (!host || this.chart) return;

    this.chart = createChart(host, {
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: '#9aa4b2',
      },
      grid: {
        vertLines: { color: 'rgba(154,164,178,0.12)' },
        horzLines: { color: 'rgba(154,164,178,0.12)' },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: 'rgba(154,164,178,0.25)' },
      timeScale: { borderColor: 'rgba(154,164,178,0.25)', timeVisible: true, secondsVisible: false },
      autoSize: true,
    });

    this.series = this.chart.addSeries(CandlestickSeries, {
      upColor: Backtest.UP,
      downColor: Backtest.DOWN,
      borderUpColor: Backtest.UP,
      borderDownColor: Backtest.DOWN,
      wickUpColor: Backtest.UP,
      wickDownColor: Backtest.DOWN,
    });

    this.resizeObserver = new ResizeObserver(() => {
      this.chart?.applyOptions({ width: host.clientWidth, height: host.clientHeight });
    });
    this.resizeObserver.observe(host);
  }

  /** Nacrtaj samo sveće do `cursor` — ostatak je skriven (replay). */
  private render(): void {
    if (!this.series) return;
    const visible = this.candles.slice(0, this.engine.visibleCount());
    this.series.setData(
      visible.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open, high: c.high, low: c.low, close: c.close,
      }))
    );
    this.chart?.timeScale().scrollToRealTime();
    this.currentCandle = visible.length ? visible[visible.length - 1] : null;
  }

  // ============================================================
  // DATA
  // ============================================================
  loadCandles(): void {
    if (!this.selectedPair) {
      this.error = 'Select an instrument first.';
      return;
    }
    this.error = '';
    this.message = '';
    this.loading = true;
    this.engine.pause();

    this.backtest.getCandles(this.selectedPair, this.selectedTimeframe).subscribe({
      next: (res) => {
        this.loading = false;
        this.applyResponse(res);
        this.message = this.describeResponse(res);
        this.cdr.detectChanges();
      },
      error: (e) => {
        this.loading = false;
        this.error = this.humanError(e);
        this.cdr.detectChanges();
      },
    });
  }

  private applyResponse(res: CandleResponse): void {
    this.candles = res.candles || [];
    this.totalCandles = this.candles.length;
    this.maxDays = res.maxDays;
    this.servedFromCache = res.meta?.servedFromCache === true;

    this.engine.load(this.totalCandles);
    if (this.viewReady) this.render();
  }

  private describeResponse(res: CandleResponse): string {
    const parts = [
      `${res.candles.length} candles`,
      `${res.days}d @ ${res.timeframe}`,
    ];
    if (res.meta?.servedFromCache) parts.push('served from cache (no API calls)');
    if (res.truncated) parts.push(`capped at Capital limit (${res.maxDays}d)`);
    return parts.join(' · ');
  }

  /** Ažurira `maxDays` kada korisnik promeni timeframe. */
  private applyTimeframeLimit(): void {
    const tf = this.timeframes.find((t) => t.timeframe === this.selectedTimeframe);
    this.maxDays = tf?.maxDays ?? 7;
  }

  onTimeframeChange(): void {
    this.applyTimeframeLimit();
    this.loadCandles();
  }

  // ============================================================
  // REPLAY KONTROLE
  // ============================================================
  private onReplayChange(state: ReplayState): void {
    this.replay = state;
    this.render();
    this.cdr.detectChanges();
  }

  togglePlay(): void {
    if (this.totalCandles === 0) return;
    this.engine.toggle();
  }

  step(): void {
    if (this.totalCandles === 0) return;
    this.engine.pause();
    this.engine.step();
  }

  stepBack(): void {
    if (this.totalCandles === 0) return;
    this.engine.pause();
    this.engine.stepBack();
  }

  setSpeed(speed: ReplaySpeed): void {
    this.engine.setSpeed(speed);
  }

  resetReplay(): void {
    this.engine.reset();
    this.render();
  }

  /** Progres replay-a u procentima (za progress bar). */
  get progressPct(): number {
    if (this.replay.total <= 1) return 0;
    return Math.round((this.replay.cursor / (this.replay.total - 1)) * 100);
  }

  get visibleLabel(): string {
    if (this.replay.total === 0) return '—';
    return `${this.engine.visibleCount()} / ${this.replay.total}`;
  }

  // ============================================================
  // HELPERS
  // ============================================================
  private humanError(e: any): string {
    const status = e?.status;
    if (status === 403 || status === 401) {
      return (
        'Access denied (403). The backtest endpoints are not authorised for your role. ' +
        'This is a server configuration issue — the routes must be granted in the ' +
        'users-permissions role (index.ts bootstrap).'
      );
    }
    const msg = e?.error?.error?.message || e?.error?.message || e?.message || 'Unknown error';
    const code = e?.error?.error?.code || e?.error?.code;
    if (code === 'UNKNOWN_INSTRUMENT') return 'Unknown instrument. Pick one from the list.';
    return msg;
  }

  formatPrice(v: number | undefined): string {
    if (v === undefined || v === null || !Number.isFinite(v)) return '—';
    const abs = Math.abs(v);
    const digits = abs >= 100 ? 2 : 5;
    return v.toFixed(digits);
  }

  formatTime(sec: number | undefined): string {
    if (!sec) return '—';
    return new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 16);
  }
}
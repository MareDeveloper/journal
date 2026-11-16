import {
  Component, OnInit, OnDestroy, ElementRef, ViewChild, ChangeDetectorRef, AfterViewInit,
  HostListener,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Navbar } from '../navbar/navbar';
import {
  BacktestService, CandleResponse, ReplayCandle, TimeframeCapability, InstrumentInfo,
} from '../../core/services/backtest.service';
import {
  ReplayEngine, ReplaySpeed, ReplayState, REPLAY_SPEEDS,
  centeredLogicalRange, replayBarsForWidth,
} from './replay-engine';

import { TradeSimulator, SimTrade, TradeDirection, validateLevels } from './trade-simulator';
import { computeStats, TradeStats, sessionLabel, SessionId, SESSION_WINDOWS } from './trade-stats';
import { BacktestStorage, StoredSession, createMemoryStorage } from './backtest-storage';
import { DrawingStore, Tool, DEFAULT_DRAWING_COLOR } from './drawing-store';
import { DrawingLayer } from './drawing-layer';
import {
  Drawing, Anchor, drawingHitTest, drawingHandles, moveDrawing, moveHandle,
  moveHandle as moveHandleFn, HandleId, setDrawingLabel,
} from './drawing-model';

// lightweight-charts v5: boje kroz `options`, serije kroz `addSeries(CandlestickSeries, ...)`.
import {
  createChart, CandlestickSeries, ColorType, CrosshairMode,
  createSeriesMarkers,
  type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi,
  type UTCTimestamp, type SeriesMarker, type Time,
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
  @ViewChild('drawingCanvas', { static: false }) drawingCanvas?: ElementRef<HTMLCanvasElement>;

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

  // --- Trade simulation (Korak 3) ---
  /** Ručni nivoi koje korisnik unosi PRE ulaska. */
  formStopLoss: number | null = null;
  formTakeProfit: number | null = null;
  formError = '';
  /** Otvoren trejd (ili null). */
  openTrade: SimTrade | null = null;
  /** Agregatna statistika zatvorenih trejdova. */
  stats: TradeStats = computeStats([]);
  /** Poslednjih N zatvorenih trejdova za listu. */
  recentTrades: SimTrade[] = [];
  /** Nerealizovani R otvorenog trejda. */
  unrealizedR: number | null = null;
  readonly sessionLabel = sessionLabel;
  readonly sessionOrder: SessionId[] = ['london', 'newyork', 'asia', 'australia', 'outside'];

  // --- Saved sessions (Korak 4) ---
  /** Lista sačuvanih sesija (LocalStorage), najnovije prve. */
  savedSessions: StoredSession[] = [];
  /** Naziv za novu sesiju (opciono). */
  sessionName = '';
  /** Poruka o uspehu/neuspehu čuvanja. */
  storageMessage = '';
  /** ID sesije koja je učitavana — da save ne pravi duplikat. */
  private loadedSessionId: string | null = null;
  private storage = new BacktestStorage(
    typeof localStorage !== 'undefined' ? localStorage : createMemoryStorage(),
  );

  // --- Drawings (Faza 2) ---
  /** Aktivni alat (za UI highlight). */
  activeTool: Tool = 'none';
  /** Broj crteža (za UI). */
  drawingCount = 0;
  canUndoDrawing = false;
  /** Izabrana boja novih crteža. */
  drawingColor = DEFAULT_DRAWING_COLOR;
  /** Oznaka izabranog crteža (editable u panelu). */
  selectedLabel = '';
  /** Ima li izabranog crteža (za UI). */
  hasSelection = false;
  /** Može li izabrani crtež da se produži udesno (sve osim nivoa). */
  selectionCanExtend = false;
  /** Je li izabrani crtež trenutno produžen udesno. */
  selectionExtended = false;
  readonly drawingTools: Array<{ id: Tool; label: string; icon: string; title: string }> = [
    { id: 'zone', label: 'Zone', icon: 'fa-vector-square', title: 'Zone (2 clicks) — drag between two prices' },
    { id: 'trend', label: 'Trend', icon: 'fa-slash', title: 'Trend line (2 clicks)' },
    { id: 'triangle', label: 'Triangle', icon: 'fa-play', title: 'Triangle (3 clicks)' },
    { id: 'hline', label: 'Level', icon: 'fa-minus', title: 'Horizontal level (1 click)' },
  ];
  readonly drawingColors = ['#4a9eff', '#26a69a', '#ef5350', '#f5a623', '#9aa4b2'];

  private drawings = new DrawingStore();
  private drawingLayer?: DrawingLayer;
  /**
   * Tačan Capital EPIC po nazivu para, iz `/backtest/instruments`.
   *
   * Backend ga ne može pouzdano izvesti iz naziva ("ADA/BIT" nije ADABIT), pa mu se
   * prosleđuje doslovno. Prazna mapa = fallback lista (backend tada izvodi sam).
   */
  private epicByPair = new Map<string, string>();
  /**
   * Širina replay viewporta u svećama. Fiksna kroz sesiju da zoom ne "diše".
   * Postavlja se u `applyReplayViewport(true)` pri novom instrumentu.
   */
  private replayBars = 0;

  /** Stanje aktivnog prevlačenja (null = ne vučemo ništa). */
  private drag: {
    drawingId: string;
    handle: HandleId;
    startX: number;
    startY: number;
    startTime: number;
    startPrice: number;
    original: Drawing;
    moved: boolean;
  } | null = null;

  // --- internals ---
  private engine = new ReplayEngine();
  private simulator = new TradeSimulator();
  private candles: ReplayCandle[] = [];
  private chart?: IChartApi;
  private series?: ISeriesApi<'Candlestick'>;
  private markersApi?: ISeriesMarkersPluginApi<Time>;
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
    this.simulator.onChange = () => this.syncTradeState();
    this.refreshSavedSessions();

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
    this.initDrawingLayer();
    if (this.candles.length > 0) this.render();
  }

  /**
   * Inicijalizuj canvas overlay za crtanje.
   *
   * Canvas leži IZNAD charta; `subscribeVisibleLogicalRangeChange` osvežava crteže
   * pri svakom pan/zoom-u, jer se ekranske koordinate menjaju a domenske ne.
   */
  private initDrawingLayer(): void {
    const canvas = this.drawingCanvas?.nativeElement;
    const host = this.chartHost?.nativeElement;
    if (!canvas || !host || !this.chart || !this.series) return;

    this.drawingLayer = new DrawingLayer(canvas);
    this.drawingLayer.resize(host.clientWidth, host.clientHeight);

    this.drawings.onChange = () => this.syncDrawingState();

    // Svaki pan/zoom mora da re-renderuje overlay (koordinate se menjaju).
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(() => this.renderDrawings());

    this.syncDrawingState();
  }

  /** Osveži UI stanje crtanja + overlay. */
  private syncDrawingState(): void {
    this.activeTool = this.drawings.getTool();
    this.drawingCount = this.drawings.getDrawings().length;
    this.canUndoDrawing = this.drawings.canUndo();

    const sel = this.drawings.getSelected();
    this.hasSelection = !!sel;
    this.selectedLabel = sel?.label || '';
    this.selectionCanExtend = !!sel && sel.kind !== 'hline';
    this.selectionExtended = !!sel?.extendRight;

    this.renderDrawings();
    this.cdr.detectChanges();
  }

  /** Nacrtaj crteže na overlay canvas. */
  private renderDrawings(): void {
    if (!this.drawingLayer || !this.chart || !this.series) return;
    // Vremena VIDLJIVIH sveća — crteži se pozicioniraju preko logičkog indeksa.
    const times = this.candles
      .slice(0, this.engine.visibleCount())
      .map((c) => c.time);
    this.drawingLayer.render(this.drawings.getDrawings(), {
      chart: this.chart,
      series: this.series,
      times,
      pending: this.drawings.getPending(),
      previewColor: this.drawingColor,
      selectedId: this.drawings.getSelectedId(),
    });
  }

  // ============================================================
  // DRAWING TOOLS (Faza 2)
  // ============================================================
  /** Aktiviraj/deaktiviraj alat (klik na već aktivan alat ga gasi). */
  selectTool(tool: Tool): void {
    if (this.activeTool === tool) {
      this.drawings.deactivateTool();
    } else {
      this.drawings.setTool(tool);
    }
    this.syncDrawingState();
  }

  /** Promeni boju budućih crteža. */
  setDrawingColor(color: string): void {
    this.drawingColor = color;
    this.drawings.setStyle({ color });
    this.cdr.detectChanges();
  }

  /** Undo poslednje crtačke akcije. */
  undoDrawing(): void {
    this.drawings.undo();
    this.syncDrawingState();
  }

  /** Obriši sve crteže (undo-abilno). */
  clearDrawings(): void {
    this.drawings.clear();
    this.syncDrawingState();
  }

  /**
   * Klik na chart — dodaje tačku aktivnog alata.
   *
   * `offsetX/offsetY` su relativni na canvas, što odgovara koordinatama charta jer
   * overlay leži tačno preko njega.
   */
  /**
   * Klik na chart.
   *
   * Dva režima:
   *   - ALAT AKTIVAN → dodaje tačku novog crteža
   *   - ALAT NEAKTIVAN → selektuje crtež pod mišem (ili poništi selekciju)
   */
  onCanvasClick(ev: MouseEvent): void {
    if (!this.chart || !this.series) return;
    const times = this.candles.slice(0, this.engine.visibleCount()).map((c) => c.time);
    const anchor = DrawingLayer.screenToAnchor(
      this.chart, this.series, ev.offsetX, ev.offsetY, times,
    );

    if (this.activeTool !== 'none') {
      if (!anchor) return;
      this.drawings.addPoint(anchor);
      this.syncDrawingState();
      return;
    }

    // Nema alata → selekcija postojećeg crteža.
    const hit = anchor ? this.hitTestDrawings(anchor) : null;
    this.drawings.select(hit?.id ?? null);
    this.syncDrawingState();
  }

  /** Nađi crtež pod datom tačkom (najnoviji ima prioritet). */
  private hitTestDrawings(anchor: Anchor): Drawing | null {
    const list = this.drawings.getDrawings();
    const timeTolerance = this.timeframeSeconds();
    const priceTolerance = this.priceTolerance();
    for (let i = list.length - 1; i >= 0; i--) {
      if (drawingHitTest(list[i], anchor.time, anchor.price, timeTolerance, priceTolerance)) {
        return list[i];
      }
    }
    return null;
  }

  /** Trajanje jedne sveće u sekundama (za toleranciju hit-testa). */
  private timeframeSeconds(): number {
    const map: Record<string, number> = { '5m': 300, '15m': 900, '1H': 3600, '4H': 14400, '1D': 86400 };
    return map[this.selectedTimeframe] || 900;
  }

  /** Tolerancija cene za hit-test — ~1.5% visine vidljivog opsega. */
  private priceTolerance(): number {
    const visible = this.candles.slice(0, this.engine.visibleCount());
    if (visible.length === 0) return 0;
    let hi = -Infinity, lo = Infinity;
    for (const c of visible) {
      if (c.high > hi) hi = c.high;
      if (c.low < lo) lo = c.low;
    }
    return Math.max((hi - lo) * 0.015, 1e-9);
  }

  /** Ima li izabrani crtež ručku blizu klika (tolerancija u pikselima)? */
  private hitHandle(d: Drawing, x: number, y: number, times: number[]): HandleId | null {
    if (!this.chart || !this.series) return null;
    const PX = 9;
    for (const h of drawingHandles(d)) {
      const sx = DrawingLayer.timeToXInChart(this.chart, times, h.anchor.time);
      const sy = this.series.priceToCoordinate(h.anchor.price);
      if (sx === null || sy === null) continue;
      if (Math.abs(sx - x) <= PX && Math.abs((sy as number) - y) <= PX) return h.id;
    }
    return null;
  }

  /** Desni klik prekida nedovršen crtež. */
  onCanvasContextMenu(ev: MouseEvent): void {
    if (this.activeTool === 'none') return;
    ev.preventDefault();
    this.drawings.cancelPending();
    this.syncDrawingState();
  }

  // ============================================================
  // DRAG: pomeranje crteža (Korak 5)
  // ============================================================
  /**
   * Mouse down — uhvati ručku izabranog crteža ili telo crteža i počni prevlačenje.
   * Ne radi dok je alat aktivan (tada klikovi crtaju nove crteže).
   */
  onCanvasMouseDown(ev: MouseEvent): void {
    if (this.activeTool !== 'none' || ev.button !== 0) return;
    if (!this.chart || !this.series) return;

    const times = this.candles.slice(0, this.engine.visibleCount()).map((c) => c.time);
    const anchor = DrawingLayer.screenToAnchor(this.chart, this.series, ev.offsetX, ev.offsetY, times);
    if (!anchor) return;

    // 1) Ručka IZABRANOG crteža ima prioritet (najpreciznije pomeranje).
    const selected = this.drawings.getSelected();
    if (selected) {
      const handle = this.hitHandle(selected, ev.offsetX, ev.offsetY, times);
      if (handle) {
        this.startDrag(selected, handle, anchor, ev);
        return;
      }
    }

    // 2) Telo crteža — pomeranje celog crteža.
    const hit = this.hitTestDrawings(anchor);
    if (hit) {
      this.drawings.select(hit.id);
      this.startDrag(hit, 'body', anchor, ev);
      this.syncDrawingState();
    }
  }

  private startDrag(d: Drawing, handle: HandleId, anchor: Anchor, ev: MouseEvent): void {
    this.drag = {
      drawingId: d.id,
      handle,
      startX: ev.offsetX,
      startY: ev.offsetY,
      startTime: anchor.time,
      startPrice: anchor.price,
      // Duboka kopija — original ostaje netaknut za undo.
      original: JSON.parse(JSON.stringify(d)) as Drawing,
      moved: false,
    };
  }

  /** Mouse move — ako vučemo, pomeri crtež. */
  onCanvasMouseMove(ev: MouseEvent): void {
    if (!this.drag || !this.chart || !this.series) return;

    // Prag od 3px da običan klik ne "mrdne" crtež.
    if (!this.drag.moved) {
      if (Math.abs(ev.offsetX - this.drag.startX) < 3
        && Math.abs(ev.offsetY - this.drag.startY) < 3) return;
      this.drag.moved = true;
    }

    const times = this.candles.slice(0, this.engine.visibleCount()).map((c) => c.time);
    const anchor = DrawingLayer.screenToAnchor(this.chart, this.series, ev.offsetX, ev.offsetY, times);
    if (!anchor) return;

    const updated = this.drag.handle === 'body'
      ? moveDrawing(
          this.drag.original,
          anchor.time - this.drag.startTime,
          anchor.price - this.drag.startPrice,
        )
      : moveHandle(this.drag.original, this.drag.handle, anchor);

    // Undo se NE pamti po pikselu — samo jednom, na mouseUp.
    this.drawings.updateDrawing(updated, false);
    this.renderDrawings();
  }

  /** Mouse up — završi prevlačenje i upiši JEDAN undo korak. */
  onCanvasMouseUp(): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;

    if (drag.moved) {
      // Jedan undo korak za celo prevlačenje: original ide u istoriju, a novo
      // stanje ostaje u listi (updateDrawing ga je već upisao tokom move-a).
      this.drawings.pushUndoSnapshot(drag.original);
    }
    this.syncDrawingState();
  }

  // ============================================================
  // OZNAKA IZABRANOG CRTEŽA
  // ============================================================
  /** Postavi oznaku izabranom crtežu (npr. "Demand zone"). */
  applyLabelToSelection(): void {
    const sel = this.drawings.getSelected();
    if (!sel) return;
    this.drawings.updateDrawing(setDrawingLabel(sel, this.selectedLabel), true);
    this.syncDrawingState();
  }

  /** Obriši izabrani crtež. */
  /**
   * Produži izabrani crtež udesno (u budućnost) ili to isključi.
   *
   * Korisnik prvo formira crtež između tačaka, pa ga ovim "pusti" do desne ivice —
   * kao `extendRight` na TradingView-u. Bez ovoga nivo/zona staje na drugoj tački.
   */
  toggleExtendSelection(): void {
    if (!this.drawings.toggleExtendRight()) return;
    this.syncDrawingState();
  }

  /** Obriši izabrani crtež. */
  deleteSelected(): void {
    const sel = this.drawings.getSelected();
    if (!sel) return;
    this.drawings.removeById(sel.id);
    this.syncDrawingState();
  }

  /**
   * Prečice dok je stranica aktivna:
   *   Esc   — otkaži nedovršen crtež, pa deaktiviraj alat
   *   Ctrl+Z — undo crtanja
   *
   * Ne krademo prečice kada korisnik kuca u input (npr. SL/TP ili naziv sesije).
   */
  @HostListener('document:keydown', ['$event'])
  onKeyDown(ev: KeyboardEvent): void {
    const target = ev.target as HTMLElement | null;
    const typing = !!target && (
      target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
    );
    if (typing) return;

    if (ev.key === 'Escape') {
      if (this.drawings.getPending().length > 0) {
        this.drawings.cancelPending();
      } else if (this.activeTool !== 'none') {
        this.drawings.deactivateTool();
      } else {
        return;
      }
      this.syncDrawingState();
      return;
    }

    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') {
      if (!this.canUndoDrawing) return;
      ev.preventDefault();
      this.undoDrawing();
    }
  }

  /**
   * Popuni instrumente iz `availablePairs` (isti izvor kao Trading Settings) i
   * grupiši ih po kategoriji — forex prvo, kao u Settings-u.
   *
   * `instruments` može biti `undefined` (fallback put), tada koristimo samo `pairs`.
   */
  private applyInstruments(instruments: InstrumentInfo[] | undefined, pairs: string[] | undefined): void {
    const list = (instruments || []).filter((i) => i.pair && i.epic);
    // Zapamti tačan EPIC po nazivu para — backend ga koristi DOSLOVNO pri fetch-u.
    // Bez ovoga bi "ADA/BIT" otišlo kao ADABIT (404), jer se EPIC ne može izvesti
    // iz naziva za egzotične instrumente.
    this.epicByPair = new Map(list.map((i) => [i.pair, i.epic]));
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
    this.simulator.onChange = null;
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

    // v5: markeri su plugin na seriji (`createSeriesMarkers`), ne `series.setMarkers`.
    this.markersApi = createSeriesMarkers(this.series, []);

    this.resizeObserver = new ResizeObserver(() => {
      this.chart?.applyOptions({ width: host.clientWidth, height: host.clientHeight });
      this.drawingLayer?.resize(host.clientWidth, host.clientHeight);
      // Nova širina → novi broj sveća u prozoru, uz kursor i dalje u sredini.
      this.applyReplayViewport(true);
      this.renderDrawings();
    });
    this.resizeObserver.observe(host);
  }

  /**
   * Postavi vidljivi opseg tako da se nove sveće otvaraju u SREDINI charta.
   *
   * Problem: `scrollToRealTime()` gura poslednju sveću na DESNU IVICU. Pri play-u
   * cela serija klizne udesno, pa se sveća koja se otvara vidi tek na kraju
   * viewporta — korisnik ne vidi šta se dešava.
   *
   * Rešenje: fiksna širina opsega (`REPLAY_BARS`) sa kursorom na sredini.
   *
   *   opseg = [cursor - BAR_OFFSET, cursor - BAR_OFFSET + REPLAY_BARS]
   *
   * `BAR_OFFSET` je polovina opsega, pa je kursor (poslednja otvorena sveća) na
   * sredini. Kako kursor raste, ceo opseg se pomera za isti iznos — sveće klize
   * ULEVO kroz fiksni prozor, a nova se rađa u centru.
   *
   * Deo opsega desno od kursora je namerno prazan: to je "budućnost" koja daje
   * prostor da se vidi kako se sveća formira, umesto da bude zaklonjena desnom ivicom.
   *
   * @param reset true = postavi širinu (novi instrument / prvi render);
   *               false = samo pomeri opseg (play/step).
   */
  private applyReplayViewport(reset = false): void {
    const ts = this.chart?.timeScale();
    if (!ts) return;

    const cursor = this.engine.visibleCount() - 1;
    if (cursor < 0) return;

    // Širina ostaje ista kroz celu sesiju — inače bi zoom "disao" pri svakom step-u.
    if (reset || this.replayBars <= 0) {
      this.replayBars = replayBarsForWidth(this.chartHost?.nativeElement.clientWidth || 0);
    }

    const range = centeredLogicalRange(cursor, this.replayBars, this.replay.total);
    if (range) ts.setVisibleLogicalRange(range);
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
    this.markersApi?.setMarkers(this.buildMarkers(visible));
    // ⚠️ NEMA `scrollToRealTime()` ovde.
    //
    // Ranije je bio na svakom renderu, pa je svaka promena (klik dok se crta,
    // selekcija, drag) vraćala chart na poslednju sveću — korisniku je izgledalo
    // kao da crtež "odlazi u prošlost". Skrolovanje treba da se desi SAMO kada
    // replay otkrije novu sveću, i to kontroliše `onReplayChange`.
    this.currentCandle = visible.length ? visible[visible.length - 1] : null;
    // Crteži se crtaju POSLE sveća — overlay je iznad charta i menja se sa opsegom.
    this.renderDrawings();
  }

  /**
   * Markeri za ulaze/izlaze trejdova.
   *
   * lightweight-charts nema native horizontalne linije po trejdu (to bi zahtevalo
   * price-line serije), pa SL/TP prikazujemo kao marker-tekst u panelu + marker na
   * svećama. Ovako chart ostaje jednostavan i brz za 50× replay.
   */
  private buildMarkers(visible: ReplayCandle[]): SeriesMarker<Time>[] {
    const markers: SeriesMarker<Time>[] = [];
    const closedIdx = new Set<number>();

    for (const t of this.simulator.getClosedTrades()) {
      if (t.entryIndex < visible.length) {
        markers.push({
          time: visible[t.entryIndex].time as UTCTimestamp,
          position: t.direction === 'BUY' ? 'belowBar' : 'aboveBar',
          color: t.direction === 'BUY' ? '#26a69a' : '#ef5350',
          shape: t.direction === 'BUY' ? 'arrowUp' : 'arrowDown',
          text: `${t.direction} ${this.formatR(t.rMultiple)}`,
        });
      }
      if (t.exitIndex !== null && t.exitIndex < visible.length) {
        markers.push({
          time: visible[t.exitIndex].time as UTCTimestamp,
          position: t.direction === 'BUY' ? 'aboveBar' : 'belowBar',
          color: t.outcome === 'win' ? '#26a69a' : '#ef5350',
          shape: 'circle',
          text: t.outcome === 'win' ? 'TP' : (t.outcome === 'loss' ? 'SL' : 'EXIT'),
        });
      }
    }

    // Otvoren trejd: marker ulaza.
    const open = this.simulator.getOpenTrade();
    if (open && open.entryIndex < visible.length) {
      markers.push({
        time: visible[open.entryIndex].time as UTCTimestamp,
        position: open.direction === 'BUY' ? 'belowBar' : 'aboveBar',
        color: open.direction === 'BUY' ? '#26a69a' : '#ef5350',
        shape: open.direction === 'BUY' ? 'arrowUp' : 'arrowDown',
        text: `${open.direction} open`,
      });
    }

    return markers.sort((a, b) => (a.time as number) - (b.time as number));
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

    this.backtest.getCandles(
      this.selectedPair,
      this.selectedTimeframe,
      undefined,
      this.epicByPair.get(this.selectedPair),
    ).subscribe({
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

    // Nova sesija → simulator dobija sveće i počinje čisto.
    this.simulator.setCandles(this.candles);
    this.simulator.reset();
    this.resetTradeForm();

    this.engine.load(this.totalCandles);
    if (this.viewReady) {
      this.render();
      this.applyReplayViewport(true);
    }
    this.syncTradeState();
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
    const prevCursor = this.replay.cursor;
    this.replay = state;

    // Otkrij nove sveće simulatoru — on sam odlučuje da li je trejd zatvoren.
    if (state.cursor > prevCursor) {
      for (let i = prevCursor + 1; i <= state.cursor; i++) {
        this.simulator.onCandle(i);
      }
    }

    this.render();
    // Pazi: NE `scrollToRealTime()` — to gura poslednju sveću na desnu ivicu i
    // cela serija "pobegne" udesno, pa se nova sveća ne vidi. Umesto toga držimo
    // kursor u SREDINI fiksnog prozora; sveće klize ulevo kroz njega.
    if (state.cursor > prevCursor) this.applyReplayViewport();
    this.syncTradeState();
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
    // Novi početak → ponovo izračunaj širinu prozora (host se mogao promeniti).
    this.applyReplayViewport(true);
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
  // TRADE SIMULATION (Korak 3)
  // ============================================================
  /**
   * Otvori trejd sa RUČNO unetim SL/TP.
   *
   * Entry je close trenutne (poslednje vidljive) sveće — to je cena koju korisnik
   * vidi kao trenutnu. Validacija je u `validateLevels` (isti kod koji testiramo).
   */
  openSimTrade(direction: TradeDirection): void {
    this.formError = '';
    const c = this.currentCandle;
    if (!c) {
      this.formError = 'Load candles and step at least one candle first.';
      return;
    }
    if (this.formStopLoss === null || this.formTakeProfit === null) {
      this.formError = 'Enter both a stop-loss and a take-profit before entering.';
      return;
    }

    const entry = c.close;
    const req = {
      direction,
      entry,
      stopLoss: Number(this.formStopLoss),
      takeProfit: Number(this.formTakeProfit),
      entryTime: c.time,
      entryIndex: this.replay.cursor,
    };

    const err = validateLevels(req);
    if (err) {
      this.formError = err;
      this.cdr.detectChanges();
      return;
    }

    const res = this.simulator.openTrade(req);
    if (!res.ok) {
      this.formError = res.error || 'Could not open the trade.';
      this.cdr.detectChanges();
      return;
    }

    // Ako je replay pauziran, odmah proveri da li je ISTA sveća već preskočila nivo
    // (ne bi trebalo — ulaz je na close-u te sveće — ali provera je jeftina).
    this.syncTradeState();
  }

  /** Ručno zatvori otvoren trejd na close-u trenutne sveće. */
  closeSimTrade(): void {
    if (!this.openTrade || !this.currentCandle) return;
    this.simulator.closeManually(
      this.currentCandle.close,
      this.currentCandle.time,
      this.replay.cursor,
    );
    this.syncTradeState();
  }

  /** Predlog nivoa: SL/TP po ATR-u (kao live engine) — korisnik ipak može da prepravi. */
  suggestLevels(direction: TradeDirection): void {
    const c = this.currentCandle;
    if (!c) return;
    const atr = this.estimateAtr();
    if (!atr || atr <= 0) return;
    // Isti duh kao live: stop na 1.5xATR, target na 2R (day-trading realno).
    const risk = atr * 1.5;
    this.formStopLoss = Number((direction === 'BUY' ? c.close - risk : c.close + risk).toFixed(5));
    this.formTakeProfit = Number((direction === 'BUY' ? c.close + risk * 2 : c.close - risk * 2).toFixed(5));
    this.formError = '';
    this.cdr.detectChanges();
  }

  /** ATR(14) iz vidljivih sveća — za predlog SL/TP. */
  private estimateAtr(period = 14): number | null {
    const visible = this.candles.slice(0, this.engine.visibleCount());
    if (visible.length < 2) return null;
    const lookback = Math.min(period, visible.length - 1);
    let sum = 0;
    for (let i = visible.length - lookback; i < visible.length; i++) {
      const c = visible[i];
      const prev = visible[i - 1];
      const tr = Math.max(
        c.high - c.low,
        Math.abs(c.high - prev.close),
        Math.abs(c.low - prev.close),
      );
      sum += tr;
    }
    return lookback > 0 ? sum / lookback : null;
  }

  /** Osveži izvedeno stanje iz simulatora (P&L, statistika, lista). */
  private syncTradeState(): void {
    this.openTrade = this.simulator.getOpenTrade();
    const closed = this.simulator.getClosedTrades();
    this.stats = computeStats(closed);
    // Najnoviji prvo, ograničeno na 20 za listu.
    this.recentTrades = [...closed].reverse().slice(0, 20);
    this.unrealizedR = this.currentCandle && this.openTrade
      ? this.simulator.unrealizedR(this.currentCandle.close)
      : null;
    this.cdr.detectChanges();
  }

  private resetTradeForm(): void {
    this.formStopLoss = null;
    this.formTakeProfit = null;
    this.formError = '';
  }

  // ============================================================
  // SAVED SESSIONS (Korak 4, LocalStorage)
  // ============================================================
  /** Osveži listu sačuvanih sesija iz LocalStorage. */
  refreshSavedSessions(): void {
    this.savedSessions = this.storage.list();
    this.cdr.detectChanges();
  }

  /**
   * Sačuvaj trenutnu sesiju.
   *
   * Čuva se SAMO korisnikov rad (cursor, nivoi, trejdovi) — sveće se ponovo
   * dohvataju iz keša, pa zapis ostaje mali i ne može da probije kvotu.
   *
   * Ako je sesija učitana ranije (`loadedSessionId`), čuva se pod ISTIM id-em da
   * se ne bi pravili duplikati svakim čuvanjem.
   */
  saveSession(): void {
    if (!this.selectedPair) {
      this.storageMessage = 'Load candles first — there is nothing to save yet.';
      this.cdr.detectChanges();
      return;
    }

    const all = this.simulator.getClosedTrades();
    const open = this.simulator.getOpenTrade();
    const trades = open ? [...all, open] : all;

    const id = this.loadedSessionId || `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const name = (this.sessionName || '').trim()
      || `${this.selectedPair} ${this.selectedTimeframe}`;

    const ok = this.storage.save({
      id,
      name,
      pair: this.selectedPair,
      timeframe: this.selectedTimeframe,
      cursor: this.replay.cursor,
      formStopLoss: this.formStopLoss,
      formTakeProfit: this.formTakeProfit,
      trades,
      // Crteži su deo korisnikovog rada — čuvaju se uz trejdove.
      drawings: this.drawings.getDrawings(),
    });

    if (ok) {
      this.loadedSessionId = id;
      this.storageMessage = `Saved "${name}" — ${trades.length} trade(s).`;
      this.refreshSavedSessions();
    } else {
      this.storageMessage = 'Could not save: browser storage is full or disabled.';
      this.cdr.detectChanges();
    }
  }

  /**
   * Učitaj sačuvanu sesiju.
   *
   * Ako se instrument/timeframe razlikuje od trenutnog, prvo se dohvate sveće
   * (iz keša), pa se replay vrati na sačuvani cursor i trejdovi se restauriraju.
   */
  loadSession(session: StoredSession): void {
    this.storageMessage = '';
    this.sessionName = session.name;
    this.loadedSessionId = session.id;

    const restoreState = () => {
      // Replay na sačuvanu poziciju, pa trejdovi i crteži.
      this.engine.seek(session.cursor);
      this.simulator.restore(session.trades);
      this.drawings.replaceAll(session.drawings || []);
      this.formStopLoss = session.formStopLoss;
      this.formTakeProfit = session.formTakeProfit;
      this.sessionName = session.name;
      this.render();
      this.syncTradeState();
      this.syncDrawingState();
      this.storageMessage = `Loaded "${session.name}".`;
      this.cdr.detectChanges();
    };

    const sameInstrument =
      this.selectedPair === session.pair &&
      this.selectedTimeframe === session.timeframe &&
      this.totalCandles > 0;

    if (sameInstrument) {
      restoreState();
      return;
    }

    // Različit instrument/timeframe — dohvati sveće pa restauriraj.
    this.selectedPair = session.pair;
    this.selectedTimeframe = session.timeframe;
    this.applyTimeframeLimit();
    this.loading = true;

    this.backtest.getCandles(
      session.pair,
      session.timeframe,
      undefined,
      this.epicByPair.get(session.pair),
    ).subscribe({
      next: (res) => {
        this.loading = false;
        // applyResponse resetuje simulator — zato restore ide POSLE njega.
        this.applyResponse(res);
        this.message = this.describeResponse(res);
        restoreState();
      },
      error: (e) => {
        this.loading = false;
        this.error = this.humanError(e);
        this.cdr.detectChanges();
      },
    });
  }

  /** Obriši jednu sačuvanu sesiju. */
  deleteSession(session: StoredSession, ev?: Event): void {
    ev?.stopPropagation();
    this.storage.remove(session.id);
    if (this.loadedSessionId === session.id) this.loadedSessionId = null;
    this.storageMessage = `Deleted "${session.name}".`;
    this.refreshSavedSessions();
  }

  /** Počni novu sesiju (odveži se od sačuvane, resetuj trejdove). */
  newSession(): void {
    this.loadedSessionId = null;
    this.sessionName = '';
    this.simulator.reset();
    this.resetTradeForm();
    this.syncTradeState();
    this.storageMessage = 'Started a new session.';
    this.cdr.detectChanges();
  }

  /** Ljudski format datuma za listu sesija. */
  formatSavedAt(ms: number | undefined): string {
    if (!ms) return '—';
    const d = new Date(ms);
    return d.toLocaleString(undefined, {
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
    });
  }

  /** Kratak sažetak sesije u listi (npr. "12 trades · +3.4R"). */
  sessionSummary(s: StoredSession): string {
    const closed = (s.trades || []).filter((t) => t.outcome !== null);
    const totalR = closed.reduce((a, t) => a + (t.rMultiple ?? 0), 0);
    const r = `${totalR >= 0 ? '+' : ''}${totalR.toFixed(2)}R`;
    return `${closed.length} trade${closed.length === 1 ? '' : 's'} · ${r}`;
  }

  /** Klase/boje za R vrednost. */
  rClass(r: number | null | undefined): string {
    if (r === null || r === undefined) return '';
    if (r > 0) return 'is-win';
    if (r < 0) return 'is-loss';
    return '';
  }

  formatR(r: number | null | undefined): string {
    if (r === null || r === undefined || !Number.isFinite(r)) return '—';
    return `${r >= 0 ? '+' : ''}${r.toFixed(2)} R`;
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
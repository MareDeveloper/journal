/**
 * Drawing Layer — canvas overlay iznad lightweight-charts.
 *
 * lightweight-charts NEMA ugrađeno crtanje, pa se crteži renderuju na canvas koji
 * leži TAČNO preko charta. Pozicije se dobijaju iz chart API-ja:
 *
 *   timeToCoordinate(t)  → x piksel
 *   priceToCoordinate(p) → y piksel
 *
 * Zato crteži preživljavaju pan/zoom: pri svakoj promeni vidnog opsega ponovo se
 * izračunaju ekranske koordinate iz DOMENSKIH (vreme + cena). Ništa se ne pamti u
 * pikselima, pa nema "klizanja" crteža posle skrolovanja.
 */

import type { IChartApi, ISeriesApi, UTCTimestamp } from 'lightweight-charts';
import {
  Drawing, Anchor, ZoneDrawing, TrendDrawing, TriangleDrawing, HLineDrawing, drawingHandles,
} from './drawing-model';

export interface RenderContext {
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
  /** Vremena sveća u rastućem redosledu — indeks = logički indeks na vremenskoj osi. */
  times: number[];
  /** Nedovršene tačke aktivnog alata (preview). */
  pending: Anchor[];
  /** Boja preview-a. */
  previewColor: string;
  /** Id izabranog crteža — crta se deblje i sa ručkama. */
  selectedId?: string | null;
}

export class DrawingLayer {
  private ctx: CanvasRenderingContext2D | null = null;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d');
  }

  /** Uskladi veličinu canvas-a sa CSS veličinom (device pixel ratio aware). */
  resize(width: number, height: number): void {
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.floor(width * dpr));
    this.canvas.height = Math.max(1, Math.floor(height * dpr));
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    if (this.ctx) this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** Nacrtaj sve crteže + preview nedovršenog. */
  render(drawings: Drawing[], rc: RenderContext): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);

    for (const d of drawings) {
      const selected = !!rc.selectedId && d.id === rc.selectedId;
      this.drawOne(ctx, d, rc, w, h, selected);
      if (selected) this.drawSelectionHandles(ctx, d, rc);
    }
    if (rc.pending.length > 0) this.drawPending(ctx, rc, w, h);
  }

  /** Ručke izabranog crteža — beli kvadrati koje korisnik može da vuče. */
  private drawSelectionHandles(
    ctx: CanvasRenderingContext2D, d: Drawing, rc: RenderContext,
  ): void {
    const handles = drawingHandles(d);
    for (const hd of handles) {
      const p = this.toScreen(rc, hd.anchor);
      if (!p) continue;
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = d.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.rect(p.x - 5, p.y - 5, 10, 10);
      ctx.fill();
      ctx.stroke();
    }
  }

  /** Konverzija: domenska tačka → ekran.
   *
   * ⚠️ NE koristimo `timeToCoordinate(a.time)`: vraća `null` "if no time found on
   * time scale", tj. za svako vreme koje nije TAČNO vreme neke sveće. Pošto crteži
   * interpoliraju vreme između sveća (da bi se moglo crtati i između njih), takvo
   * vreme NIKAD ne bi našlo koordinatu — crtež bi nestao.
   *
   * Zato vreme prevodimo u FRAKCIONI logički indeks i njega u x.
   */
  private toScreen(rc: RenderContext, a: Anchor): { x: number; y: number } | null {
    const y = rc.series.priceToCoordinate(a.price);
    if (y === null || y === undefined) return null;
    const x = this.timeToX(rc, a.time);
    if (x === null) return null;
    return { x, y: y as number };
  }

  /** Domensko vreme → x piksel preko logičkog indeksa (radi i između sveća). */
  static timeToXInChart(chart: IChartApi, times: number[], time: number): number | null {
    if (!Array.isArray(times) || times.length === 0) return null;
    const last = times.length - 1;
    let logical: number;

    if (time <= times[0]) {
      const step = times.length >= 2 ? Math.max(1, (times[1] - times[0])) : 60;
      logical = (time - times[0]) / step;
    } else if (time >= times[last]) {
      const step = times.length >= 2 ? Math.max(1, (times[last] - times[last - 1])) : 60;
      logical = last + (time - times[last]) / step;
    } else {
      let lo = 0, hi = last;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= time) lo = mid; else hi = mid;
      }
      const t0 = times[lo], t1 = times[hi];
      logical = lo + (t1 > t0 ? (time - t0) / (t1 - t0) : 0);
    }

    const x = chart.timeScale().logicalToCoordinate(logical as any);
    return x === null || x === undefined ? null : (x as number);
  }

  /** Domensko vreme → x piksel preko logičkog indeksa (radi i između sveća). */
  private timeToX(rc: RenderContext, time: number): number | null {
    return DrawingLayer.timeToXInChart(rc.chart, rc.times, time);
  }

  private drawOne(
    ctx: CanvasRenderingContext2D, d: Drawing, rc: RenderContext, w: number, h: number,
    selected = false,
  ): void {
    // Izabran crtež se crta deblje — jasan feedback koji je uhvaćen za drag.
    const width = selected ? d.width + 1.5 : d.width;
    const styled = selected ? { ...d, width } as Drawing : d;
    switch (styled.kind) {
      case 'zone': return this.drawZone(ctx, styled, rc);
      case 'trend': return this.drawTrend(ctx, styled, rc);
      case 'triangle': return this.drawTriangle(ctx, styled, rc);
      case 'hline': return this.drawHLine(ctx, styled, rc, w);
    }
  }

  private drawZone(ctx: CanvasRenderingContext2D, d: ZoneDrawing, rc: RenderContext): void {
    const a = this.toScreen(rc, d.a);
    const b = this.toScreen(rc, d.b);
    if (!a || !b) return;

    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    // `extendRight` → desna ivica ide do kraja charta (nivo važi i u budućnosti).
    const rightEdge = d.extendRight ? this.canvas.clientWidth : Math.max(a.x, b.x);
    const width = Math.max(0, rightEdge - x);
    const height = Math.abs(b.y - a.y);

    if (d.fill) { ctx.fillStyle = d.fill; ctx.fillRect(x, y, width, height); }
    ctx.strokeStyle = d.color;
    ctx.lineWidth = d.width;
    ctx.strokeRect(x, y, width, height);

    // Isprekidana linija na mestu gde se crtež "produžuje" — korisnik vidi šta je
    // eksplicitno nacrtao, a šta je ekstenzija.
    if (d.extendRight) {
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.globalAlpha = 0.7;
      ctx.beginPath();
      ctx.moveTo(Math.max(a.x, b.x), y);
      ctx.lineTo(Math.max(a.x, b.x), y + height);
      ctx.stroke();
      ctx.restore();
    }

    this.drawLabel(ctx, d, x + 4, y - 5);
  }

  private drawTrend(ctx: CanvasRenderingContext2D, d: TrendDrawing, rc: RenderContext): void {
    const a = this.toScreen(rc, d.a);
    const b = this.toScreen(rc, d.b);
    if (!a || !b) return;

    ctx.strokeStyle = d.color;
    ctx.lineWidth = d.width;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();

    // `extendRight` → nastavi pravac do desne ivice charta.
    if (d.extendRight && Math.abs(b.x - a.x) > 0.5) {
      const slope = (b.y - a.y) / (b.x - a.x);
      const xEnd = this.canvas.clientWidth;
      const yEnd = b.y + slope * (xEnd - b.x);
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(xEnd, yEnd);
      ctx.stroke();
      ctx.restore();
    }

    this.drawHandles(ctx, [a, b], d.color);
    this.drawLabel(ctx, d, Math.max(a.x, b.x) + 6, Math.min(a.y, b.y) - 5);
  }

  private drawTriangle(ctx: CanvasRenderingContext2D, d: TriangleDrawing, rc: RenderContext): void {
    const pts = [this.toScreen(rc, d.a), this.toScreen(rc, d.b), this.toScreen(rc, d.c)]
      .filter((p): p is { x: number; y: number } => p !== null);
    if (pts.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.closePath();
    if (d.fill) { ctx.fillStyle = d.fill; ctx.fill(); }
    ctx.strokeStyle = d.color;
    ctx.lineWidth = d.width;
    ctx.stroke();
    this.drawHandles(ctx, pts, d.color);
  }

  private drawHLine(
    ctx: CanvasRenderingContext2D, d: HLineDrawing, rc: RenderContext, w: number,
  ): void {
    const y = rc.series.priceToCoordinate(d.price);
    if (y === null) return;
    ctx.strokeStyle = d.color;
    ctx.lineWidth = d.width;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y as number);
    ctx.lineTo(w, y as number);
    ctx.stroke();
    ctx.setLineDash([]);
    this.drawLabel(ctx, d, 6, (y as number) - 5);
  }

  private drawHandles(
    ctx: CanvasRenderingContext2D, pts: Array<{ x: number; y: number }>, color: string,
  ): void {
    ctx.fillStyle = color;
    for (const p of pts) ctx.fillRect(p.x - 3, p.y - 3, 6, 6);
  }

  private drawLabel(ctx: CanvasRenderingContext2D, d: Drawing, x: number, y: number): void {
    if (!d.label) return;
    ctx.font = '11px sans-serif';
    const m = ctx.measureText(d.label);
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.fillRect(x - 2, y - 11, m.width + 6, 14);
    ctx.fillStyle = d.color;
    ctx.fillText(d.label, x + 1, y);
  }

  /** Preview nedovršenog crteža — tačke i linije između njih. */
  private drawPending(
    ctx: CanvasRenderingContext2D, rc: RenderContext, w: number, h: number,
  ): void {
    const pending = rc.pending;
    ctx.strokeStyle = rc.previewColor;
    ctx.fillStyle = rc.previewColor;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);

    const screens = pending.map((a) => this.toScreen(rc, a));
    let first: { x: number; y: number } | null = null;

    for (const s of screens) {
      if (!s) continue;
      if (!first) first = s;
      ctx.beginPath();
      ctx.arc(s.x, s.y, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    for (let i = 1; i < screens.length; i++) {
      const p = screens[i - 1], q = screens[i];
      if (!p || !q) continue;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Sa prvom tačkom pokaži nivo preko celog charta — korisnik vidi gde cilja.
    if (pending.length === 1 && first) {
      ctx.beginPath();
      ctx.moveTo(0, first.y);
      ctx.lineTo(w, first.y);
      ctx.stroke();
    }
  }

  /**
   * Konverzija ekran → domenske koordinate (za klik mišem).
   *
   * ⚠️ NE koristimo `coordinateToTime(x)`: dokumentacija kaže da vraća `null`
   * "if there are no bars found on that coordinate". Kada korisnik klikne IZMEĐU
   * dve sveće (ili u prazan prostor desno od poslednje), vraća `null` — pa crtež
   * nije mogao da se postavi horizontalno, samo tačno po svećama.
   *
   * Zato koristimo `coordinateToLogical(x)`, koji vraća FRAKCIONI indeks sveće i
   * radi za svaki x, pa vreme izvedemo interpolacijom između susednih sveća.
   *
   * @param times vremena sveća u rastućem redosledu (indeks = logički indeks)
   */
  static screenToAnchor(
    chart: IChartApi, series: ISeriesApi<'Candlestick'>, x: number, y: number, times: number[],
  ): Anchor | null {
    const price = series.coordinateToPrice(y);
    if (price === null || price === undefined || !Number.isFinite(price as number)) return null;

    const time = DrawingLayer.xToTime(chart, x, times);
    if (time === null) return null;

    return { time, price: price as number };
  }

  /**
   * x piksel → UNIX vreme (sekunde) preko logičkog indeksa.
   *
   * `logical` je frakcioni indeks sveće (npr. 12.4 = 40% između sveće 12 i 13).
   * Vreme se linearno interpolira; van opsega se ekstrapolira korakom sveće, pa
   * je moguće crtati i u praznom prostoru desno (budućnost) — kao na TradingView-u.
   */
  static xToTime(chart: IChartApi, x: number, times: number[]): number | null {
    if (!Array.isArray(times) || times.length === 0) return null;
    const logical = chart.timeScale().coordinateToLogical(x);
    if (logical === null || logical === undefined || !Number.isFinite(logical as number)) return null;

    const idx = logical as number;
    const last = times.length - 1;
    const clampedIdx = Math.max(0, Math.min(idx, last));
    const i0 = Math.floor(clampedIdx);
    const i1 = Math.min(i0 + 1, last);
    const frac = clampedIdx - i0;

    const t0 = times[i0];
    const t1 = times[i1];

    // Unutar opsega: linearna interpolacija između dve sveće.
    if (idx >= 0 && idx <= last && t1 > t0) {
      return Math.round(t0 + (t1 - t0) * frac);
    }

    // Van opsega: ekstrapolacija korakom sveće (da desno od poslednje sveće
    // crtež i dalje ima smisla).
    const step = times.length >= 2
      ? Math.max(1, Math.round((times[last] - times[0]) / last))
      : 60;
    if (idx < 0) return Math.round(times[0] + idx * step);
    return Math.round(times[last] + (idx - last) * step);
  }
}
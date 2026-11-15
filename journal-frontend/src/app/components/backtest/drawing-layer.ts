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
  Drawing, Anchor, ZoneDrawing, TrendDrawing, TriangleDrawing, HLineDrawing,
} from './drawing-model';

export interface RenderContext {
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
  /** Nedovršene tačke aktivnog alata (preview). */
  pending: Anchor[];
  /** Boja preview-a. */
  previewColor: string;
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

    for (const d of drawings) this.drawOne(ctx, d, rc, w, h);
    if (rc.pending.length > 0) this.drawPending(ctx, rc, w, h);
  }

  /** Konverzija: domenska tačka → ekran (null ako je van vidnog opsega). */
  private toScreen(rc: RenderContext, a: Anchor): { x: number; y: number } | null {
    const x = rc.chart.timeScale().timeToCoordinate(a.time as UTCTimestamp);
    const y = rc.series.priceToCoordinate(a.price);
    if (x === null || y === null) return null;
    return { x: x as number, y: y as number };
  }

  private drawOne(
    ctx: CanvasRenderingContext2D, d: Drawing, rc: RenderContext, w: number, h: number,
  ): void {
    switch (d.kind) {
      case 'zone': return this.drawZone(ctx, d, rc);
      case 'trend': return this.drawTrend(ctx, d, rc);
      case 'triangle': return this.drawTriangle(ctx, d, rc);
      case 'hline': return this.drawHLine(ctx, d, rc, w);
    }
  }

  private drawZone(ctx: CanvasRenderingContext2D, d: ZoneDrawing, rc: RenderContext): void {
    const a = this.toScreen(rc, d.a);
    const b = this.toScreen(rc, d.b);
    if (!a || !b) return;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const width = Math.abs(b.x - a.x);
    const height = Math.abs(b.y - a.y);

    if (d.fill) { ctx.fillStyle = d.fill; ctx.fillRect(x, y, width, height); }
    ctx.strokeStyle = d.color;
    ctx.lineWidth = d.width;
    ctx.strokeRect(x, y, width, height);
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

  /** Konverzija ekran → domenske koordinate (za klik mišem). */
  static screenToAnchor(
    chart: IChartApi, series: ISeriesApi<'Candlestick'>, x: number, y: number,
  ): Anchor | null {
    const time = chart.timeScale().coordinateToTime(x);
    const price = series.coordinateToPrice(y);
    if (time === null || price === null) return null;
    return { time: time as number, price: price as number };
  }
}
/**
 * Drawing Model — modeli crteža na backtest chartu (Faza 2).
 *
 * Bez DOM-a i bez canvasa: samo geometrija i pravila. Ekranski render je u
 * `drawing-layer.ts`, a komponenta ih povezuje.
 *
 * ZAŠTO OVAJ SLOJ POSTOJI
 * -----------------------
 * Crteži moraju da PREŽIVE pan/zoom. Da bi to radilo, čuvaju se u DOMENSKIM
 * koordinatama (vreme + cena), nikad u pikselima. Pikseli se izračunaju tek pri
 * renderu iz trenutnog vidnog opsega. Tako isto crtanje izgleda ispravno na svakom
 * zoom nivou, i može se sačuvati u LocalStorage bez zavisnosti od ekrana.
 *
 * TIPOVI
 * ------
 *   zone     — pravougaonik između dve cene i dva vremena (S/D, S/R zona)
 *   trend    — linija između dve tačke (trend line)
 *   triangle — trougao iz tri tačke (Faza 2 "triangle tool")
 *   hline    — horizontalna linija na jednoj ceni (nivo)
 */

export type DrawingKind = 'zone' | 'trend' | 'triangle' | 'hline';

/** Tačka u domenskim koordinatama: vreme (UNIX s) + cena. */
export interface Anchor {
  /** UNIX sekunde — mora odgovarati sveći na chartu. */
  time: number;
  price: number;
}

export interface DrawingBase {
  id: string;
  kind: DrawingKind;
  /** Boja linije/ivice (hex). */
  color: string;
  /** Debljina linije u px. */
  width: number;
  /** Ispun za zone/trouglove (rgba) — `undefined` = bez ispune. */
  fill?: string;
  /** Opciona oznaka koja se prikazuje uz crtež. */
  label?: string;
  /**
   * Produži crtež UDESNO preko celog charta (kao "extend right" na TradingView-u).
   *
   * Zašto: zona ili trend linija obično treba da pokaže nivo i u BUDUĆNOSTI, ne
   * samo između dve kliknute tačke. Bez ovoga crtež "staje" na drugoj tački, pa
   * izgleda kao da ide u prošlost.
   *
   * Primenjuje se na: zone (desna ivica), trend linije (nastavak pravca) i
   * trouglove (desno teme). Nivo (hline) je ionako preko celog charta.
   */
  extendRight?: boolean;
}

/** Pravougaonik između dve cene i dva vremena. */
export interface ZoneDrawing extends DrawingBase {
  kind: 'zone';
  a: Anchor;
  b: Anchor;
}

/** Linija između dve tačke (trend line). */
export interface TrendDrawing extends DrawingBase {
  kind: 'trend';
  a: Anchor;
  b: Anchor;
}

/** Trougao iz tri tačke. */
export interface TriangleDrawing extends DrawingBase {
  kind: 'triangle';
  a: Anchor;
  b: Anchor;
  c: Anchor;
}

/** Horizontalna linija na jednoj ceni (rasteže se preko celog charta). */
export interface HLineDrawing extends DrawingBase {
  kind: 'hline';
  price: number;
}

export type Drawing = ZoneDrawing | TrendDrawing | TriangleDrawing | HLineDrawing;

/**
 * Koja je "ručka" crteža uhvaćena — za pomeranje.
 *
 *   a / b / c   → teme (zone: a=gornji-levi, b=donji-desni; trougao: tri temena)
 *   price       → hline (pomera se samo po ceni)
 *   body        → ceo crtež (zone: ivica; trend/trougao: unutrašnjost)
 */
export type HandleId = 'a' | 'b' | 'c' | 'price' | 'body';

/** Vrati sve ručke crteža sa njihovim anchor-ima (za hit-test i pomera). */
export function drawingHandles(d: Drawing): Array<{ id: HandleId; anchor: Anchor }> {
  switch (d.kind) {
    case 'zone':
    case 'trend':
      return [{ id: 'a', anchor: d.a }, { id: 'b', anchor: d.b }];
    case 'triangle':
      return [{ id: 'a', anchor: d.a }, { id: 'b', anchor: d.b }, { id: 'c', anchor: d.c }];
    case 'hline':
      return [{ id: 'price', anchor: { time: 0, price: d.price } }];
  }
}

/** Pomeri crtež za datu deltu (koristi se pri drag-u). Vraća NOVI objekat. */
export function moveDrawing(d: Drawing, dTime: number, dPrice: number): Drawing {
  const shift = (a: Anchor): Anchor => ({ time: a.time + dTime, price: a.price + dPrice });
  switch (d.kind) {
    case 'zone':
    case 'trend':
      return { ...d, a: shift(d.a), b: shift(d.b) };
    case 'triangle':
      return { ...d, a: shift(d.a), b: shift(d.b), c: shift(d.c) };
    case 'hline':
      // Horizontalna linija se pomera samo po ceni — vreme je ne definiše.
      return { ...d, price: d.price + dPrice };
  }
}

/**
 * Pomeri SAMO jednu ručku (drag temena). Vraća NOVI objekat.
 * `body` je ekvivalent celog pomeranja.
 */
export function moveHandle(d: Drawing, handle: HandleId, anchor: Anchor): Drawing {
  switch (d.kind) {
    case 'zone':
    case 'trend':
      if (handle === 'a') return { ...d, a: { ...anchor } };
      if (handle === 'b') return { ...d, b: { ...anchor } };
      return d;
    case 'triangle':
      if (handle === 'a') return { ...d, a: { ...anchor } };
      if (handle === 'b') return { ...d, b: { ...anchor } };
      if (handle === 'c') return { ...d, c: { ...anchor } };
      return d;
    case 'hline':
      return { ...d, price: anchor.price };
  }
}

/** Postavi/ukloni oznaku crteža. Vraća NOVI objekat. */
export function setDrawingLabel(d: Drawing, label: string | undefined): Drawing {
  const trimmed = (label ?? '').trim();
  return { ...d, label: trimmed || undefined };
}

/** Koliko tačaka dati alat traži pre nego što je crtež kompletan. */
export function pointsRequired(kind: DrawingKind): number {
  switch (kind) {
    case 'zone':
    case 'trend': return 2;
    case 'triangle': return 3;
    case 'hline': return 1;
  }
}

/** Jednostavan generator id-a (bez crypto zavisnosti). */
export function newDrawingId(): string {
  return `d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** Normalizuj zonu u opseg (min/max) — za render i hit-test nezavisno od redosleda crtanja. */
export function zoneBounds(z: ZoneDrawing): { fromTime: number; toTime: number; minPrice: number; maxPrice: number } {
  return {
    fromTime: Math.min(z.a.time, z.b.time),
    toTime: Math.max(z.a.time, z.b.time),
    minPrice: Math.min(z.a.price, z.b.price),
    maxPrice: Math.max(z.a.price, z.b.price),
  };
}

/**
 * Da li tačka (vreme, cena) leži unutar crteža — za klik/selekciju.
 *
 * `tolerance` je u pikselima samo za linije; zona koristi prostu inkluziju.
 * Vremenska tolerancija se prosleđuje jer je jedna sveća široka mnogo piksela.
 */
export function drawingHitTest(
  d: Drawing,
  time: number,
  price: number,
  timeToleranceSec: number,
  priceTolerance: number,
): boolean {
  switch (d.kind) {
    case 'zone': {
      const b = zoneBounds(d);
      const inTime = time >= b.fromTime - timeToleranceSec && time <= b.toTime + timeToleranceSec;
      const inPrice = price >= b.minPrice - priceTolerance && price <= b.maxPrice + priceTolerance;
      return inTime && inPrice;
    }
    case 'hline':
      return Math.abs(price - d.price) <= priceTolerance;
    case 'trend': {
      const dist = pointToSegmentDistance(time, price, d.a, d.b, timeToleranceSec, priceTolerance);
      return dist <= Math.max(timeToleranceSec, 1e-9) && dist <= priceTolerance;
    }
    case 'triangle': {
      // Unutar trougla ILI blizu ivica.
      const inside = pointInTriangle(time, price, d.a, d.b, d.c);
      if (inside) return true;
      const edges: Array<[Anchor, Anchor]> = [[d.a, d.b], [d.b, d.c], [d.c, d.a]];
      return edges.some(([p, q]) =>
        pointToSegmentDistance(time, price, p, q, timeToleranceSec, priceTolerance) <= priceTolerance);
    }
  }
}

/** Rastojanje tačke od duži (aproksimacija u normalizovanim jedinicama). */
function pointToSegmentDistance(
  t: number, p: number, a: Anchor, b: Anchor,
  timeScale: number, priceScale: number,
): number {
  // Normalizuj vreme na "broj sveća" da bi vremenska i cenovna osa bile uporedive.
  const ax = a.time / (timeScale || 1), ay = a.price / (priceScale || 1);
  const bx = b.time / (timeScale || 1), by = b.price / (priceScale || 1);
  const px = t / (timeScale || 1), py = p / (priceScale || 1);

  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - ax, py - ay);
  let u = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  u = Math.max(0, Math.min(1, u));
  return Math.hypot(px - (ax + u * dx), py - (ay + u * dy));
}

/** Da li je tačka unutar trougla (barycentric). */
function pointInTriangle(t: number, p: number, a: Anchor, b: Anchor, c: Anchor): boolean {
  const d1 = sign(t, p, a, b);
  const d2 = sign(t, p, b, c);
  const d3 = sign(t, p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}
function sign(t: number, p: number, a: Anchor, b: Anchor): number {
  return (t - b.time) * (a.price - b.price) - (a.time - b.time) * (p - b.price);
}
/**
 * Drawing Store — kolekcija crteža + aktivni alat (Faza 2).
 *
 * Bez DOM-a: drži crteže i stanje "u toku crtanja". Komponenta samo prosleđuje
 * klikove i čita rezultat. Zato se undo, alat i selekcija mogu testirati direktno.
 *
 * TOK CRTANJA
 * -----------
 *   1. `setTool('zone')` — alat traži 2 tačke
 *   2. `addPoint({time, price})` — prva tačka
 *   3. druga tačka → crtež je kompletan i upada u listu
 *   `triangle` traži 3 tačke; `hline` jednu (odmah gotov).
 *
 * ESC / desni klik prekida nedovršen crtež (`cancelPending`) — nedovršeni crteži
 * se NIKAD ne čuvaju, jer bi u LocalStorage ostali "duhovi" bez druge tačke.
 */

import {
  Drawing, DrawingKind, Anchor, ZoneDrawing, TrendDrawing,
  TriangleDrawing, HLineDrawing, pointsRequired, newDrawingId,
} from './drawing-model';

export type Tool = 'none' | DrawingKind;

/** Podrazumevane boje po alatu — korisnik može da ih menja. */
export const DEFAULT_DRAWING_COLOR = '#4a9eff';
export const DEFAULT_ZONE_FILL = 'rgba(74, 158, 255, 0.12)';

export interface DrawingStyle {
  color: string;
  width: number;
  fill?: string;
}

export class DrawingStore {
  private drawings: Drawing[] = [];
  private undoStack: Drawing[][] = [];
  private tool: Tool = 'none';
  private pending: Anchor[] = [];
  private style: DrawingStyle = { color: DEFAULT_DRAWING_COLOR, width: 2 };
  /** Id izabranog crteža (selekcija) — null = ništa nije izabrano. */
  private selectedId: string | null = null;

  /** Emitovan kad se promeni lista crteža ili pending tačke (za re-render). */
  onChange: (() => void) | null = null;

  getDrawings(): Drawing[] {
    return [...this.drawings];
  }

  /** Trenutno izabran crtež (ili null). */
  getSelected(): Drawing | null {
    if (!this.selectedId) return null;
    return this.drawings.find((d) => d.id === this.selectedId) ?? null;
  }

  getSelectedId(): string | null {
    return this.selectedId;
  }

  /** Izaberi crtež po id-u (null = poništi selekciju). */
  select(id: string | null): void {
    if (id !== null && !this.drawings.some((d) => d.id === id)) return;
    this.selectedId = id;
    this.emit();
  }

  /**
   * Zameni crtež novim stanjem (posle pomeranja ili promene oznake).
   * Upisuje undo SAMO ako je `recordUndo` true — drag emituje mnogo koraka, pa
   * se undo pamti jednom na početku prevlačenja, ne na svakom pikselu.
   */
  updateDrawing(updated: Drawing, recordUndo = false): void {
    const idx = this.drawings.findIndex((d) => d.id === updated.id);
    if (idx === -1) return;
    if (recordUndo) this.pushUndo();
    this.drawings[idx] = updated;
    this.emit();
  }

  getTool(): Tool {
    return this.tool;
  }

  /** Tačke nedovršenog crteža (za preview liniju dok se crta). */
  getPending(): Anchor[] {
    return [...this.pending];
  }

  getStyle(): DrawingStyle {
    return { ...this.style };
  }

  setStyle(style: Partial<DrawingStyle>): void {
    this.style = { ...this.style, ...style };
    this.emit();
  }

  /** Postavi aktivan alat. Prekida nedovršen crtež. */
  setTool(tool: Tool): void {
    this.tool = tool;
    this.pending = [];
    this.emit();
  }

  /** Otkaži nedovršeni crtež (ESC / desni klik) — alat ostaje aktivan. */
  cancelPending(): void {
    if (this.pending.length === 0 && this.tool === 'none') return;
    this.pending = [];
    this.emit();
  }

  /** Deaktiviraj alat i otkaži sve nedovršeno. */
  deactivateTool(): void {
    this.tool = 'none';
    this.pending = [];
    this.emit();
  }

  /**
   * Dodaj tačku aktivnog alata.
   * Vraća `true` kada je crtež KOMPLETAN i ubačen u listu.
   */
  addPoint(anchor: Anchor): boolean {
    if (this.tool === 'none') return false;
    if (!Number.isFinite(anchor.time) || !Number.isFinite(anchor.price)) return false;

    this.pending.push({ time: anchor.time, price: anchor.price });
    const need = pointsRequired(this.tool as DrawingKind);

    if (this.pending.length < need) {
      this.emit();
      return false;
    }

    const drawing = this.buildDrawing(this.tool as DrawingKind, this.pending);
    if (drawing) {
      this.pushUndo();
      this.drawings.push(drawing);
    }
    // Alat ostaje aktivan za sledeći crtež; pending se čisti.
    this.pending = [];
    this.emit();
    return !!drawing;
  }

  /** Dodaj gotov crtež (npr. iz sačuvane sesije). */
  addDrawing(drawing: Drawing): void {
    if (!drawing?.id) return;
    this.pushUndo();
    this.drawings.push(drawing);
    this.emit();
  }

  /** Zameni sve crteže (učitavanje sesije). */
  replaceAll(drawings: Drawing[] | undefined | null): void {
    this.drawings = Array.isArray(drawings) ? drawings.filter((d) => d?.id) : [];
    this.undoStack = [];
    this.pending = [];
    this.selectedId = null;
    this.emit();
  }

  /**
   * Uključi/isključi `extendRight` na crtežu (ili na izabranom).
   *
   * TradingView ponašanje: crtež se prvo formira između tačaka, a korisnik ga
   * POSLE produžava udesno koliko želi. Bez ovoga zone/trendovi "stanu" na drugoj
   * tački i izgledaju kao da gledaju u prošlost.
   */
  toggleExtendRight(id?: string): boolean {
    const targetId = id ?? this.selectedId;
    if (!targetId) return false;
    const drawing = this.drawings.find((d) => d.id === targetId);
    if (!drawing) return false;
    // Nivo (hline) je uvek preko celog charta — nema šta da se produžuje.
    if (drawing.kind === 'hline') return false;

    this.pushUndo();
    drawing.extendRight = !drawing.extendRight;
    this.emit();
    return true;
  }

  removeById(id: string): boolean {
    const idx = this.drawings.findIndex((d) => d.id === id);
    if (idx === -1) return false;
    this.pushUndo();
    this.drawings.splice(idx, 1);
    if (this.selectedId === id) this.selectedId = null;
    this.emit();
    return true;
  }

  /** Obriši sve crteže (undo-abilno). */
  clear(): void {
    if (this.drawings.length === 0) return;
    this.pushUndo();
    this.drawings = [];
    this.selectedId = null;
    this.emit();
  }

  /** Vrati prethodno stanje (undo). */
  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.drawings = prev;
    // Selekcija može da pokazuje na crtež koji posle undo-a ne postoji.
    if (this.selectedId && !this.drawings.some((d) => d.id === this.selectedId)) {
      this.selectedId = null;
    }
    this.emit();
    return true;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /**
   * Ručno upiši undo snapshot (koristi se posle drag-a).
   *
   * Drag emituje mnogo `updateDrawing` poziva bez undo-a (da se ne bi napravilo
   * 200 undo koraka za jedan pokret mišem). Na kraju drag-a se original upiše
   * JEDNOM, pa undo vraća stanje pre prevlačenja.
   *
   * `snapshot` zamenjuje crtež sa tim id-em u istoriji — ne dodaje stanje liste.
   */
  pushUndoSnapshot(snapshot: Drawing): void {
    // Napravi stanje liste koje sadrži `snapshot` umesto trenutnog crteža.
    const state = this.drawings.map((d) => (d.id === snapshot.id ? { ...snapshot } as Drawing : { ...d } as Drawing));
    this.undoStack.push(state);
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.emit();
  }

  private pushUndo(): void {
    // Ograničen istorija — ne držimo neograničen broj stanja u memoriji.
    this.undoStack.push(this.drawings.map((d) => ({ ...d }) as Drawing));
    if (this.undoStack.length > 50) this.undoStack.shift();
  }

  private buildDrawing(kind: DrawingKind, pts: Anchor[]): Drawing | null {
    const base = {
      id: newDrawingId(),
      color: this.style.color,
      width: this.style.width,
    };
    switch (kind) {
      case 'zone': {
        const d: ZoneDrawing = { ...base, kind: 'zone', a: pts[0], b: pts[1], fill: this.style.fill ?? DEFAULT_ZONE_FILL };
        return d;
      }
      case 'trend': {
        const d: TrendDrawing = { ...base, kind: 'trend', a: pts[0], b: pts[1] };
        return d;
      }
      case 'triangle': {
        const d: TriangleDrawing = { ...base, kind: 'triangle', a: pts[0], b: pts[1], c: pts[2], fill: this.style.fill ?? DEFAULT_ZONE_FILL };
        return d;
      }
      case 'hline': {
        const d: HLineDrawing = { ...base, kind: 'hline', price: pts[0].price };
        return d;
      }
      default:
        return null;
    }
  }

  private emit(): void {
    this.onChange?.();
  }
}
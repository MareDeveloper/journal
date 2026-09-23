import { Component, OnInit, OnDestroy, ChangeDetectorRef, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ToastService, ToastMessage } from '../../core/services/toast.service';

@Component({
  selector: 'toast-container',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './toast-container.html',
  styleUrl: './toast-container.scss',
})
export class ToastContainer implements OnInit, OnDestroy {
  topRightToasts: ToastMessage[] = [];
  bottomCenterToasts: ToastMessage[] = [];
  private unsub?: () => void;

  /**
   * Gde se prikazuju toast-i sa pozicijom 'auto'.
   *
   * Toast je `position: fixed`, pa se prikazuje u ODNOSU NA EKRAN. Da bi uvek bio
   * vidljiv bez skrolovanja, pratimo gde je korisnik na stranici:
   *   - korisnik je pri VRHU stranice → toast ide na DNO ekrana;
   *   - korisnik je pri DNU stranice → toast ide na VRH ekrana;
   *   - u sredini → dno ekrana (bliže „akcionoj" zoni i ne prekriva navigaciju).
   */
  autoPosition: 'top' | 'bottom' = 'bottom';

  constructor(
    private toastService: ToastService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    this.updateAutoPosition();
    this.unsub = this.toastService.subscribe((toasts) => {
      this.applyToasts(toasts);
      this.cdr.detectChanges();
    });
  }

  ngOnDestroy() {
    this.unsub?.();
  }

  @HostListener('window:scroll')
  @HostListener('window:resize')
  onViewportChange() {
    const previous = this.autoPosition;
    this.updateAutoPosition();
    // Re-renderuj samo ako se slot promenio (izbegava nepotreban detectChanges na svaki scroll)
    if (previous !== this.autoPosition) {
      this.applyToasts(this.toastService.getToasts());
      this.cdr.detectChanges();
    }
  }

  /** Odluči gde ide 'auto' toast na osnovu pozicije skrola korisnika. */
  private updateAutoPosition(): void {
    const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    const pageHeight = document.documentElement.scrollHeight || 0;
    const distanceFromBottom = pageHeight - (scrollTop + viewportHeight);
    const lowerHalfThreshold = viewportHeight * 0.5;

    // Ako je korisnik u donjoj polovini stranice (ili joj je blizu) → vrh ekrana.
    // Inače (vrh/sredina) → dno ekrana.
    this.autoPosition = distanceFromBottom < lowerHalfThreshold ? 'top' : 'bottom';
  }

  /** Rasporedi toast-e u slotove prema njihovoj (efektivnoj) poziciji. */
  private applyToasts(toasts: ToastMessage[]): void {
    const autoSlot: ToastMessage['position'] = this.autoPosition === 'top' ? 'top-right' : 'bottom-center';
    this.topRightToasts = toasts.filter(t => (t.position === 'auto' ? autoSlot : t.position) === 'top-right');
    this.bottomCenterToasts = toasts.filter(t => (t.position === 'auto' ? autoSlot : t.position) === 'bottom-center');
  }

  remove(id: string) {
    this.toastService.remove(id);
  }

  /** Generate a CSS animation delay so toasts stack with slight stagger */
  getDelay(index: number): string {
    return `${index * 0.05}s`;
  }
}

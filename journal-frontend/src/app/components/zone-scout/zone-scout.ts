import { Component, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Navbar } from '../navbar/navbar';
import { ToastContainer } from '../toast-container/toast-container';
import { ToastService } from '../../core/services/toast.service';
import { SocketService } from '../../core/services/socket.service';
import {
  ZoneScoutService,
  ScoutDraft,
  ScoutStatus,
  ScoutStats,
} from '../../core/services/zone-scout.service';
import { Subscription } from 'rxjs';

/**
 * AI ZONE SCOUT — Trader pregleda nacrte koje je AI pripremio i prihvata/odbacuje ih.
 *
 * SHADOW REŽIM: Accept NE upisuje strategiju u trading plan. Dugme služi da izmerimo
 * accept rate i ishod retesta zona — tek ako brojevi pokažu vrednost puštamo upis.
 * Ovo je eksplicitno prikazano u UI-u da ne bi bilo zabune.
 */
@Component({
  selector: 'app-zone-scout',
  standalone: true,
  imports: [CommonModule, FormsModule, Navbar, ToastContainer],
  templateUrl: './zone-scout.html',
  styleUrl: './zone-scout.scss',
})
export class ZoneScout implements OnInit, OnDestroy {
  // ── Stanje ────────────────────────────────────────────────────────────
  drafts: ScoutDraft[] = [];
  status: ScoutStatus | null = null;
  stats: ScoutStats | null = null;

  loading = false;
  generating = false;
  checkingRetests = false;

  /** ID nacrta za koji je u toku odluka (da se disable-uje samo to dugme) */
  decidingId: number | null = null;

  /** Filter: 'pending' prikazuje samo one koji čekaju odluku */
  filter: 'pending' | 'all' = 'pending';

  private socketSub: Subscription | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  /** Ostatak do isteka najstarijeg pending nacrta, u ms */
  msToExpiry = 0;

  constructor(
    private scoutService: ZoneScoutService,
    private toast: ToastService,
    private socketService: SocketService,
    private cdr: ChangeDetectorRef,
  ) {}

  ngOnInit(): void {
    this.loadAll();

    // AI je završio generisanje → osveži listu i obavesti tradera.
    this.socketSub = this.socketService.onZoneScoutReady().subscribe(event => {
      this.toast.success(event.message || 'AI Zone Scout drafts are ready.');
      this.loadAll();
    });

    // Odbrojavanje do isteka — stale zone se ne smeju prihvatiti.
    this.countdownTimer = setInterval(() => this.tickCountdown(), 30000);
  }

  ngOnDestroy(): void {
    this.socketSub?.unsubscribe();
    if (this.countdownTimer) clearInterval(this.countdownTimer);
  }

  // ── Učitavanje ────────────────────────────────────────────────────────

  loadAll(): void {
    this.loading = true;
    this.scoutService.getStatus().subscribe({
      next: status => {
        this.status = status;
        this.cdr.detectChanges();
      },
      error: () => {
        this.toast.error('Failed to load Zone Scout status.');
      },
    });

    this.scoutService.getDrafts().subscribe({
      next: res => {
        this.drafts = res.drafts;
        this.loading = false;
        this.tickCountdown();
        this.cdr.detectChanges();
      },
      error: () => {
        this.loading = false;
        this.toast.error('Failed to load drafts.');
        this.cdr.detectChanges();
      },
    });

    this.scoutService.getStats().subscribe({
      next: stats => {
        this.stats = stats;
        this.cdr.detectChanges();
      },
      error: () => {
        /* statistika nije kritična — tiho ignoriši */
      },
    });
  }

  // ── Akcije ────────────────────────────────────────────────────────────

  /** Generiše nacrte za sve nadgledane parove (jedan klik pokriva ceo dan). */
  generate(): void {
    if (this.generating) return;
    this.generating = true;

    this.scoutService.generate().subscribe({
      next: res => {
        this.generating = false;

        const created = res.drafts.length;
        const rejected = res.errors.length;
        const skipped = res.skipped.length;

        if (created > 0) {
          const actionable = res.drafts.filter(d => d.bias !== 'NO_SETUP').length;
          this.toast.success(
            actionable > 0
              ? `${actionable} setup draft${actionable === 1 ? '' : 's'} ready for review.`
              : 'Drafts generated — no actionable setups today.',
          );
        } else if (skipped > 0 && rejected === 0) {
          this.toast.info('Drafts already generated for today.');
        } else if (rejected > 0) {
          // Nije greška u sistemu, ali je ishod koji trader treba da vidi crveno.
          this.toast.error(`No valid drafts today — ${rejected} proposal(s) rejected by validation.`);
        } else {
          this.toast.info('No monitored pairs to scout.');
        }

        this.loadAll();
        this.cdr.detectChanges();
      },
      error: err => {
        this.generating = false;
        this.toast.error(err?.error?.error?.message || 'Generation failed.');
        this.cdr.detectChanges();
      },
    });
  }

  /** Accept / Discard. Shadow režim: beleži odluku, ne dira trading plan. */
  decide(draft: ScoutDraft, decision: 'accept' | 'discard'): void {
    if (this.decidingId !== null) return;
    this.decidingId = draft.id;

    this.scoutService.decide(draft.id, decision).subscribe({
      next: () => {
        this.decidingId = null;
        this.toast.success(
          decision === 'accept'
            ? `Accepted ${draft.pair} — recorded (shadow mode, nothing was written to your plan).`
            : `Discarded ${draft.pair}.`,
        );
        this.loadAll();
        this.cdr.detectChanges();
      },
      error: err => {
        this.decidingId = null;
        this.toast.error(err?.error?.error?.message || 'Failed to record decision.');
        this.loadAll();
        this.cdr.detectChanges();
      },
    });
  }

  /** Proverava da li je cena vratila u zone starijih nacrta (merenje shadow faze). */
  checkRetests(): void {
    if (this.checkingRetests) return;
    this.checkingRetests = true;

    this.scoutService.checkRetests().subscribe({
      next: res => {
        this.checkingRetests = false;
        this.toast.success(
          res.checked.length > 0
            ? `Checked ${res.checked.length} zone retest(s).`
            : 'No old drafts ready for retest check yet.',
        );
        this.loadAll();
        this.cdr.detectChanges();
      },
      error: () => {
        this.checkingRetests = false;
        this.toast.error('Retest check failed.');
        this.cdr.detectChanges();
      },
    });
  }

  // ── Odbrojavanje / prikaz ─────────────────────────────────────────────

  private tickCountdown(): void {
    const pending = this.drafts.filter(d => d.status === 'pending' && !d.expired);
    if (pending.length === 0) {
      this.msToExpiry = 0;
      return;
    }
    // Najstariji pending nacrt prvi ističe.
    const soonest = pending.reduce((min, d) => {
      const ms = new Date(d.expiresAt).getTime() - Date.now();
      return ms < min ? ms : min;
    }, Number.POSITIVE_INFINITY);
    this.msToExpiry = Math.max(0, soonest);
  }

  /** "5h 12m" — koliko još nacrti važe. */
  get expiryLabel(): string {
    if (this.msToExpiry <= 0) return 'expired';
    const totalMinutes = Math.floor(this.msToExpiry / 60000);
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  /** Nacrti koji se prikazuju prema izabranom filteru. */
  get visibleDrafts(): ScoutDraft[] {
    if (this.filter === 'all') return this.drafts;
    return this.drafts.filter(d => d.status === 'pending' && !d.expired);
  }

  get pendingCount(): number {
    return this.drafts.filter(d => d.status === 'pending' && !d.expired).length;
  }

  get actionableCount(): number {
    return this.visibleDrafts.filter(d => d.bias !== 'NO_SETUP').length;
  }

  /** Da li dugme može da se pritisne (ima parova + nije u toku). */
  get canGenerate(): boolean {
    return !this.generating && (this.status?.pairsMonitored || 0) > 0;
  }

  get unlockLabel(): string {
    if (!this.status) return '';
    if (this.status.unlocked) return 'Today';
    return `Next window: ${this.formatUtcTime(this.status.nextUnlockAt)} UTC`;
  }

  /** Prikazuje ISO vreme kao "07:00". */
  formatUtcTime(iso: string): string {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  }

  /** Zone kao tekst "58.60000 – 59.00000". */
  formatZone(min: number, max: number): string {
    return `${min.toFixed(5)} – ${max.toFixed(5)}`;
  }

  /** CSS klasa za bias badge. */
  biasClass(bias: string): string {
    if (bias === 'BUY') return 'bias-buy';
    if (bias === 'SELL') return 'bias-sell';
    return 'bias-none';
  }

  /** CSS klasa za status badge. */
  statusClass(status: string): string {
    return `status-${status}`;
  }

  /** Prikaz ishoda retesta čitljivo. */
  retestLabel(outcome?: string): string {
    switch (outcome) {
      case 'retested_held': return 'Held';
      case 'retested_failed': return 'Failed';
      case 'not_retested': return 'Never retested';
      default: return '';
    }
  }

  /** Accept rate kao "62.5%" ili "—" ako još nema odluka. */
  formatRate(rate: number | null | undefined): string {
    return rate === null || rate === undefined ? '—' : `${rate}%`;
  }
}

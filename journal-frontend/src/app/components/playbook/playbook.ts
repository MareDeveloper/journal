import { Component, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule, ActivatedRoute } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Subscription } from 'rxjs';
import { Navbar } from '../navbar/navbar';
import { AuthService } from '../../core/services/auth.service';
import { SortPipe } from '../../core/pipes/sort.pipe';
import {
  PlaybookService,
  LearnedPattern,
  LearningProfile,
  PatternType,
} from '../../core/services/playbook.service';

@Component({
  selector: 'app-playbook',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar, FormsModule, SortPipe],
  templateUrl: './playbook.html',
  styleUrl: './playbook.scss',
})
export class Playbook implements OnInit, OnDestroy {
  Math = Math;

  // ===== Tabs =====
  activeTab: 'playbook' | 'anti' | 'rules' | 'approvals' = 'playbook';

  // ===== Data =====
  /** All mined/user patterns loaded from backend */
  allPatterns: LearnedPattern[] = [];
  /** Learning profile JSON persisted on the user */
  profile: LearningProfile | null = null;

  // ===== Loading / error state =====
  loading: boolean = false;
  error: string = '';
  refreshing: boolean = false;
  actionStatus: string = '';

  // ===== Manual rule form =====
  showRuleForm: boolean = false;
  ruleTitle: string = '';
  ruleDescription: string = '';
  ruleSeverity: 'warning' | 'block' = 'warning';
  rulePatternType: PatternType = 'trade_rule';

  private profileSub?: Subscription;

  constructor(
    private playbookService: PlaybookService,
    private authService: AuthService,
    private route: ActivatedRoute,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    // Watch the user's learning_profile for live updates (it changes after refresh).
    this.profileSub = this.authService.getCurrentUser().subscribe((user: any) => {
      this.profile = this.playbookService.parseProfile(user?.learning_profile);
      this.cdr.detectChanges();
    });
    // If the bell pointed here (?tab=approvals), open the approvals tab directly.
    this.route.queryParams.subscribe((params) => {
      const tab = params['tab'];
      if (tab === 'approvals' || tab === 'anti' || tab === 'rules' || tab === 'playbook') {
        this.activeTab = tab;
      }
      this.cdr.detectChanges();
    });
    this.loadPatterns();
  }

  ngOnDestroy(): void {
    this.profileSub?.unsubscribe();
  }

  // ==============================
  // Loading
  // ==============================
  loadPatterns() {
    this.loading = true;
    this.error = '';
    this.playbookService.listPatterns().subscribe({
      next: (res) => {
        this.allPatterns = res.data || [];
        this.loading = false;
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.loading = false;
        this.error = this.extractError(err, 'Could not load your learning memory.');
        this.cdr.detectChanges();
      },
    });
  }

  // ==============================
  // Tab switching
  // ==============================
  setActiveTab(tab: 'playbook' | 'anti' | 'rules' | 'approvals') {
    this.activeTab = tab;
  }

  /** Patterns shown in the "Playbook" tab: winning setups + user trade rules */
  get playbookPatterns(): LearnedPattern[] {
    return this.allPatterns.filter(
      (p) => p.pattern_type === 'winning_setup' || p.pattern_type === 'trade_rule'
    );
  }

  /** Patterns shown in the "Anti-Patterns" tab */
  get antiPatterns(): LearnedPattern[] {
    return this.allPatterns.filter((p) => p.pattern_type === 'anti_pattern');
  }

  /** Patterns awaiting user review (approve / reject). */
  get approvalsPatterns(): LearnedPattern[] {
    return this.allPatterns.filter((p) => p.status === 'pending' || p.status == null);
  }

  get winningCount(): number {
    return this.allPatterns.filter((p) => p.pattern_type === 'winning_setup').length;
  }

  get antiCount(): number {
    return this.allPatterns.filter((p) => p.pattern_type === 'anti_pattern').length;
  }

  get ruleCount(): number {
    return this.allPatterns.filter((p) => p.pattern_type === 'trade_rule').length;
  }

  get pendingCount(): number {
    return this.allPatterns.filter((p) => p.status === 'pending' || p.status == null).length;
  }

  /** Any winning patterns currently approved and ready to gate live entry. */
  get approvedWinners(): number {
    return this.allPatterns.filter(
      (p) => p.pattern_type === 'winning_setup' && p.status === 'approved'
    ).length;
  }

  // ==============================
  // Pattern actions
  // ==============================
  /** Toggle enable/disable of a pattern */
  toggleEnabled(pattern: LearnedPattern) {
    const next = pattern.enabled === false;
    this.playbookService.updatePattern(pattern.id, { enabled: next }).subscribe({
      next: (res) => {
        pattern.enabled = res.data.enabled;
        this.actionStatus = next ? 'Pattern enabled.' : 'Pattern disabled.';
        this.clearStatusSoon();
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.actionStatus = this.extractError(err, 'Update failed.');
        this.clearStatusSoon();
        this.cdr.detectChanges();
      },
    });
  }

  /**
   * Approve a pending pattern — it becomes eligible to gate live entry.
   * Approved patterns are also enabled so the matcher can use them.
   */
  approvePattern(pattern: LearnedPattern) {
    this.playbookService
      .updatePattern(pattern.id, { status: 'approved', enabled: true })
      .subscribe({
        next: (res) => {
          Object.assign(pattern, res.data);
          this.actionStatus = `Approved: "${pattern.title}" is now valid for live trading.`;
          this.clearStatusSoon();
          this.cdr.detectChanges();
        },
        error: (err) => {
          this.actionStatus = this.extractError(err, 'Approval failed.');
          this.clearStatusSoon();
          this.cdr.detectChanges();
        },
      });
  }

  /** Reject a pending pattern — it will NOT gate live entry. */
  rejectPattern(pattern: LearnedPattern) {
    this.playbookService
      .updatePattern(pattern.id, { status: 'rejected', enabled: false })
      .subscribe({
        next: (res) => {
          Object.assign(pattern, res.data);
          this.actionStatus = `Rejected: "${pattern.title}" will not be used.`;
          this.clearStatusSoon();
          this.cdr.detectChanges();
        },
        error: (err) => {
          this.actionStatus = this.extractError(err, 'Reject failed.');
          this.clearStatusSoon();
          this.cdr.detectChanges();
        },
      });
  }

  /** Delete a pattern (requires DELETE /learned-pattern/:id route) */
  deletePattern(pattern: LearnedPattern) {
    if (!confirm(`Delete "${pattern.title}" from your learning memory?`)) return;
    this.playbookService.deletePattern(pattern.id).subscribe({
      next: () => {
        this.allPatterns = this.allPatterns.filter((p) => p.id !== pattern.id);
        this.actionStatus = 'Pattern deleted.';
        this.clearStatusSoon();
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.actionStatus = this.extractError(err, 'Delete failed.');
        this.clearStatusSoon();
        this.cdr.detectChanges();
      },
    });
  }

  /** Recompute learning profile + re-mine patterns from the journal */
  refreshMemory() {
    this.refreshing = true;
    this.actionStatus = '';
    this.playbookService.refreshMemory().subscribe({
      next: (res) => {
        this.refreshing = false;
        this.actionStatus = `Learning memory refreshed (${
          res.data?.winningSetups ?? 0
        } winning setups, ${res.data?.antiPatterns ?? 0} anti-patterns).`;
        // Re-fetch the persisted profile + patterns.
        this.authService.getCurrentUser().subscribe((user: any) => {
          this.profile = this.playbookService.parseProfile(user?.learning_profile);
        });
        this.loadPatterns();
        this.clearStatusSoon();
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.refreshing = false;
        this.actionStatus = this.extractError(err, 'Refresh failed.');
        this.clearStatusSoon();
        this.cdr.detectChanges();
      },
    });
  }

  /** Reset the entire learning memory (delete all patterns for the user) */
  resetMemory() {
    if (!confirm('Reset all learning memory? This clears your Playbook and Anti-Patterns.')) return;
    this.playbookService.resetMemory().subscribe({
      next: () => {
        this.allPatterns = [];
        this.profile = null;
        this.actionStatus = 'Learning memory cleared.';
        this.clearStatusSoon();
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.actionStatus = this.extractError(err, 'Reset failed.');
        this.clearStatusSoon();
        this.cdr.detectChanges();
      },
    });
  }

  // ==============================
  // Manual rule creation
  // ==============================
  openRuleForm() {
    this.showRuleForm = true;
    this.ruleTitle = '';
    this.ruleDescription = '';
    this.ruleSeverity = 'warning';
    this.rulePatternType = 'trade_rule';
  }

  closeRuleForm() {
    this.showRuleForm = false;
  }

  submitRule() {
    if (!this.ruleTitle.trim()) {
      this.actionStatus = 'Title is required.';
      this.clearStatusSoon();
      return;
    }
    this.playbookService
      .createPattern({
        pattern_type: this.rulePatternType,
        title: this.ruleTitle.trim(),
        description: this.ruleDescription.trim(),
        severity: this.ruleSeverity,
        enabled: true,
        actor: 'user',
      })
      .subscribe({
        next: (res) => {
          // Reload so the new rule appears in its tab automatically.
          this.loadPatterns();
          this.showRuleForm = false;
          this.actionStatus = 'Rule added to your Playbook.';
          this.clearStatusSoon();
          this.cdr.detectChanges();
        },
        error: (err) => {
          this.actionStatus = this.extractError(err, 'Could not add rule.');
          this.clearStatusSoon();
          this.cdr.detectChanges();
        },
      });
  }

  // ==============================
  // Display helpers
  // ==============================
  isAnti(pattern: LearnedPattern): boolean {
    return pattern.pattern_type === 'anti_pattern';
  }

  getSeverityClass(pattern: LearnedPattern): string {
    return pattern.severity === 'block' ? 'sev-block' : 'sev-warning';
  }

  /** CSS class for the approval-status badge. */
  statusClass(pattern: LearnedPattern): string {
    const s = pattern.status;
    if (s === 'approved') return 'status-approved';
    if (s === 'rejected') return 'status-rejected';
    if (s === 'pending' || s == null) return 'status-pending';
    return 'status-pending';
  }

  statusLabel(pattern: LearnedPattern): string {
    const s = pattern.status;
    if (s === 'approved') return 'Approved';
    if (s === 'rejected') return 'Rejected';
    return 'Pending approval';
  }

  isPending(pattern: LearnedPattern): boolean {
    return pattern.status === 'pending' || pattern.status == null;
  }

  getBandClass(pattern: LearnedPattern): string {
    if (pattern.pattern_type === 'winning_setup') return 'band-winning';
    if (pattern.pattern_type === 'anti_pattern') return pattern.severity === 'block' ? 'band-block' : 'band-anti';
    return 'band-rule';
  }

  pct(n: number | undefined | null): string {
    if (n === undefined || n === null || isNaN(n)) return '—';
    return (n * 100).toFixed(0) + '%';
  }

  pnl(n: number | undefined | null): string {
    if (n === undefined || n === null || isNaN(n)) return '—';
    return (n >= 0 ? '+' : '') + n.toFixed(2);
  }

  /** Convert a millis timestamp to a readable date string */
  fmtTime(ts?: number | string): string {
    if (!ts) return '—';
    const d = new Date(ts);
    return isNaN(d.getTime()) ? '—' : d.toLocaleString();
  }

  private extractError(err: any, fallback: string): string {
    const msg = err?.error?.error?.message || err?.error?.message || err?.message;
    return msg || fallback;
  }

  private clearStatusSoon() {
    setTimeout(() => {
      this.actionStatus = '';
      this.cdr.detectChanges();
    }, 4000);
  }
}
